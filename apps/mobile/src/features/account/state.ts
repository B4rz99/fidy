import { Option } from "effect";
import { Atom } from "effect/reactivity";
import { accountErasedAtom } from "@/session/owner";
import type { AccountState, SensitiveAction } from "./contract";

export type AccountRecord = Omit<AccountState, "erased">;

export type UpdateAccount = (record: AccountRecord) => Partial<AccountRecord>;

export const nothingAsked = {
  window: Option.none(),
  ticked: false,
  failure: Option.none(),
} as const satisfies Partial<AccountRecord>;

const unread = { loading: "Idle", value: Option.none() } as const;

const noAccount: AccountRecord = {
  user: unread,
  consent: unread,
  withdrawal: "Idle",
  login: Option.none(),
  ...nothingAsked,
};

export const accountRecordAtom: Atom.Writable<AccountRecord, UpdateAccount> = Atom.writable(
  () => noAccount,
  (context, update: UpdateAccount) => {
    const record = context.get(accountRecordAtom);

    context.setSelf({ ...record, ...update(record) });
  }
).pipe(Atom.keepAlive);

export const unansweredActionAtom = Atom.make(Option.none<SensitiveAction>()).pipe(Atom.keepAlive);

export const failureArrivedAtom = Atom.make<"InView" | "WhileAway" | "Elsewhere">("InView").pipe(
  Atom.keepAlive
);

export const accountAtom = Atom.make((get): AccountState => ({
  ...get(accountRecordAtom),
  erased: get(accountErasedAtom),
}));
