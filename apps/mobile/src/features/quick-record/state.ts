import { Option } from "effect";
import { Atom } from "effect/reactivity";
import { Editing, type QuickRecordState, emptyDraft } from "./contract";

type Update = (state: QuickRecordState) => Partial<QuickRecordState>;

const nothingRecorded: QuickRecordState = {
  draft: emptyDraft,
  opened: Option.none(),
  progress: Editing.make({}),
  confirmations: 0,
  pending: [],
  hiddenFailures: [],
  categories: [],
  categoriesFailed: false,
};

export const quickRecordAtom: Atom.Writable<QuickRecordState, Update> = Atom.writable(
  () => nothingRecorded,
  (context, update: Update) => {
    const state = context.get(quickRecordAtom);

    context.setSelf({ ...state, ...update(state) });
  }
).pipe(Atom.keepAlive);
