import { Option } from "effect";
import { Atom } from "effect/reactivity";
import { accountErasedAtom, userRegistryAtom } from "@/session/owner";
import type { AccountState, SensitiveAction } from "./contract";

export type Attempt = Pick<AccountState, "login" | "failure"> &
  Readonly<{ isSeen: boolean; unanswered: Option.Option<SensitiveAction> }>;

export type AccountRecord = Omit<AccountState, "erased" | "login" | "failure">;

export type UpdateAccount = (record: AccountRecord) => Partial<AccountRecord>;

export const nothingAsked = {
  window: Option.none(),
  ticked: false,
} as const satisfies Partial<AccountRecord>;

const unread = { loading: "Idle", value: Option.none() } as const;

const noAccount: AccountRecord = {
  user: unread,
  consent: unread,
  withdrawal: "Idle",
  ...nothingAsked,
};

export const accountRecordAtom: Atom.Writable<AccountRecord, UpdateAccount> = Atom.writable(
  () => noAccount,
  (context, update: UpdateAccount) => {
    const record = context.get(accountRecordAtom);

    context.setSelf({ ...record, ...update(record) });
  }
).pipe(Atom.keepAlive);

const noAttempt: Attempt = {
  login: Option.none(),
  failure: Option.none(),
  isSeen: false,
  unanswered: Option.none(),
};

export const attemptAtom: Atom.Writable<Attempt, Partial<Attempt>> = Atom.writable(
  () => noAttempt,
  (context, change: Partial<Attempt>) => context.setSelf({ ...context.get(attemptAtom), ...change })
).pipe(Atom.keepAlive);

const shownAttemptAtom = Atom.make((get): Attempt => {
  const user = get(userRegistryAtom);

  get.addFinalizer(user.subscribe(attemptAtom, (attempt) => get.setSelf(attempt)));

  return user.get(attemptAtom);
});

export const accountAtom = Atom.make((get): AccountState => {
  const { login, failure } = get(shownAttemptAtom);

  return { ...get(accountRecordAtom), login, failure, erased: get(accountErasedAtom) };
});
