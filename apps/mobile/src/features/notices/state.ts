import type { NoticeId } from "@fidy/server/client";
import { Option } from "effect";
import { Atom } from "effect/reactivity";
import type { NoticesState } from "./contract";

export type NoticesRecord = NoticesState & Readonly<{ seen: ReadonlyArray<NoticeId> }>;

export type UpdateNotices = (record: NoticesRecord) => Partial<NoticesRecord>;

const noNotices: NoticesRecord = {
  loading: "Idle",
  notices: [],
  refreshFailed: false,
  open: false,
  newIds: [],
  seen: [],
};

export const noticesRecordAtom: Atom.Writable<NoticesRecord, UpdateNotices> = Atom.writable(
  () => noNotices,
  (context, update: UpdateNotices) => {
    const record = context.get(noticesRecordAtom);

    context.setSelf({ ...record, ...update(record) });
  }
).pipe(Atom.keepAlive);

export const unseenIds = ({
  notices,
  seen,
}: Pick<NoticesRecord, "notices" | "seen">): ReadonlyArray<NoticeId> =>
  notices.flatMap(({ id, seenAt }) => (Option.isSome(seenAt) || seen.includes(id) ? [] : [id]));

export const noticesAtom = Atom.make((get): NoticesState => {
  const { seen: _seen, ...shown } = get(noticesRecordAtom);

  return shown;
});
