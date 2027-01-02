import { useAtomMount, useAtomValue } from "@effect/atom-react";
import type { TransactionId } from "@fidy/server/client";
import { Effect, Option, Predicate } from "effect";
import { Atom } from "effect/reactivity";
import { type JSX, type ReactNode, useState } from "react";
import { BackHandler, View } from "react-native";
import { appLockAtom } from "@/features/app-lock/model";
import type { Detail, DraftChanges } from "@/features/quick-record/contract";
import { todayAtom } from "@/features/quick-record/model";
import { run } from "@/native/app-runtime";
import { sessionAtom } from "@/session/owner";
import { Toast } from "@/ui/toast";
import { usePalette } from "@/ui/theme";
import { type FilterChanges, historyFiltersAtom } from "./contract";
import {
  type OpenedCorrection,
  correctionsAtom,
  isChanged,
  nextUnsavedCorrection,
} from "./correction";
import { CorrectionScreen } from "./correction-screen";
import { type HistoryPanel, historyPanelAtom } from "./filters";
import { HistoryScreen } from "./history-screen";
import { CorrectionModel, TransactionsModel, historyAtom } from "./model";
import {
  categoriesAtom,
  categoriesFailedAtom,
  deletionWarning,
  historyRowsAtom,
  shownCorrectionAtom,
  transactionName,
} from "./presentation";

export { DayList, TransactionFacts } from "./day-list";

const withHistory = (
  use: (model: TransactionsModel["Service"]) => Effect.Effect<void>
): Effect.Effect<void, never, TransactionsModel> =>
  TransactionsModel.pipe(Effect.service, Effect.flatMap(use));

const withCorrection = (
  use: (model: CorrectionModel["Service"]) => Effect.Effect<void>
): Effect.Effect<void, never, CorrectionModel> =>
  CorrectionModel.pipe(Effect.service, Effect.flatMap(use));

const historyLoadAtom = Atom.make((get): void => {
  get(sessionAtom);
  get(historyFiltersAtom);
  run(withHistory((model) => model.ensureLoaded));
});

const loadMore = (): void => run(withHistory((model) => model.loadMore));

const filter = (changes: FilterChanges): void =>
  run(withHistory((model) => model.changeFilters(changes)));

const clearFilters = (): void => run(withHistory((model) => model.clearFilters));

const openPanel = (panel: Option.Option<HistoryPanel>): void =>
  run(withHistory((model) => model.openPanel(panel)));

const openCorrection = (id: TransactionId): void => run(withCorrection((model) => model.open(id)));

const edit = (changes: DraftChanges): void => run(withCorrection((model) => model.edit(changes)));

const openDetail = (detail: Option.Option<Detail>): void =>
  run(withCorrection((model) => model.openDetail(detail)));

const save = (): void => run(withCorrection((model) => model.save));

const back = (): void => run(withCorrection((model) => model.back));

const askDeletion = (): void => run(withCorrection((model) => model.askDeletion));

const answer = (accepted: boolean): void => run(withCorrection((model) => model.answer(accepted)));

const retry = (): void => run(withCorrection((model) => model.retry));

const hideFailure = (key: string): void => run(withCorrection((model) => model.hideFailure(key)));

export const HistoryFeature = ({
  notice,
  noticesAddedAtom,
  onRefresh,
}: Readonly<{
  notice: ReactNode;
  noticesAddedAtom: Atom.Atom<number>;
  onRefresh: () => void;
}>): JSX.Element => {
  const [refreshing, setRefreshing] = useState(false);

  useAtomMount(historyLoadAtom);

  const refresh = (): void => {
    setRefreshing(true);
    onRefresh();
    run(
      withHistory((model) => model.refresh).pipe(
        Effect.ensuring(Effect.sync(() => setRefreshing(false)))
      )
    );
  };

  return (
    <HistoryScreen
      notice={notice}
      noticesAddedAtom={noticesAddedAtom}
      history={useAtomValue(historyAtom)}
      rows={useAtomValue(historyRowsAtom)}
      filters={useAtomValue(historyFiltersAtom)}
      categories={useAtomValue(categoriesAtom)}
      categoriesFailed={useAtomValue(categoriesFailedAtom)}
      panel={useAtomValue(historyPanelAtom)}
      covered={useAtomValue(appLockAtom).covered}
      refreshing={refreshing}
      onRefresh={refresh}
      onLoadMore={loadMore}
      onOpenPanel={openPanel}
      onFilter={filter}
      onClearFilters={clearFilters}
      onOpen={openCorrection}
    />
  );
};

const systemBackAtom = Atom.make((get): void => {
  const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
    back();

    return true;
  });

  get.addFinalizer(() => subscription.remove());
});

const Correcting = ({
  correction,
  screenOptions,
}: Readonly<{
  correction: OpenedCorrection;
  screenOptions: (changed: boolean) => JSX.Element;
}>): JSX.Element => {
  const session = useAtomValue(sessionAtom);
  const categories = useAtomValue(categoriesAtom);
  const { covered } = useAtomValue(appLockAtom);
  const today = useAtomValue(todayAtom);

  useAtomMount(systemBackAtom);

  if (!Predicate.isTagged(session, "SignedIn")) return <></>;

  const { user } = session;
  const { timeZone } = user;
  const changed = isChanged({ correction, timeZone });

  return (
    <>
      {screenOptions(changed)}
      <CorrectionScreen
        {...{ correction, changed, categories, today, covered }}
        warning={deletionWarning({ transaction: correction.transaction, categories, user })}
        onEdit={edit}
        onOpenDetail={openDetail}
        onSave={save}
        onBack={back}
        onAskDeletion={askDeletion}
        onAnswer={answer}
      />
    </>
  );
};

export const CorrectionFeature = ({
  screenOptions,
}: Readonly<{ screenOptions: (changed: boolean) => JSX.Element }>): JSX.Element => (
  <View style={{ flex: 1, backgroundColor: usePalette().canvas }}>
    {Option.match(useAtomValue(shownCorrectionAtom), {
      onNone: () => null,
      onSome: (correction) => <Correcting correction={correction} screenOptions={screenOptions} />,
    })}
  </View>
);

export const CorrectionToastFeature = (): JSX.Element => {
  const corrections = useAtomValue(correctionsAtom);
  const categories = useAtomValue(categoriesAtom);
  const history = useAtomValue(historyAtom);
  const { outcome, count } = corrections.confirmed;
  const loaded = Predicate.isTagged(history, "Ready") ? history.transactions : [];

  return (
    <Toast
      confirmation={{
        kind: "corrected",
        count,
        title: outcome === "Deleted" ? "Movimiento eliminado" : "Cambios guardados",
        body: Option.none(),
      }}
      undo={Option.none()}
      failure={Option.map(nextUnsavedCorrection(corrections), ({ key, original, status }) => ({
        id: key,
        title: status === "Gone" ? "Este movimiento ya no existe" : "No se guardaron los cambios",
        body: Option.some(
          transactionName({
            transaction: loaded.find(({ id }) => id === original.id) ?? original,
            categories,
          })
        ),
        retry:
          status === "Gone"
            ? Option.none()
            : Option.some({ testID: "retry-correction", onPress: retry }),
        tone: "error",
        onHide: () => hideFailure(key),
      }))}
      hiddenFailures={corrections.sent.filter(({ status }) => status === "FailureHidden").length}
    />
  );
};
