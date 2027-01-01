import { DateTime, Match, Option, Predicate } from "effect";
import { Atom } from "effect/reactivity";
import { type LoginMethod, methodName } from "@/features/authentication/contract";
import { codeValidityOf } from "@/features/authentication/model";
import { type Day, dayAt, dayOfYear, longDay } from "@/features/quick-record/contract";
import { todayAtom } from "@/features/quick-record/model";
import { pausedAtom } from "@/session/owner";
import type {
  AccountLogin,
  AccountState,
  AccountUser,
  AccountView,
  AttemptFailure,
  LoginInProgress,
  LoginTexts,
  SensitiveAction,
} from "./contract";
import { accountRecordAtom } from "./state";

const dayOf = (instant: DateTime.Utc): string => dayAt({ instant, timeZone: "America/Bogota" });

const fullDate = (instant: DateTime.Utc): string => instant.pipe(dayOf, longDay);

const dayAndMonth = (instant: DateTime.Utc): string => instant.pipe(dayOf, dayOfYear);

const colombianNumber = /^(\+57)(\d{3})(\d{3})(\d{4})$/u;

const textsOf = ({ method, contact }: AccountLogin): LoginTexts => {
  const name = methodName[method];

  return {
    method,
    contactName: method === "whatsapp" ? name : "Correo",
    contact:
      method === "whatsapp"
        ? Option.map(contact, (number) => number.replace(colombianNumber, "$1 $2 $3 $4"))
        : contact,
    enter: {
      Erase: `Entrar con ${name} y eliminar`,
      Renew: `Entrar con ${name} y autorizar`,
    },
  };
};

const listed = (names: ReadonlyArray<string>): string =>
  [names.slice(0, -1).join(", "), ...names.slice(-1)].filter((part) => part !== "").join(" y ");

const proofFor = (names: ReadonlyArray<string>): string =>
  names.length === 1
    ? `Para saber que eres tú, te pedimos entrar otra vez con ${listed(names)}.`
    : "Para saber que eres tú, te pedimos entrar otra vez. Elige cómo.";

const emailFor = (user: Option.Option<AccountUser>, method: LoginMethod): Option.Option<string> =>
  user.pipe(
    Option.filter(() => method !== "whatsapp"),
    Option.flatMap(({ logins }) =>
      Option.fromUndefinedOr(logins.find((login) => login.method === method))
    ),
    Option.flatMap(({ contact }) => contact)
  );

type FailureText = Option.Option.Value<AccountView["failure"]>;

const unchanged: Readonly<Record<SensitiveAction, string>> = {
  Erase: "Tu cuenta sigue igual.",
  Renew: "Fidy sigue en pausa.",
};

const notDone: Readonly<Record<SensitiveAction, string>> = {
  Erase: "No pudimos eliminar tu cuenta",
  Renew: "No pudimos guardar tu autorización",
};

const unknown: Readonly<Record<SensitiveAction, string>> = {
  Erase: "No sabemos si tu cuenta se eliminó",
  Renew: "No sabemos si tu autorización se guardó",
};

const failureText = (
  { action, method, reason }: AttemptFailure,
  user: Option.Option<AccountUser>
): FailureText => {
  if (reason === "OtherUser") {
    return {
      tone: "error",
      title: "Esa no es tu cuenta de Fidy",
      body: Option.match(emailFor(user, method), {
        onNone: () => "Entra con la misma cuenta que usas en Fidy.",
        onSome: (email) => `Entra con la misma cuenta: ${email}.`,
      }),
    };
  }

  if (reason === "Unknown") {
    return {
      tone: "warning",
      title: unknown[action],
      body: "Revisa tu conexión e inténtalo de nuevo.",
    };
  }

  if (reason === "Failed" || reason === "Unavailable") {
    return {
      tone: "error",
      title: notDone[action],
      body: `Revisa tu conexión e inténtalo de nuevo. ${unchanged[action]}`,
    };
  }

  return reason === "PairingExpired" && method === "whatsapp"
    ? {
        tone: "error",
        title: "El código venció",
        body: `Vuelve a entrar con WhatsApp. ${unchanged[action]}`,
      }
    : {
        tone: "error",
        title: "No pudimos confirmar que eres tú",
        body: `Inténtalo de nuevo. ${unchanged[action]}`,
      };
};

const sending: Readonly<Record<SensitiveAction, string>> = {
  Erase: "Eliminando tu cuenta…",
  Renew: "Guardando tu autorización…",
};

const progressOf = ({ action, step }: LoginInProgress): Option.Option<string> =>
  Match.value(step).pipe(
    Match.tags({
      Sending: () => Option.some(sending[action]),
      Waiting: ({ provider }) => Option.some(`Esperando confirmación de ${methodName[provider]}…`),
    }),
    Match.orElse(() => Option.none())
  );

const withdrawalFailures: Readonly<
  Record<AccountState["withdrawal"], AccountView["withdrawalFailure"]>
> = {
  Idle: Option.none(),
  Sending: Option.none(),
  Failed: Option.some({ tone: "error", title: "No se retiró tu autorización" }),
  Unknown: Option.some({ tone: "warning", title: "No sabemos si se retiró tu autorización" }),
};

const trialOf = (
  { trialEndsAt }: AccountUser,
  today: Day
): Option.Option.Value<AccountView["trial"]> => {
  const isOver = dayOf(trialEndsAt) < today;

  return { isOver, text: `${isOver ? "Terminó el" : "Hasta el"} ${dayAndMonth(trialEndsAt)}` };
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
  const { user, consent, login, failure, withdrawal } = get(accountRecordAtom);
  const today = get(todayAtom);
  const logins = Option.match(user.value, { onNone: () => [], onSome: (read) => read.logins });
  const names = logins.map(({ method }) => methodName[method]);

  const acceptedAt = consent.value.pipe(
    Option.flatMap(({ authorization }) => authorization),
    Option.map(({ acceptedAtMs }) => DateTime.makeUnsafe(acceptedAtMs))
  );

  return {
    logins: logins.map(textsOf),
    entersWith: listed(names),
    proof: proofFor(names),
    trial: Option.map(user.value, (read) => trialOf(read, today)),
    createdOn: Option.map(user.value, ({ createdAt }) => fullDate(createdAt)),
    acceptedOn: Option.map(acceptedAt, (at) => `La diste el ${fullDate(at)}`),
    paused: Option.map(get(pausedAtom), ({ withdrawnAt, erasesAt }) => ({
      withdrawn: `Retiraste tu autorización el ${fullDate(withdrawnAt)}. Fidy no registra ni responde nada hasta que vuelvas a autorizar.`,
      erases: `Si no vuelves a autorizar antes del ${dayAndMonth(erasesAt)}, eliminamos tu cuenta.`,
    })),
    progress: Option.flatMap(login, progressOf),
    failure: Option.map(failure, (failed) => failureText(failed, user.value)),
    withdrawalFailure: withdrawalFailures[withdrawal],
    codeValidity: get(codeValidityAtom),
  };
});
