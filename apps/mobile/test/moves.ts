import { Transaction } from "@fidy/server/client";
import { type Duration, Effect, Schema } from "effect";
import { Sensor } from "@/commands/biometrics.fixture";
import { type AppCommand, Open, State } from "@/commands/catalog";
import { ChangePresence, type Presence } from "@/features/app-lock/contract";
import { AppLockModel } from "@/features/app-lock/model";
import { signedInAtom } from "@/features/authentication/model";
import { type DraftChanges, EditDraft } from "@/features/quick-record/contract";
import { OpenCorrection, SaveCorrection } from "@/features/transactions/contract";
import { type RouteName, routeNamed } from "@/navigation/routes";
import { WebSessionOwner } from "@/session/owner";
import { idOf, usualMovements } from "./fixtures";
import type { Observed } from "./local-app";
import { type Opening, openApp } from "./open-app";

const encodeTransaction = Schema.encodeSync(Transaction);

export const goTo = (name: typeof RouteName.Type): AppCommand =>
  Open.make({ route: routeNamed(name) });

export const become = (presence: Presence): AppCommand => ChangePresence.make({ presence });

export const openMovimientos = Effect.fnUntraced(function* (opening: Partial<Opening> = {}) {
  const app = yield* openApp({ transactions: usualMovements, ...opening });

  yield* app.run(State.make({}));

  const opened = yield* app.run(goTo("movimientos"));

  const correct = Effect.fnUntraced(function* (index: number, changes: DraftChanges) {
    yield* app.run(OpenCorrection.make({ id: idOf(index) }));
    yield* app.run(EditDraft.make({ changes }));

    return yield* app.run(SaveCorrection.make({}));
  });

  const saved = (index: number): ReadonlyArray<typeof Transaction.Encoded> =>
    app.accounts.alice.ledger.transactions
      .filter(({ id }) => id === idOf(index))
      .map((transaction) => encodeTransaction(transaction));

  return { ...app, opened, correct, saved };
});

export const openProtected = Effect.fnUntraced(function* (opening: Partial<Opening> = {}) {
  const app = yield* openApp({
    transactions: usualMovements,
    session: "Protected",
    sensor: "match",
    waits: "Held",
    ...opening,
  });

  const leaveFor = Effect.fnUntraced(function* (absence: Duration.Input) {
    yield* app.run(become("background"));
    yield* app.clock.pass(absence);
  });

  const showsTabs = app.within(
    WebSessionOwner.use((owner) =>
      Effect.map(owner.registry, (registry) => registry.get(signedInAtom))
    )
  );

  return {
    ...app,
    leaveFor,
    showsTabs,
    follow: (presence: Presence): Effect.Effect<Observed> =>
      AppLockModel.pipe(
        Effect.service,
        Effect.flatMap(({ changePresence }) => changePresence(presence)),
        app.within,
        Effect.andThen(app.observed)
      ),
    answerWith: (answer: Opening["sensor"]): Effect.Effect<void> =>
      Sensor.pipe(
        Effect.service,
        Effect.flatMap(({ answerWith }) => answerWith(answer)),
        app.within
      ),
  };
});
