import { describe, expect, it } from "@effect/vitest";
import { categoryIds } from "@fidy/server/client";
import { Duration, Effect, Fiber, Option } from "effect";
import { SensorAnswers, State } from "@/commands/catalog";
import { SetProtection, Unlock, decidePresence } from "@/features/app-lock/contract";
import { SessionEnded, choosingLogin } from "@/features/authentication/contract";
import {
  DashboardFailed,
  FeedFailed,
  FocusBar,
  MoreTransactions,
  RefreshDashboard,
  SelectPeriod,
} from "@/features/dashboard/contract";
import { EditDraft, OpenDetail, RecordDraft } from "@/features/quick-record/contract";
import {
  HistoryFailed,
  OpenCorrection,
  OpenHistoryPanel,
  noFilters,
} from "@/features/transactions/contract";
import { TransactionsModel } from "@/features/transactions/model";
import { routeNamed } from "@/navigation/routes";
import { UserUnavailable, signedOut } from "@/session/contract";
import { alice, idOf, namesOf, usualMovements, usualReviews } from "./fixtures";
import type { Observed } from "./local-app";
import { become, goTo, openProtected } from "./moves";
import { limited, noAnswer, unavailable } from "./network";
import type { Opening } from "./open-app";

const user = "GET /user";

const totals = "GET /transactions/totals";

const list = "GET /transactions";

const recordings = "POST /transactions";

const unlock = Unlock.make({});

const refresh = RefreshDashboard.make({});

const lookAt = State.make({});

const sensor = (answer: (typeof SensorAnswers.Type)["answer"]): typeof SensorAnswers.Type =>
  SensorAnswers.make({ answer });

const shownIn = ({
  lock: { screen, covered },
}: Observed): Pick<Observed["lock"], "screen" | "covered"> => ({ screen, covered });

const openUnlocked = Effect.fnUntraced(function* (opening: Partial<Opening> = {}) {
  const app = yield* openProtected(opening);
  const opened = yield* app.run(become("active"));

  expect(opened.lock.screen).toBe("App");
  expect(opened.session).toMatchObject({ user: { id: alice } });

  return app;
});

describe("the lock of a protected Fidy", () => {
  it.effect("asks for the User at once and keeps the session from the server until then", () =>
    Effect.gen(function* () {
      const { run, network, prompts, prompted } = yield* openProtected({ sensor: "wait" });
      const opening = yield* Effect.forkChild(run(become("active")));

      expect(yield* prompted).toBe("Unlock");

      const asking = yield* run(lookAt);

      expect(asking.lock).toStrictEqual({
        screen: "Lock",
        covered: false,
        asking: true,
        kind: "face-id",
        protection: "On",
        loggingOut: false,
      });
      expect(asking.session).toStrictEqual(signedOut);

      yield* run(sensor("mismatch"));

      const failed = yield* Fiber.join(opening);

      expect(failed.lock).toMatchObject({
        screen: "Lock",
        asking: false,
        notice: "NotConfirmed",
      });
      expect(network.requests()).toStrictEqual([]);
      expect(prompts).toHaveLength(1);

      yield* run(sensor("match"));

      const unlocked = yield* run(unlock);

      expect(unlocked.lock).toMatchObject({ screen: "App", asking: false });
      expect(unlocked.lock).not.toHaveProperty("notice");
      expect(unlocked.session).toMatchObject({ user: { id: alice } });
      expect(unlocked.feedRows).toHaveLength(usualMovements.length);
    })
  );

  it.effect("neither shows nor sends a pending recording until the User unlocks", () =>
    Effect.gen(function* () {
      const app = yield* openUnlocked({ transactions: [] });
      const { run, network, prompted, reopen, accounts, answerWith } = app;

      yield* prompted;
      network.answerNext(recordings, unavailable);
      yield* run(goTo("registrar"));
      yield* run(EditDraft.make({ changes: { amount: "45000", counterparty: "Panadería" } }));
      yield* run(RecordDraft.make({}));
      yield* app.clock.nextWait;
      yield* answerWith("wait");

      const fidy = yield* reopen;
      const opening = yield* Effect.forkChild(fidy.run(become("active")));

      yield* prompted;

      const locked = yield* fidy.run(lookAt);

      expect(locked.lock.screen).toBe("Lock");
      expect(locked.quickRecord.pending).toStrictEqual([]);
      expect(network.sent(recordings)).toBe(1);

      yield* answerWith("match");
      yield* Fiber.join(opening);
      yield* fidy.until(({ feedRows }) => feedRows.length === 1);

      expect(network.sent(recordings)).toBe(2);
      expect(namesOf(accounts.alice.ledger.transactions)).toStrictEqual(["Panadería"]);
    })
  );

  it.effect("sends on coming back a recording that storage had kept from being sent", () =>
    Effect.gen(function* () {
      const { run, until, network, storage, accounts } = yield* openUnlocked({ transactions: [] });

      yield* run(goTo("registrar"));
      yield* run(EditDraft.make({ changes: { amount: "45000", counterparty: "Panadería" } }));
      storage.refuse(true);

      const kept = yield* run(RecordDraft.make({}));

      expect(kept.quickRecord.pending).toMatchObject([{ status: "Sending" }]);

      storage.refuse(false);
      yield* run(become("background"));
      expect(network.sent(recordings)).toBe(0);
      yield* run(become("active"));
      yield* until(({ quickRecord }) => quickRecord.pending.length === 0);

      expect(namesOf(accounts.alice.ledger.transactions)).toStrictEqual(["Panadería"]);
    })
  );

  it.effect("stays open after 299 seconds away and closes after 300", () =>
    Effect.gen(function* () {
      const { run, network, prompts, prompted, leaveFor, answerWith } = yield* openUnlocked();

      yield* prompted;
      yield* leaveFor("299 seconds");

      expect((yield* run(become("active"))).lock.screen).toBe("App");
      expect(prompts).toHaveLength(1);

      yield* leaveFor("300 seconds");
      yield* answerWith("wait");

      const returning = yield* Effect.forkChild(run(become("active")));

      yield* prompted;

      const before = network.requests();

      yield* run(refresh);

      const locked = yield* run(MoreTransactions.make({}));

      expect(locked.lock).toMatchObject({ screen: "Lock", asking: true });
      expect(network.requests()).toStrictEqual(before);

      yield* answerWith("match");
      yield* Fiber.join(returning);

      const unlocked = yield* run(refresh);

      expect(unlocked.lock.screen).toBe("App");
      expect(unlocked.dashboard).toMatchObject({
        summary: { requested: "this-month" },
        refreshFailed: false,
      });
      expect(network.requests().length).toBeGreaterThan(before.length);
    })
  );

  it.effect("closes after five minutes of the monotonic clock although the wall says seconds", () =>
    Effect.gen(function* () {
      const { run, clock, leaveFor, answerWith } = yield* openUnlocked();

      yield* leaveFor("5 minutes");
      clock.shiftWall(Duration.seconds(-295));
      yield* answerWith("cancel");

      expect((yield* run(become("active"))).lock.screen).toBe("Lock");
    })
  );

  it.effect("closes at once when the wall clock was set back", () =>
    Effect.gen(function* () {
      const { run, clock, leaveFor, answerWith } = yield* openUnlocked();

      yield* leaveFor("1 second");
      clock.shiftWall(Duration.seconds(-2));
      yield* answerWith("cancel");

      expect((yield* run(become("active"))).lock.screen).toBe("Lock");
    })
  );

  it.effect("counts the app switcher as away and asks again only after five minutes more", () =>
    Effect.gen(function* () {
      const { run, clock, prompts, answerWith } = yield* openUnlocked();

      yield* answerWith("cancel");
      yield* run(become("inactive"));
      yield* clock.pass("4 minutes");
      yield* run(become("background"));
      yield* clock.pass("1 minute");
      yield* run(become("active"));

      expect(prompts).toHaveLength(2);

      yield* run(become("inactive"));
      yield* clock.pass("1 second");

      const soon = yield* run(become("active"));

      expect(soon.lock).toMatchObject({ screen: "Lock", asking: false });
      expect(prompts).toHaveLength(2);

      yield* run(become("inactive"));
      yield* clock.pass("5 minutes");
      yield* run(become("active"));

      expect(prompts).toHaveLength(3);
    })
  );

  it.effect.each<"stopped answering" | "lost the stored session">([
    "stopped answering",
    "lost the stored session",
  ])("still closes after five minutes when storage %s", (failure) =>
    Effect.gen(function* () {
      const { run, storage, leaveFor, answerWith } = yield* openUnlocked();

      yield* answerWith("cancel");
      yield* failure === "stopped answering"
        ? Effect.sync(() => storage.refuse(true))
        : storage.memory.remove;
      yield* leaveFor("5 minutes");

      const returned = yield* run(become("active"));

      expect(returned.lock).toMatchObject({ screen: "Lock", protection: "On" });
    })
  );

  it.effect("stays closed when the check passes while storage cannot be read", () =>
    Effect.gen(function* () {
      const app = yield* openUnlocked();
      const { run, network, storage, prompts, prompted, leaveFor, answerWith } = app;

      yield* prompted;
      yield* leaveFor("5 minutes");
      yield* answerWith("wait");

      const returning = yield* Effect.forkChild(run(become("active")));

      yield* prompted;

      const before = network.requests();

      storage.refuse(true);
      yield* answerWith("match");

      const passed = yield* Fiber.join(returning);

      expect(passed.lock).toMatchObject({ screen: "Lock", asking: false, notice: "NotConfirmed" });

      storage.refuse(false);
      yield* run(become("inactive"));
      yield* app.clock.pass("1 second");

      const returned = yield* run(become("active"));

      expect(returned.lock).toMatchObject({ screen: "Lock", asking: false });
      expect(network.requests()).toStrictEqual(before);
      expect(prompts).toHaveLength(2);

      expect((yield* run(unlock)).lock.screen).toBe("App");
    })
  );

  it.effect("ends at the next unlock a session that the phone lost", () =>
    Effect.gen(function* () {
      const { run, storage, leaveFor } = yield* openUnlocked();

      yield* leaveFor("5 minutes");
      yield* storage.memory.remove;

      const returned = yield* run(become("active"));

      expect(returned.session).toStrictEqual(signedOut);
      expect(returned.authentication).toMatchObject({ notice: SessionEnded.make({}) });
      expect(returned.lock).toMatchObject({ screen: "App", protection: "Off" });
    })
  );

  it.effect("closes when unlock was stored only after five minutes away", () =>
    Effect.gen(function* () {
      const { run, storage, leaveFor } = yield* openUnlocked({ session: "Open" });
      const { asked, release } = yield* storage.holdNext;

      const enabling = yield* Effect.forkChild(run(SetProtection.make({ enabled: true })));

      yield* asked;
      yield* leaveFor("5 minutes");
      yield* release;

      const stored = yield* Fiber.join(enabling);

      expect(stored.lock).toMatchObject({ screen: "Lock", protection: "On" });
    })
  );

  it.effect("takes the bearer from work in progress after five minutes in the background", () =>
    Effect.gen(function* () {
      const { run, network, clock, leaveFor } = yield* openUnlocked();

      yield* leaveFor("298 seconds");
      network.answerAll("GET /categories", limited);

      const reading = yield* Effect.forkChild(run(refresh));

      yield* clock.nextWait;
      yield* clock.pass("1 second");
      yield* clock.nextWait;

      const inTime = network.sent("GET /categories");

      yield* clock.pass("1 second");
      yield* Fiber.join(reading);

      expect(network.sent("GET /categories")).toBe(inTime);
    })
  );

  it.effect("never closes with unlock off", () =>
    Effect.gen(function* () {
      const { run, prompts, leaveFor } = yield* openUnlocked({ session: "Open" });

      yield* leaveFor("2 hours");

      const returned = yield* run(become("active"));

      expect(returned.lock).toMatchObject({ screen: "App", protection: "Off" });
      expect(prompts).toStrictEqual([]);
    })
  );

  it.effect("waits for the button when storage was unreadable at the time to ask", () =>
    Effect.gen(function* () {
      const { run, storage, prompts } = yield* openProtected();

      storage.refuse(true);
      yield* run(become("active"));
      storage.refuse(false);

      const readable = yield* run(lookAt);

      expect(readable.lock).toMatchObject({ screen: "Lock", asking: false });
      expect(prompts).toStrictEqual([]);

      yield* run(become("inactive"));

      const returned = yield* run(become("active"));

      expect(prompts).toStrictEqual(["Unlock"]);
      expect(returned.lock.screen).toBe("App");
    })
  );

  it.effect("clears an earlier notice, and shows none, when the check is cancelled", () =>
    Effect.gen(function* () {
      const { run, clock, prompts } = yield* openProtected({ sensor: "mismatch" });
      const failed = yield* run(become("active"));

      expect(failed.lock.notice).toBe("NotConfirmed");

      yield* run(sensor("cancel"));

      const cancelled = yield* run(unlock);

      expect(cancelled.lock).toMatchObject({ screen: "Lock", asking: false });
      expect(cancelled.lock).not.toHaveProperty("notice");

      yield* run(become("inactive"));
      yield* clock.pass("1 second");
      yield* run(become("active"));

      expect(prompts).toHaveLength(2);
    })
  );

  it.effect("opens at the top of Inicio after five minutes away", () =>
    Effect.gen(function* () {
      const { run, leaveFor } = yield* openUnlocked();

      yield* run(goTo("movimientos"));
      yield* run(OpenHistoryPanel.make({ panel: Option.some("search") }));
      yield* run(OpenCorrection.make({ id: idOf(2) }));
      yield* run(FocusBar.make({ bar: { currency: "COP", category: categoryIds.mercado } }));
      yield* run(OpenDetail.make({ detail: Option.some("day") }));

      const busy = yield* run(lookAt);

      expect(busy.focusedBars).toStrictEqual({ COP: categoryIds.mercado });
      expect(busy.corrections.open).toMatchObject({ value: { opened: Option.some("day") } });

      yield* leaveFor("5 minutes");

      const returned = yield* run(become("active"));

      expect(returned.route).toStrictEqual(routeNamed("inicio"));
      expect(returned.focusedBars).toStrictEqual({});
      expect(returned.historyPanel).toStrictEqual(Option.none());
      expect(returned.corrections.open).toStrictEqual(Option.none());
    })
  );

  it.effect("closes the detail that was open in Registrar after five minutes away", () =>
    Effect.gen(function* () {
      const { run, leaveFor } = yield* openUnlocked();

      yield* run(goTo("registrar"));

      const busy = yield* run(OpenDetail.make({ detail: Option.some("day") }));

      expect(busy.quickRecord.opened).toStrictEqual(Option.some("day"));

      yield* leaveFor("5 minutes");

      const returned = yield* run(become("active"));

      expect(returned.route).toStrictEqual(routeNamed("inicio"));
      expect(returned.quickRecord.opened).toStrictEqual(Option.none());
    })
  );

  it.effect("closes the movement open in Por revisar after five minutes away", () =>
    Effect.gen(function* () {
      const { run, leaveFor } = yield* openUnlocked({ reviews: usualReviews });
      const busy = yield* run(goTo("por-revisar"));

      expect(Option.isSome(busy.needsReview.open)).toBe(true);

      yield* leaveFor("5 minutes");

      const returned = yield* run(become("active"));

      expect(returned.route).toStrictEqual(routeNamed("inicio"));
      expect(returned.needsReview.open).toStrictEqual(Option.none());
    })
  );

  it.effect("ignores a change of the setting while it is closed", () =>
    Effect.gen(function* () {
      const { run, prompts, answerWith } = yield* openProtected({ sensor: "cancel" });

      yield* run(become("active"));
      yield* answerWith("match");

      const { lock } = yield* run(SetProtection.make({ enabled: false }));

      expect(lock).toMatchObject({ screen: "Lock", protection: "On" });
      expect(prompts).toStrictEqual(["Unlock"]);
    })
  );

  it.effect("waits to be in front before asking when the User leaves again", () =>
    Effect.gen(function* () {
      const { run, storage, prompts, leaveFor } = yield* openUnlocked();

      yield* leaveFor("5 minutes");

      const { asked, release } = yield* storage.holdNext;
      const returning = yield* Effect.forkChild(run(become("active")));

      yield* asked;
      yield* Effect.forkChild(run(become("inactive")));
      yield* release;
      yield* Fiber.join(returning);

      const away = yield* run(lookAt);

      expect(away.lock).toMatchObject({ screen: "Lock", covered: true, asking: true });
      expect(prompts).toHaveLength(1);

      const front = yield* run(become("active"));

      expect(prompts).toHaveLength(2);
      expect(front.lock.screen).toBe("App");
    })
  );

  const leaveWhileOpening = Effect.fnUntraced(function* () {
    const app = yield* openProtected();
    const { asked, release } = yield* app.network.hold(user);
    const first = yield* Effect.forkChild(app.run(become("active")));

    yield* app.prompted;
    yield* asked;
    yield* app.run(become("background"));
    app.clock.shiftWall("5 minutes");

    return { ...app, finishFirst: Effect.andThen(release, Fiber.join(first)) };
  });

  const leaveWhileUnlocking = Effect.fnUntraced(function* () {
    const app = yield* leaveWhileOpening();

    yield* app.answerWith("wait");

    const second = yield* Effect.forkChild(app.run(become("active")));

    yield* app.prompted;

    return { ...app, second };
  });

  it.effect("still waits to ask when an unlock from before ends while the User is away again", () =>
    Effect.gen(function* () {
      const { run, storage, prompts, finishFirst } = yield* leaveWhileOpening();
      const { asked, release } = yield* storage.holdNext;
      const returning = yield* Effect.forkChild(run(become("active")));

      yield* asked;
      yield* Effect.forkChild(run(become("inactive")));
      yield* release;
      yield* Fiber.join(returning);
      yield* finishFirst;

      const { lock } = yield* run(lookAt);

      expect(lock).toMatchObject({ screen: "Lock", covered: true, asking: true });
      expect(prompts).toHaveLength(1);
    })
  );

  it.effect("does not open when an unlock from before ends while the next check is asked", () =>
    Effect.gen(function* () {
      const { run, finishFirst } = yield* leaveWhileUnlocking();

      yield* finishFirst;

      const { lock } = yield* run(lookAt);

      expect(lock).toMatchObject({ screen: "Lock", asking: true });
    })
  );

  it.effect("does not open when an unlock from before ends after the next was cancelled", () =>
    Effect.gen(function* () {
      const { run, answerWith, second, finishFirst } = yield* leaveWhileUnlocking();

      yield* answerWith("cancel");
      yield* Fiber.join(second);
      yield* finishFirst;

      const { lock } = yield* run(lookAt);

      expect(lock).toMatchObject({ screen: "Lock", asking: false });
    })
  );

  it("counts an active Fidy as inactive while another Android activity is in front", () => {
    expect(decidePresence({ status: "active", isActivityInFront: false })).toBe("inactive");
    expect(decidePresence({ status: "active", isActivityInFront: true })).toBe("active");
    expect(decidePresence({ status: "background", isActivityInFront: false })).toBe("background");
  });
});

describe("the opening screen and Inicio", () => {
  it.effect("stays until the User, the summary and the history have loaded", () =>
    Effect.gen(function* () {
      const { run, network, follow } = yield* openProtected();
      const reads = yield* Effect.forEach([user, totals, list], (read) => network.hold(read));
      const opening = yield* Effect.forkChild(run(become("active")));

      const awayAndBack = Effect.all([
        Effect.map(follow("inactive"), shownIn),
        Effect.map(follow("active"), shownIn),
      ]);

      const seen = yield* Effect.forEach(reads, ({ asked, release }) =>
        asked.pipe(Effect.andThen(awayAndBack), Effect.tap(release))
      );

      const whileReading = [
        { screen: "Opening", covered: true },
        { screen: "Opening", covered: false },
      ];

      expect(seen).toStrictEqual([whileReading, whileReading, whileReading]);

      const opened = yield* Fiber.join(opening);

      expect(opened.lock.screen).toBe("App");
      expect(opened.dashboard).toMatchObject({ summary: { requested: "this-month" } });
      expect(opened.feedRows).toHaveLength(usualMovements.length);
    })
  );

  it.effect("waits for the data again when the User left for five minutes meanwhile", () =>
    Effect.gen(function* () {
      const { run, network, clock } = yield* openProtected();
      const before = yield* network.hold(totals);
      const after = yield* network.hold(totals);
      const first = yield* Effect.forkChild(run(become("active")));

      yield* before.asked;
      yield* run(become("background"));
      clock.shiftWall("5 minutes");

      const second = yield* Effect.forkChild(run(become("active")));

      yield* before.release;
      yield* after.asked;

      expect((yield* run(lookAt)).lock.screen).toBe("Opening");

      yield* after.release;
      yield* Fiber.join(first);

      expect((yield* Fiber.join(second)).lock.screen).toBe("App");
    })
  );

  it.effect("waits for a history that had failed before the User left for five minutes", () =>
    Effect.gen(function* () {
      const { run, network, clock } = yield* openProtected();

      network.answerNext(list, unavailable);
      yield* run(become("active"));

      const { asked, release } = yield* network.hold(list);

      yield* run(become("background"));
      yield* clock.pass("5 minutes");

      const returning = yield* Effect.forkChild(run(become("active")));

      yield* asked;

      expect((yield* run(lookAt)).lock.screen).toBe("Opening");

      yield* release;

      const opened = yield* Fiber.join(returning);

      expect(opened.lock.screen).toBe("App");
      expect(opened.feedRows).toHaveLength(usualMovements.length);
    })
  );

  it.effect("does not wait for another period when Inicio already had a summary", () =>
    Effect.gen(function* () {
      const { run, network, clock } = yield* openUnlocked();
      const { asked, release } = yield* network.hold(totals);

      const choosing = yield* Effect.forkChild(run(SelectPeriod.make({ period: "last-month" })));

      yield* asked;
      yield* run(become("background"));
      clock.shiftWall("5 minutes");

      const returned = yield* run(become("active"));

      expect(returned.lock.screen).toBe("App");
      expect(returned.dashboard).toMatchObject({ period: "last-month", previous: {} });

      yield* release;

      expect((yield* Fiber.join(choosing)).dashboard).toMatchObject({
        summary: { requested: "last-month" },
      });
    })
  );

  it.effect("opens Inicio with its failure notice when its data cannot be loaded", () =>
    Effect.gen(function* () {
      const { run, network } = yield* openProtected();

      network.answerAll(totals, unavailable);
      network.answerAll(list, unavailable);

      const opened = yield* run(become("active"));

      expect(opened.lock.screen).toBe("App");
      expect(opened.session).toMatchObject({ user: { id: alice } });
      expect(opened.dashboard).toStrictEqual(DashboardFailed.make({ period: "this-month" }));
      expect(opened.feed).toStrictEqual(FeedFailed.make({}));
    })
  );
});

describe("Inicio without a connection", () => {
  const openOffline = Effect.fnUntraced(function* (session: "Open" | "Protected") {
    const app = yield* openProtected({ session });

    app.network.disconnect();
    yield* app.run(become("active"));

    const opened = yield* app.run(lookAt);

    return { ...app, opened };
  });

  const failed = {
    session: UserUnavailable.make({}),
    dashboard: DashboardFailed.make({ period: "this-month" }),
    feed: FeedFailed.make({}),
  };

  it.effect.each<"Open" | "Protected">(["Open", "Protected"])(
    "opens without a User, and loads once there is one (%s session)",
    (session) =>
      Effect.gen(function* () {
        const { run, network, opened, showsTabs } = yield* openOffline(session);

        expect(opened.lock.screen).toBe("App");
        expect(opened).toMatchObject(failed);
        expect(yield* showsTabs).toBe(true);

        expect(yield* run(refresh)).toMatchObject(failed);

        network.answerNormally();

        const loaded = yield* run(refresh);

        expect(loaded.session).toMatchObject({ user: { id: alice } });
        expect(loaded.dashboard).toMatchObject({
          summary: { requested: "this-month" },
          refreshFailed: false,
        });
        expect(loaded.feedRows).toHaveLength(usualMovements.length);
      })
  );

  it.effect("leaves Movimientos without a User too, until a refresh there loads both", () =>
    Effect.gen(function* () {
      const { run, within, observed, network } = yield* openOffline("Open");
      const { history } = yield* run(goTo("movimientos"));

      expect(history).toStrictEqual(HistoryFailed.make({ filters: noFilters }));

      network.answerNormally();
      yield* within(TransactionsModel.use((model) => model.refresh));

      const { session, historyRows } = yield* observed;

      expect(session).toMatchObject({ user: { id: alice } });
      expect(historyRows).toHaveLength(usualMovements.length);
    })
  );

  it.effect("opens after one deadline when the User read is not answered", () =>
    Effect.gen(function* () {
      const { run, until, network, clock } = yield* openProtected();

      const { asked } = yield* network.hold(user);

      network.answerAll(user, noAnswer);

      const opening = yield* Effect.forkChild(run(become("active")));

      yield* asked;
      yield* clock.pass("15 seconds");

      const opened = yield* until(({ lock }) => lock.screen === "App");

      expect(opened).toMatchObject(failed);

      yield* clock.pass("15 seconds");
      yield* Fiber.join(opening);

      expect(network.sent(user)).toBe(2);
    })
  );

  it.effect("loads the User together with the period that the User chooses", () =>
    Effect.gen(function* () {
      const { run, network } = yield* openOffline("Open");

      network.answerNormally();

      const chosen = yield* run(SelectPeriod.make({ period: "last-month" }));

      expect(chosen.session).toMatchObject({ user: { id: alice } });
      expect(chosen.dashboard).toMatchObject({
        summary: { requested: "last-month" },
        refreshFailed: false,
      });
      expect(chosen.feedRows).toHaveLength(usualMovements.length);
    })
  );

  it.effect("returns to the login on a refresh when the server ended the session", () =>
    Effect.gen(function* () {
      const { run, network, sessions, storage, showsTabs } = yield* openOffline("Open");

      sessions.clear();
      network.answerNormally();

      const ended = yield* run(refresh);

      expect(ended.session).toStrictEqual(signedOut);
      expect(ended.authentication).toMatchObject({ notice: SessionEnded.make({}) });
      expect(yield* storage.memory.read).toStrictEqual(Option.none());
      expect(yield* showsTabs).toBe(false);
    })
  );

  it.effect("keeps the period chosen while an earlier retry waited for the User", () =>
    Effect.gen(function* () {
      const { run, network } = yield* openOffline("Open");

      network.answerNormally();

      const { asked, release } = yield* network.hold(user);
      const retrying = yield* Effect.forkChild(run(refresh));

      yield* asked;
      yield* run(SelectPeriod.make({ period: "last-month" }));
      yield* release;

      const { dashboard } = yield* Fiber.join(retrying);

      expect(dashboard).toMatchObject({
        summary: { requested: "last-month" },
        refreshFailed: false,
      });
    })
  );

  it.effect("loads on a refresh the last of the periods chosen before it", () =>
    Effect.gen(function* () {
      const { run, network } = yield* openOffline("Open");

      yield* run(SelectPeriod.make({ period: "last-week" }));
      yield* run(SelectPeriod.make({ period: "last-month" }));
      network.answerNormally();

      const { dashboard } = yield* run(refresh);

      expect(dashboard).toMatchObject({
        summary: { requested: "last-month" },
        refreshFailed: false,
      });
    })
  );

  it.effect("opens at the login, without tabs, when there is no stored session", () =>
    Effect.gen(function* () {
      const { run, network, showsTabs } = yield* openProtected({ session: "None" });

      network.disconnect();

      const opened = yield* run(become("active"));

      expect(opened.session).toStrictEqual(signedOut);
      expect(opened.lock.screen).toBe("App");
      expect(opened.authentication).toStrictEqual(choosingLogin);
      expect(yield* showsTabs).toBe(false);
    })
  );
});
