import { useAtomMount, useAtomValue } from "@effect/atom-react";
import { Effect, type Option } from "effect";
import { Atom } from "effect/reactivity";
import type { JSX, ReactNode } from "react";
import { appLockAtom } from "@/features/app-lock/model";
import { run } from "@/native/app-runtime";
import { sessionAtom } from "@/session/owner";
import type { Detail, DraftChanges } from "./contract";
import { QuickRecordModel } from "./model";
import { QuickRecordScreen } from "./screen";
import { quickRecordAtom } from "./state";
import { RecordingToast } from "./toast";
import { todayAtom } from "./today";

export { CategoryPills } from "./category-pills";

export { DetailPopup } from "./details";

export { MonthCalendar } from "./month-calendar";

export {
  AmountForm,
  DetailRow,
  DirectionToggle,
  DraftAmount,
  DraftForm,
  Keypad,
} from "./draft-form";

const withModel = (
  use: (model: QuickRecordModel["Service"]) => Effect.Effect<void>
): Effect.Effect<void, never, QuickRecordModel> =>
  QuickRecordModel.pipe(Effect.service, Effect.flatMap(use));

const edit = (changes: DraftChanges): void => run(withModel((model) => model.edit(changes)));

const record = (): void => run(withModel((model) => model.record));

const openDetail = (detail: Option.Option<Detail>): void =>
  run(withModel((model) => model.openDetail(detail)));

const loadCategories = (): void => run(withModel((model) => model.loadCategories));

const retry = (): void => run(withModel((model) => model.retry));

const hideFailure = (retryKey: string): void =>
  run(withModel((model) => model.hideFailure(retryKey)));

const sessionLoadAtom = Atom.make((get): void => {
  get(sessionAtom);
  loadCategories();
});

export const QuickRecordFeature = ({ action }: Readonly<{ action: ReactNode }>): JSX.Element => {
  useAtomMount(sessionLoadAtom);

  return (
    <QuickRecordScreen
      action={action}
      state={useAtomValue(quickRecordAtom)}
      today={useAtomValue(todayAtom)}
      covered={useAtomValue(appLockAtom).covered}
      onEdit={edit}
      onRecord={record}
      onOpenDetail={openDetail}
    />
  );
};

export const RecordingToastFeature = (): JSX.Element => (
  <RecordingToast state={useAtomValue(quickRecordAtom)} onRetry={retry} onHide={hideFailure} />
);
