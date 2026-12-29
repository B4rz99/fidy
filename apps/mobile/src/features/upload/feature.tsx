import { useAtomValue } from "@effect/atom-react";
import type { StatementSubmissionId } from "@fidy/server/client";
import { Array as Arr, Effect, Match, Option, Predicate } from "effect";
import { type JSX, useState } from "react";
import { Platform } from "react-native";
import { appLockAtom } from "@/features/app-lock/model";
import { needsReviewAtom, reviewCategoriesAtom } from "@/features/needs-review/model";
import { presentFeedRows } from "@/features/transactions/contract";
import { run } from "@/native/app-runtime";
import { Navigator } from "@/navigation/navigator";
import { PorRevisar } from "@/navigation/routes";
import { sessionAtom } from "@/session/owner";
import { UploadIcon } from "@/ui/icon";
import { IconButton } from "@/ui/icon-button";
import { Toast } from "@/ui/toast";
import { RoomForToast } from "@/ui/toast-host";
import {
  type FileSource,
  PhoneFiles,
  RecordedWindow,
  SourcesWindow,
  type Upload,
  type UploadWindow,
} from "./contract";
import { UploadModel, uploadAtom } from "./model";
import {
  type Recovery,
  arrivalTitle,
  failureTitle,
  partialWarning,
  recoveries,
  shownName,
} from "./presentation";
import { UploadCard } from "./upload-card";
import { CameraDeniedPopup, RecordedPopup, SourcesPopup } from "./upload-window";

const withModel = (
  use: (model: UploadModel["Service"]) => Effect.Effect<void>
): Effect.Effect<void, never, UploadModel> => UploadModel.pipe(Effect.service, Effect.flatMap(use));

const show = (window: UploadWindow): void =>
  run(withModel((model) => model.openWindow(Option.some(window))));

const showSources = (): void => show(SourcesWindow.make({}));

const close = (): void => run(withModel((model) => model.openWindow(Option.none())));

const choose = (source: FileSource): void =>
  run(
    Effect.gen(function* () {
      yield* (yield* UploadModel).choose(source, yield* PhoneFiles);
    })
  );

const openSettings = (): void => {
  close();
  run(
    PhoneFiles.pipe(
      Effect.service,
      Effect.flatMap((phone) => phone.openSettings)
    )
  );
};

const review = (): void => {
  close();
  run(
    Navigator.pipe(
      Effect.service,
      Effect.flatMap((navigator) => navigator.open(PorRevisar.make({})))
    )
  );
};

const dismiss = (id: StatementSubmissionId): void => run(withModel((model) => model.dismiss(id)));

const retry = (id: StatementSubmissionId): void => run(withModel((model) => model.retry(id)));

const hideFailure = (id: StatementSubmissionId): void =>
  run(withModel((model) => model.hideFailure(id)));

const recover = (id: StatementSubmissionId, recovery: Recovery): void => {
  if (recovery === "Reintentar") return retry(id);

  dismiss(id);

  if (recovery === "Otra foto") return showSources();

  choose("statement");
};

export const UploadButtonFeature = (): JSX.Element => (
  <IconButton testID="upload" label="Subir" icon={UploadIcon} onPress={showSources} />
);

const open = ({ id, outcome }: Upload): void => {
  if (!Predicate.isTagged(outcome, "Recorded")) return;

  if (outcome.recorded === 0) {
    dismiss(id);

    return review();
  }

  show(RecordedWindow.make({ id }));
};

const loadMore = (): void => run(withModel((model) => model.loadMore));

export const UploadCardsFeature = (): JSX.Element => {
  const { uploads, unseenFailures } = useAtomValue(uploadAtom);

  return (
    <>
      {unseenFailures.length > 0 ? <RoomForToast /> : null}
      {uploads.map((upload) => (
        <UploadCard
          key={upload.id}
          upload={upload}
          onOpen={() => open(upload)}
          onRecover={(recovery) => recover(upload.id, recovery)}
          onDismiss={() => dismiss(upload.id)}
        />
      ))}
    </>
  );
};

const RecordedUpload = ({ upload }: Readonly<{ upload: Upload }>): JSX.Element => {
  const session = useAtomValue(sessionAtom);
  const categories = useAtomValue(reviewCategoriesAtom);
  const { pendingCount } = useAtomValue(needsReviewAtom);
  const { movements } = useAtomValue(uploadAtom);
  const { covered } = useAtomValue(appLockAtom);
  const { outcome } = upload;

  if (!Predicate.isTagged(outcome, "Recorded") || !Predicate.isTagged(session, "SignedIn")) {
    return <></>;
  }

  return (
    <RecordedPopup
      covered={covered}
      recorded={outcome.recorded}
      warning={partialWarning(outcome)}
      toReview={Math.min(outcome.toReview, pendingCount)}
      movements={movements}
      rows={presentFeedRows({
        transactions: Predicate.isTagged(movements, "Listed") ? movements.transactions : [],
        categories,
        user: session.user,
      })}
      onReview={review}
      onRetry={() => show(RecordedWindow.make({ id: upload.id }))}
      onLoadMore={loadMore}
      onClose={close}
    />
  );
};

const PickingWindow = ({
  window,
}: Readonly<{ window: "Sources" | "CameraDenied" }>): JSX.Element => {
  const { covered } = useAtomValue(appLockAtom);
  const [chosen, setChosen] = useState(Option.none<FileSource>());

  const props = {
    covered,
    onClose: close,
    onGone: Option.map(chosen, (source) => (): void => choose(source)),
  };

  const pick = (source: FileSource): void =>
    Platform.OS === "ios" ? setChosen(Option.some(source)) : choose(source);

  return window === "Sources" ? (
    <SourcesPopup {...props} onChoose={pick} />
  ) : (
    <CameraDeniedPopup
      {...props}
      onChoosePhoto={() => pick("photo")}
      onOpenSettings={openSettings}
    />
  );
};

export const UploadWindowFeature = (): JSX.Element => {
  const { window, uploads } = useAtomValue(uploadAtom);

  if (Option.isNone(window)) return <></>;

  return Match.value(window.value).pipe(
    Match.tagsExhaustive({
      Sources: () => <PickingWindow key="Sources" window="Sources" />,
      CameraDenied: () => <PickingWindow key="CameraDenied" window="CameraDenied" />,
      Recorded: ({ id }) =>
        Option.match(
          Arr.findFirst(uploads, (each) => each.id === id),
          { onNone: () => <></>, onSome: (upload) => <RecordedUpload upload={upload} /> }
        ),
    })
  );
};

export const UploadToastFeature = (): JSX.Element => {
  const { uploads, arrivals, latestArrival, unseenFailures } = useAtomValue(uploadAtom);

  return (
    <Toast
      confirmation={{
        kind: "uploaded",
        count: arrivals,
        title: Option.match(latestArrival, { onNone: () => "", onSome: arrivalTitle }),
        body: Option.flatMap(latestArrival, partialWarning),
      }}
      undo={Option.none()}
      failure={Arr.findFirst(uploads, ({ id }) => unseenFailures.includes(id)).pipe(
        Option.flatMap(({ id, source, name, outcome }) =>
          Predicate.isTagged(outcome, "Failed")
            ? Option.some({
                id,
                title: failureTitle({ source, reason: outcome.reason }),
                body: Option.liftPredicate(shownName({ source, name }), (text) => text !== ""),
                retry:
                  recoveries[outcome.reason] === "Reintentar"
                    ? Option.some({ testID: "retry-upload", onPress: () => retry(id) })
                    : Option.none(),
                onHide: () => hideFailure(id),
              })
            : Option.none()
        )
      )}
      hiddenFailures={0}
    />
  );
};
