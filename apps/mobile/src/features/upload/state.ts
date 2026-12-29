import type { StatementSubmissionId } from "@fidy/server/client";
import { Option } from "effect";
import { Atom } from "effect/reactivity";
import {
  type FileSource,
  MovementsLoading,
  type PickedFile,
  type Upload,
  type UploadState,
} from "./contract";

export type Outgoing = Readonly<{
  id: StatementSubmissionId;
  source: FileSource;
  file: PickedFile;
  isAccepted: boolean;
}>;

export type SentFile = Upload & Readonly<{ resend: Option.Option<Outgoing> }>;

export type SentFiles = Omit<UploadState, "uploads"> & Readonly<{ sent: ReadonlyArray<SentFile> }>;

type Update = (files: SentFiles) => Partial<SentFiles>;

const nothingSent: SentFiles = {
  window: Option.none(),
  movements: MovementsLoading.make({}),
  sent: [],
  arrivals: 0,
  latestArrival: Option.none(),
  unseenFailures: [],
};

export const sentFilesAtom: Atom.Writable<SentFiles, Update> = Atom.writable(
  () => nothingSent,
  (context, update: Update) => {
    const files = context.get(sentFilesAtom);

    context.setSelf({ ...files, ...update(files) });
  }
).pipe(Atom.keepAlive);

export const pickingAtom = Atom.make(Option.none<FileSource>()).pipe(Atom.keepAlive);

export const addedAtom = Atom.make(0).pipe(Atom.keepAlive);

export const cameraOpenAtom = Atom.make((get) => Option.contains(get(pickingAtom), "camera"));

export const uploadAtom = Atom.make((get): UploadState => {
  const { sent, ...shown } = get(sentFilesAtom);

  return {
    ...shown,
    uploads: sent.map(({ id, source, name, outcome }) => ({ id, source, name, outcome })),
  };
});
