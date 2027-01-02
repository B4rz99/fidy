import { useAtomMount, useAtomValue } from "@effect/atom-react";
import type { NeedsReviewItemId } from "@fidy/server/client";
import { Effect, Option, Predicate } from "effect";
import { Atom } from "effect/reactivity";
import type { JSX, ReactNode } from "react";
import { appLockAtom } from "@/features/app-lock/model";
import { HistoryFeature } from "@/features/transactions/feature";
import { historyAtom } from "@/features/transactions/model";
import { run } from "@/native/app-runtime";
import { Navigator } from "@/navigation/navigator";
import { type AppRoute, Movimientos, PorRevisar } from "@/navigation/routes";
import { sessionAtom } from "@/session/owner";
import { Toast } from "@/ui/toast";
import type { FactChanges, ReviewFact } from "./contract";
import { canSend } from "./facts";
import { NeedsReviewModel, needsReviewAtom } from "./model";
import { failureTitle, reviewName } from "./presentation";
import { ReviewScreen } from "./screen";
import { latestSent, reviewCategoriesAtom, reviewTodayAtom } from "./state";
import { WaitingNotice } from "./waiting-notice";

export { CurrencyPicker, SuggestedCurrencies } from "./currency-picker";

const withModel = (
  use: (model: NeedsReviewModel["Service"]) => Effect.Effect<void>
): Effect.Effect<void, never, NeedsReviewModel> =>
  NeedsReviewModel.pipe(Effect.service, Effect.flatMap(use));

const go = (route: AppRoute): void =>
  run(
    Navigator.pipe(
      Effect.service,
      Effect.flatMap((navigator) => navigator.open(route))
    )
  );

const openQueue = (): void => go(PorRevisar.make({}));

const leaveQueue = (): void => run(withModel((model) => model.leave));

const openMovements = (): void => go(Movimientos.make({}));

const refresh = (): void => run(withModel((model) => model.refresh));

const edit = (changes: FactChanges): void => run(withModel((model) => model.edit(changes)));

const openFact = (fact: Option.Option<ReviewFact>): void =>
  run(withModel((model) => model.openFact(fact)));

const searchCurrency = (text: string): void =>
  run(withModel((model) => model.searchCurrency(text)));

const confirm = (): void => run(withModel((model) => model.confirm));

const skip = (): void => run(withModel((model) => model.skip));

const undoSkip = (): void => run(withModel((model) => model.undoSkip));

const retry = (): void => run(withModel((model) => model.retry));

const hideFailure = (id: NeedsReviewItemId): void =>
  run(withModel((model) => model.hideFailure(id)));

const sessionLoadAtom = Atom.make((get): void => {
  get(sessionAtom);
  run(withModel((model) => model.ensureLoaded));
});

export const WaitingCount = ({
  children,
}: Readonly<{ children: (count: number) => JSX.Element }>): JSX.Element => {
  useAtomMount(sessionLoadAtom);

  return children(useAtomValue(needsReviewAtom).pendingCount);
};

const WaitingNoticeFeature = (): JSX.Element => {
  const { pendingCount } = useAtomValue(needsReviewAtom);

  return pendingCount === 0 ? <></> : <WaitingNotice count={pendingCount} onPress={openQueue} />;
};

export const HistoryWithReviewsFeature = ({
  notice,
  noticesAddedAtom,
}: Readonly<{ notice: ReactNode; noticesAddedAtom: Atom.Atom<number> }>): JSX.Element => (
  <HistoryFeature
    notice={
      <>
        {notice}
        <WaitingNoticeFeature />
      </>
    }
    noticesAddedAtom={noticesAddedAtom}
    onRefresh={refresh}
  />
);

const categoriesFailedAtom = Atom.make(
  (get): boolean =>
    get(reviewCategoriesAtom).length === 0 && Predicate.isTagged(get(historyAtom), "Failed")
);

export const NeedsReviewFeature = (): JSX.Element => (
  <ReviewScreen
    state={useAtomValue(needsReviewAtom)}
    categories={useAtomValue(reviewCategoriesAtom)}
    categoriesFailed={useAtomValue(categoriesFailedAtom)}
    today={useAtomValue(reviewTodayAtom)}
    covered={useAtomValue(appLockAtom).covered}
    onBack={leaveQueue}
    onOpenMovements={openMovements}
    onRetry={refresh}
    onEdit={edit}
    onOpenFact={openFact}
    onSearchCurrency={searchCurrency}
    onConfirm={confirm}
    onSkip={skip}
  />
);

export const ReviewToastFeature = (): JSX.Element => {
  const state = useAtomValue(needsReviewAtom);
  const { sent, confirmations, latestAction } = state;

  return (
    <Toast
      confirmation={{
        kind: "reviewed",
        count: Option.contains(latestAction, "Confirm") ? confirmations : 0,
        title: "Movimiento registrado",
        body: Option.none(),
      }}
      undo={Option.map(latestSent(state, "Undoable"), ({ review }) => ({
        id: review.id,
        title: "Pendiente omitido",
        testID: "undo-skip",
        onPress: undoSkip,
      }))}
      failure={Option.map(latestSent(state, "Failed", "Gone"), (failed) => ({
        id: failed.review.id,
        title: failureTitle(failed),
        body: Option.some(reviewName(failed.review)),
        retry:
          failed.status === "Gone" || !canSend(failed)
            ? Option.none()
            : Option.some({ testID: "retry-review", onPress: retry }),
        tone: "error",
        onHide: () => hideFailure(failed.review.id),
      }))}
      hiddenFailures={sent.filter(({ status }) => status === "FailureHidden").length}
    />
  );
};
