import { DateTime, Match, Option, Predicate } from "effect";
import { Atom } from "effect/reactivity";
import { type LoginMethod, methodName } from "@/features/authentication/contract";
import { codeValidityOf } from "@/features/authentication/model";
import { type Day, dayAt, dayOfYear, longDay } from "@/features/quick-record/contract";
import { bogotaTodayAtom } from "@/features/quick-record/model";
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

const textsOf = ({ method, contact, usable }: AccountLogin): LoginTexts => {
  const name = methodName[method];

  return {
    method,
    contactName: method === "whatsapp" ? name : "Correo",
    contact:
      method === "whatsapp"
        ? Option.map(contact, (number) => number.replace(colombianNumber, "$1 $2 $3 $4"))
        : contact,
    usable,
    enter: {
      Erase: `Entrar con ${name} y eliminar`,
      Renew: `Entrar con ${name} y autorizar`,
    },
  };
};

const listed = (names: ReadonlyArray<string>): string =>
  [names.slice(0, -1).join(", "), ...names.slice(-1)].filter((part) => part !== "").join(" y ");

const proofFor = (logins: ReadonlyArray<LoginTexts>, all: string): string => {
  const names = logins.flatMap(({ method, usable }) => (usable ? [methodName[method]] : []));

  if (logins.length > 0 && names.length === 0) {
    return `Entras con ${all} y este teléfono no lo permite. Hazlo desde la web de Fidy o desde un iPhone.`;
  }

  return names.length === 1
    ? `Para saber que eres tú, te pedimos entrar otra vez con ${listed(names)}.`
    : "Para saber que eres tú, te pedimos entrar otra vez. Elige cómo.";
};

const emailFor = (user: Option.Option<AccountUser>, method: LoginMethod): Option.Option<string> =>
  user.pipe(
    Option.filter(() => method !== "whatsapp"),
    Option.flatMap(({ logins }) =>
      Option.fromUndefinedOr(logins.find((login) => login.method === method))
    ),
    Option.flatMap(({ contact }) => contact)
  );

type FailureText = Option.Option.Value<AccountView["failure"]>;

const actionTexts: Readonly<
  Record<SensitiveAction, Readonly<Record<"sending" | "notDone" | "unknown" | "unchanged", string>>>
> = {
  Erase: {
    sending: "Eliminando tu cuenta…",
    notDone: "No pudimos eliminar tu cuenta",
    unknown: "No sabemos si tu cuenta se eliminó",
    unchanged: "Tu cuenta sigue igual.",
  },
  Renew: {
    sending: "Guardando tu autorización…",
    notDone: "No pudimos guardar tu autorización",
    unknown: "No sabemos si tu autorización se guardó",
    unchanged: "Fidy sigue en pausa.",
  },
};

const failureText = (
  { action, method, reason }: AttemptFailure,
  user: Option.Option<AccountUser>
): FailureText => {
  const { notDone, unknown, unchanged } = actionTexts[action];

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
      title: unknown,
      body: "Revisa tu conexión e inténtalo de nuevo.",
    };
  }

  if (reason === "Failed" || reason === "Unavailable") {
    return {
      tone: "error",
      title: notDone,
      body: `Revisa tu conexión e inténtalo de nuevo. ${unchanged}`,
    };
  }

  return reason === "PairingExpired" && method === "whatsapp"
    ? {
        tone: "error",
        title: "El código venció",
        body: `Vuelve a entrar con WhatsApp. ${unchanged}`,
      }
    : {
        tone: "error",
        title: "No pudimos confirmar que eres tú",
        body: `Inténtalo de nuevo. ${unchanged}`,
      };
};

const progressOf = ({ action, step }: LoginInProgress): Option.Option<string> =>
  Match.value(step).pipe(
    Match.tags({
      Sending: () => Option.some(actionTexts[action].sending),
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
  const today = get(bogotaTodayAtom);
  const logins = Option.match(user.value, { onNone: () => [], onSome: (read) => read.logins });
  const texts = logins.map(textsOf);
  const entersWith = listed(logins.map(({ method }) => methodName[method]));

  const acceptedAt = consent.value.pipe(
    Option.flatMap(({ authorization }) => authorization),
    Option.map(({ acceptedAtMs }) => DateTime.makeUnsafe(acceptedAtMs))
  );

  return {
    logins: texts,
    entersWith,
    proof: proofFor(texts, entersWith),
    trial: Option.map(user.value, (read) => trialOf(read, today)),
    createdOn: Option.map(user.value, ({ createdAt }) => fullDate(createdAt)),
    acceptedOn: Option.map(acceptedAt, (at) => `La diste el ${fullDate(at)}`),
    paused: Option.map(get(pausedAtom), ({ withdrawnAt, erasesAt }) => ({
      withdrawn: `Retiraste tu autorización el ${fullDate(withdrawnAt)}. Fidy no registra ni responde nada hasta que vuelvas a autorizar.`,
      erases: `Si no vuelves a autorizar antes del ${dayAndMonth(erasesAt)}, eliminamos tu cuenta.`,
    })),
    progress: login.pipe(
      Option.flatMap(progressOf),
      Option.orElse(() =>
        withdrawal === "Sending" ? Option.some("Retirando tu autorización…") : Option.none()
      )
    ),
    failure: Option.map(failure, (failed) => failureText(failed, user.value)),
    withdrawalFailure: withdrawalFailures[withdrawal],
    codeValidity: get(codeValidityAtom),
  };
});
