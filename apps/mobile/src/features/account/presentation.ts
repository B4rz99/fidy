import { DateTime, Option, Predicate } from "effect";
import { Atom } from "effect/reactivity";
import type { LoginMethod } from "@/features/authentication/contract";
import { codeValidityOf } from "@/features/authentication/model";
import { dayAt, dayOfYear, longDay } from "@/features/quick-record/contract";
import { todayAtom } from "@/features/quick-record/model";
import { pausedAtom } from "@/session/owner";
import type { Account, AccountLogin, AccountView, AttemptFailure, LoginTexts } from "./contract";
import { accountRecordAtom } from "./state";

const dayOf = (instant: DateTime.Utc): string => dayAt({ instant, timeZone: "America/Bogota" });

const fullDate = (instant: DateTime.Utc): string => instant.pipe(dayOf, longDay);

const dayAndMonth = (instant: DateTime.Utc): string => instant.pipe(dayOf, dayOfYear);

const methodNames: Readonly<Record<LoginMethod, string>> = {
  apple: "Apple",
  google: "Google",
  microsoft: "Microsoft",
  whatsapp: "WhatsApp",
};

const textsOf = ({ method, contact }: AccountLogin): LoginTexts => {
  const name = methodNames[method];

  return {
    method,
    name,
    contactName: method === "whatsapp" ? name : "Correo",
    contact,
    entersWith: `Entras con ${name}`,
    proof: `Para saber que eres tú, te pedimos entrar otra vez con ${name}.`,
    erase: `Entrar con ${name} y eliminar`,
    renew: `Entrar con ${name} y autorizar`,
  };
};

const emailFor = (account: Option.Option<Account>, method: LoginMethod): Option.Option<string> =>
  account.pipe(
    Option.filter(() => method !== "whatsapp"),
    Option.flatMap(({ logins }) =>
      Option.fromUndefinedOr(logins.find((login) => login.method === method))
    ),
    Option.flatMap(({ contact }) => contact)
  );

const failureText = (
  { action, method, reason }: AttemptFailure,
  account: Option.Option<Account>
): AccountView["failure"] => {
  if (reason === "OtherUser") {
    return Option.some({
      title: "Esa no es tu cuenta de Fidy",
      detail: Option.map(
        emailFor(account, method),
        (email) => `Entra con la misma cuenta: ${email}.`
      ),
    });
  }

  return action === "Erase" && (reason === "Failed" || reason === "Unavailable")
    ? Option.some({
        title: "No pudimos eliminar tu cuenta",
        detail: Option.some("Revisa tu conexión e inténtalo de nuevo. Tu cuenta sigue igual."),
      })
    : Option.none();
};

const codeValidityAtom = codeValidityOf(
  Atom.make((get) =>
    get(accountRecordAtom).login.pipe(
      Option.map(({ step }) => step),
      Option.filter((step) => Predicate.isTagged(step, "WaitingForWhatsApp"))
    )
  )
);

export const accountViewAtom = Atom.make((get): AccountView => {
  const { account, consent, failure } = get(accountRecordAtom);
  const today = get(todayAtom);

  const acceptedAt = consent.value.pipe(
    Option.flatMap(({ authorization }) => authorization),
    Option.map(({ acceptedAtMs }) => DateTime.makeUnsafe(acceptedAtMs))
  );

  return {
    logins: Option.match(account.value, {
      onNone: () => [],
      onSome: ({ logins }) => logins.map(textsOf),
    }),
    trialEnds: account.value.pipe(
      Option.filter(({ trialEndsAt }) => dayOf(trialEndsAt) >= today),
      Option.map(({ trialEndsAt }) => dayAndMonth(trialEndsAt))
    ),
    createdOn: Option.map(account.value, ({ createdAt }) => fullDate(createdAt)),
    acceptedOn: Option.map(acceptedAt, (at) => `La diste el ${fullDate(at)}`),
    paused: Option.map(get(pausedAtom), ({ withdrawnAt, erasesAt }) => ({
      withdrawn: `Retiraste tu autorización el ${fullDate(withdrawnAt)}. Fidy no registra ni responde nada hasta que vuelvas a autorizar.`,
      erases: `Si no vuelves a autorizar antes del ${dayAndMonth(erasesAt)}, eliminamos tu cuenta.`,
    })),
    failure: Option.flatMap(failure, (failed) => failureText(failed, account.value)),
    codeValidity: get(codeValidityAtom),
  };
});
