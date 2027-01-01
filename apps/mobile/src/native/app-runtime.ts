import { Effect, Fiber, ManagedRuntime, Option, Stream } from "effect";
import type { AtomRegistry } from "effect/reactivity";
import { AccountModel } from "@/features/account/model";
import { AppLockModel } from "@/features/app-lock/model";
import { followPresence } from "@/features/app-lock/presence.adapter";
import { AssistantModel } from "@/features/assistant/model";
import { BudgetsModel } from "@/features/budgets/model";
import { NeedsReviewModel } from "@/features/needs-review/model";
import { NoticesModel } from "@/features/notices/model";
import { RecurringModel } from "@/features/recurring/model";
import { UploadModel } from "@/features/upload/model";
import { CorrectionModel } from "@/features/transactions/model";
import { Navigator } from "@/navigation/navigator";
import type { AppRoute } from "@/navigation/routes";
import { WebSessionOwner } from "@/session/owner";
import { type NativeApp, nativeApp } from "./runtime";

const runtime = ManagedRuntime.make(nativeApp);

export const run = <A>(effect: Effect.Effect<A, never, NativeApp>): void => {
  runtime.runFork(effect);
};

run(followPresence);

export const observeRoute = (route: AppRoute): void =>
  run(
    Effect.gen(function* () {
      yield* (yield* Navigator).observe(route);

      const lock = yield* AppLockModel;
      const corrections = yield* CorrectionModel;
      const reviews = yield* NeedsReviewModel;
      const uploads = yield* UploadModel;
      const budgets = yield* BudgetsModel;
      const recurring = yield* RecurringModel;
      const assistant = yield* AssistantModel;
      const notices = yield* NoticesModel;
      const account = yield* AccountModel;

      yield* Effect.all(
        [
          lock.followRoute(route),
          corrections.followRoute(route),
          reviews.followRoute(route),
          uploads.followRoute(route),
          budgets.followRoute(route),
          recurring.followRoute(route),
          assistant.followRoute(route),
          notices.reread,
          account.followRoute,
        ],
        { concurrency: "unbounded", discard: true }
      );
    })
  );

const latest = { registry: Option.none<AtomRegistry.AtomRegistry>() };

const followRegistries = (changed: () => void): Effect.Effect<void, never, NativeApp> =>
  Effect.gen(function* () {
    const owner = yield* WebSessionOwner;
    const lock = yield* AppLockModel;

    const publish = (registry: AtomRegistry.AtomRegistry): Effect.Effect<void> =>
      Effect.sync(() => {
        latest.registry = Option.some(registry);
        changed();
      });

    yield* lock.refresh;
    yield* owner.state;
    yield* Stream.runForEach(owner.registries, publish);
  });

export const subscribeRegistry = (changed: () => void): (() => void) => {
  const following = runtime.runFork(followRegistries(changed));

  return () => {
    runtime.runFork(Fiber.interrupt(following));
  };
};

export const currentRegistry = (): Option.Option<AtomRegistry.AtomRegistry> => latest.registry;
