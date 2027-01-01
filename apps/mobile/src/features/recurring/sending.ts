import type { RecurringDocument } from "@fidy/server/client";
import { Effect, FiberHandle, FiberSet, Option, Predicate, type Scope, Semaphore } from "effect";
import type { AtomRegistry } from "effect/reactivity";
import type { SessionFailure } from "@/session/contract";
import {
  type LedgerClient,
  ifStillCurrent,
  newRetryKey,
  retryUnanswered,
} from "@/session/ledger-client";
import { type WebSessionOwner, isUnauthenticatedError } from "@/session/owner";
import { failureDiagnostic } from "@/transport/diagnostics";
import { type BearerMissing, RetryKey } from "@/transport/http";
import { RecurringReady, type SentRecurringEdit } from "./contract";
import type { RecurringChange } from "./edits";
import { withRecurringEdit } from "./plan";
import { recurringAtom, recurringEditingAtom } from "./state";

type Registry = AtomRegistry.AtomRegistry;

type SendFailure =
  | Effect.Error<ReturnType<LedgerClient["recurringPlans"]["applyRecurringEdit"]>>
  | BearerMissing
  | SessionFailure;

type Deps = Readonly<{
  owner: WebSessionOwner["Service"];
  client: LedgerClient;
  reload: (registry: Registry) => Effect.Effect<void>;
}>;

type Submission = Readonly<{
  changes: ReadonlyArray<RecurringChange>;
  status: "Undoable" | "Sending";
}>;

export type UnsavedEdits = Readonly<{
  submit: (registry: Registry, submission: Submission) => Effect.Effect<void>;
  undo: (registry: Registry) => Effect.Effect<void>;
  retry: (registry: Registry) => Effect.Effect<void>;
}>;

type Sent = ReadonlyArray<SentRecurringEdit>;

const undoWindow = "4 seconds";

const isRefusal = ({ _tag }: SendFailure): boolean => _tag === "ValidationFailed";

const rewrite = (
  { owner }: Deps,
  registry: Registry,
  next: (sent: Sent) => Sent
): Effect.Effect<void> =>
  owner.writeIfCurrent(registry, recurringEditingAtom, ({ sent }) => ({ sent: next(sent) }));

const save = (
  deps: Deps,
  registry: Registry,
  { head, document }: Readonly<{ head: SentRecurringEdit; document: RecurringDocument }>
): Effect.Effect<void> => {
  const state = registry.get(recurringAtom);

  const shown =
    Predicate.isTagged(state, "Ready") && document.revision >= state.document.revision
      ? deps.owner.writeIfCurrent(
          registry,
          recurringAtom,
          RecurringReady.make({
            ...state,
            document,
            matched: withRecurringEdit({ state, edit: head.edit }).matched,
          })
        )
      : Effect.void;

  return shown.pipe(
    Effect.andThen(rewrite(deps, registry, (sent) => sent.filter(({ key }) => key !== head.key))),
    Effect.andThen(deps.reload(registry))
  );
};

const fail = Effect.fnUntraced(function* (
  deps: Deps,
  registry: Registry,
  { head, failure }: Readonly<{ head: SentRecurringEdit; failure: SendFailure }>
) {
  const isRefused = isRefusal(failure);
  const isGivenUp = isRefused && head.refused;
  const nextKey = yield* newRetryKey;

  const after = (each: SentRecurringEdit): SentRecurringEdit => {
    if (isGivenUp) return each.key === head.key ? { ...each, status: "Refused" } : each;

    const stopped: SentRecurringEdit =
      each.status === "Sending" ? { ...each, status: "Failed" } : each;

    return isRefused && each.key === head.key
      ? { ...stopped, refused: true, key: nextKey }
      : stopped;
  };

  yield* Effect.logWarning("The recurring edit was not saved", failureDiagnostic(failure));
  yield* rewrite(deps, registry, (sent) => sent.map(after));
  yield* deps.reload(registry);

  return isGivenUp;
});

const sendFirst = (deps: Deps, registry: Registry): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    if ((yield* deps.owner.registry) !== registry) return false;

    const head = registry.get(recurringEditingAtom).sent.find(({ status }) => status === "Sending");

    if (head === undefined) return false;

    const request = deps.client.recurringPlans.applyRecurringEdit({
      payload: { expectedRevision: "latest", edit: head.edit },
    });

    return yield* ifStillCurrent({ owner: deps.owner, registry, request }).pipe(
      retryUnanswered,
      Effect.provideService(RetryKey, Option.some(head.key)),
      Effect.flatMap(({ data }) =>
        ifStillCurrent({
          owner: deps.owner,
          registry,
          request: Effect.suspend(() => save(deps, registry, { head, document: data })),
        })
      ),
      Effect.as(true),
      Effect.catchIf(isUnauthenticatedError, () =>
        Effect.as(deps.owner.endIfCurrent(registry), false)
      ),
      Effect.catch((failure) => fail(deps, registry, { head, failure }))
    );
  }).pipe(Effect.withSpan("RecurringModel.send"));

const sentAgain =
  (retried: boolean) =>
  (each: SentRecurringEdit): SentRecurringEdit =>
    each.status === "Refused"
      ? each
      : { ...each, status: "Sending", refused: each.refused && retried };

type Line = Deps &
  Readonly<{
    undoing: FiberHandle.FiberHandle;
    sending: FiberSet.FiberSet;
    oneAtATime: Semaphore.Semaphore;
  }>;

const resume = (
  line: Line,
  registry: Registry,
  { added = [], retried = false }: Partial<Readonly<{ added: Sent; retried: boolean }>>
): Effect.Effect<void> =>
  rewrite(line, registry, (sent) => [...sent.map(sentAgain(retried)), ...added]).pipe(
    Effect.andThen(
      sendFirst(line, registry).pipe(
        Effect.repeat({ while: (isSettled) => isSettled }),
        line.oneAtATime.withPermit,
        FiberSet.run(line.sending)
      )
    ),
    Effect.asVoid
  );

const submit = Effect.fnUntraced(function* (
  line: Line,
  registry: Registry,
  { changes, status }: Submission
) {
  const added = yield* Effect.forEach(changes, (made) =>
    Effect.map(newRetryKey, (key): SentRecurringEdit => ({
      ...made,
      key,
      status,
      refused: false,
    }))
  );

  yield* FiberHandle.clear(line.undoing);
  yield* resume(line, registry, { added });

  if (status === "Sending") return;

  yield* Effect.sleep(undoWindow).pipe(
    Effect.andThen(resume(line, registry, {})),
    FiberHandle.run(line.undoing)
  );
});

export const unsavedEdits = (deps: Deps): Effect.Effect<UnsavedEdits, never, Scope.Scope> =>
  Effect.gen(function* () {
    const line: Line = {
      ...deps,
      undoing: yield* FiberHandle.make(),
      sending: yield* FiberSet.make(),
      oneAtATime: yield* Semaphore.make(1),
    };

    return {
      submit: (registry, submission) => submit(line, registry, submission),
      undo: (registry) =>
        Effect.andThen(
          FiberHandle.clear(line.undoing),
          rewrite(line, registry, (sent) => sent.filter(({ status }) => status !== "Undoable"))
        ),
      retry: (registry) =>
        Effect.andThen(FiberHandle.clear(line.undoing), resume(line, registry, { retried: true })),
    };
  });
