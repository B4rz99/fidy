import type { SqliteClient } from "@effect/sql-sqlite-do/SqliteClient";
import { Clock, Effect, Option, Predicate } from "effect";
import type { SqlClient } from "effect/sql/SqlClient";
import {
  HostedInferenceError,
  HostedInferenceFailureReason,
} from "~/hosted-inference/declarations";
import type { LocalIngestionEnvironment } from "~/ingestion/ingestion-contract";
import {
  chargeLocalProvider,
  reserveSharedProviderSpend,
} from "~/resource-admission/resource-admission";
import { withStoreCapacity } from "~/runtime/sqlite/sqlite";
import type { StoreCapacity } from "~/runtime/sqlite/sqlite-contract";

const isTemporaryFailure = Predicate.or(
  Predicate.isTagged("AdmissionUnavailable"),
  Predicate.or(Predicate.isTagged("InvalidOutput"), Predicate.isTagged("StructuredOutputTimedOut"))
);

export const isLastingModelFailure = ({ reason, retryable }: HostedInferenceError): boolean =>
  !retryable && !isTemporaryFailure(reason);

type ModelAdmission<Live, Failure, Requirements> = Readonly<{
  directory: LocalIngestionEnvironment["DIRECTORY"];
  findLive: (current: number) => Effect.Effect<Option.Option<Live>, Failure, Requirements>;
}>;

export const admitIngestionModel =
  <Live, Failure, Requirements>({
    directory,
    findLive,
  }: ModelAdmission<Live, Failure, Requirements>) =>
  (
    units: number
  ): Effect.Effect<
    boolean,
    HostedInferenceError,
    Requirements | SqlClient | SqliteClient | StoreCapacity
  > =>
    Effect.gen(function* () {
      const work = { phase: "model" as const, units };

      const live = Clock.currentTimeMillis.pipe(
        Effect.flatMap(findLive),
        Effect.map(Option.isSome)
      );

      const charged = yield* Effect.gen(function* () {
        const current = yield* Clock.currentTimeMillis;

        return (yield* live) && (yield* chargeLocalProvider(work, "user", current));
      }).pipe(withStoreCapacity("required"));

      return charged && (yield* reserveSharedProviderSpend(directory, work)) && (yield* live);
    }).pipe(
      Effect.tapError(Effect.logDebug),
      Effect.mapError(
        () =>
          new HostedInferenceError({
            reason: HostedInferenceFailureReason.AdmissionUnavailable(),
            retryable: false,
            retryAfter: Option.none(),
          })
      )
    );
