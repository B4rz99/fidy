import { describe, expect, it } from "@effect/vitest";
import {
  ListedNotice,
  ManualForwardResult,
  NoticeId,
  ReadableNotice,
  TransactionId,
  TranscriptText,
  categoryIds,
} from "@fidy/server/client";
import { BigDecimal, DateTime, type Duration, Effect, Option } from "effect";
import { Login, Logout, SensorAnswers } from "@/commands/catalog";
import { AppLockModel } from "@/features/app-lock/model";
import {
  DraftMessage,
  OpenCard,
  OpenConversation,
  SendMessage,
  TransactionLink,
} from "@/features/assistant/contract";
import { RefreshDashboard } from "@/features/dashboard/contract";
import { LeaveReviews } from "@/features/needs-review/contract";
import { FollowNotice, type NoticesView, OpenNotices } from "@/features/notices/contract";
import { NoticesModel } from "@/features/notices/model";
import { signedOut } from "@/session/contract";
import { linksIn } from "@/ui/links";
import { manyReviews, now } from "./fixtures";
import type { Observed } from "./local-app";
import { become, goTo } from "./moves";
import { appliedYetUnavailable, unavailable } from "./network";
import { type Opening, openApp } from "./open-app";

const lostTransaction = TransactionId.make("90000000-0000-4000-8000-000000000001");

const listing = "GET /notices";

const marking = "POST /notices/seen";

const numbered = (index: number): NoticeId =>
  NoticeId.make(`80000000-0000-4000-8000-${String(index).padStart(12, "0")}`);

const noticed = ({
  index,
  ago,
  notice,
}: Readonly<{ index: number; ago: Duration.Input; notice: ReadableNotice }>): ListedNotice =>
  ListedNotice.make({
    id: numbered(index),
    notice,
    announcedAt: DateTime.subtractDuration(now, ago),
    seenAt: Option.none(),
  });

const forwarded = (outcome: ManualForwardResult): ReadableNotice =>
  ReadableNotice.cases.ManualForwardOutcome.make({ outcome });

const captured = noticed({
  index: 1,
  ago: "5 minutes",
  notice: forwarded(
    ManualForwardResult.cases.Captured.make({
      money: { amount: BigDecimal.make(45_900n, 0), currency: "COP" },
      counterparty: Option.some("Éxito"),
      categoryId: categoryIds.mercado,
    })
  ),
});

const waiting = noticed({
  index: 2,
  ago: "1 hour",
  notice: forwarded(ManualForwardResult.cases.NeedsReview.make({})),
});

const unsupported = noticed({
  index: 3,
  ago: "1 day",
  notice: ReadableNotice.cases.UnsupportedSender.make({}),
});

const address = `${"a1".repeat(24)}@fidymail.com`;

const disclosed = noticed({
  index: 4,
  ago: "2 days",
  notice: ReadableNotice.cases.ForwardingAddress.make({ address: TranscriptText.make(address) }),
});

const repeated = noticed({
  index: 5,
  ago: "3 days",
  notice: forwarded(
    ManualForwardResult.cases.Duplicate.make({
      money: { amount: BigDecimal.make(28_700n, 0), currency: "COP" },
      counterparty: Option.none(),
    })
  ),
});

const viewOf = ({ noticesView }: Pick<Observed, "noticesView">): NoticesView =>
  Option.getOrThrow(noticesView);

const newOnes = (state: Pick<Observed, "noticesView">): ReadonlyArray<boolean> =>
  viewOf(state).days.flatMap(({ cards }) => cards.map(({ isNew }) => isNew));

const timesByDay = (state: Pick<Observed, "noticesView">): ReadonlyArray<unknown> =>
  viewOf(state).days.map(({ label, cards }) => [label, cards.map(({ time }) => time)]);

const textsOf = (state: Pick<Observed, "noticesView">): ReadonlyArray<string> =>
  viewOf(state).days.flatMap(({ cards }) => cards.map(({ text }) => text));

const actionsOf = (state: Pick<Observed, "noticesView">): ReadonlyArray<string> =>
  viewOf(state).days.flatMap(({ cards }) => cards.flatMap(({ action }) => Option.toArray(action)));

const openAvisos = Effect.fnUntraced(function* (
  notices: ReadonlyArray<ListedNotice> = [captured, waiting, unsupported],
  opening: Partial<Opening> = {}
) {
  const app = yield* openApp({ notices, ...opening });
  const entered = yield* app.run(goTo("asistente"));

  return { ...app, entered, open: app.run(OpenNotices.make({ open: true })) };
});

describe("Avisos in Asistente", () => {
  it.effect("counts what is unread, then shows it by day, marked new, and remembers it seen", () =>
    Effect.gen(function* () {
      const { entered, open, run, accounts, reopen } = yield* openAvisos();

      expect(viewOf(entered).unseen).toBe(3);
      expect(viewOf(entered).latest).toEqual(
        Option.some(
          "Registré COP 45.900,00 en Éxito (mercado), del correo que reenviaste. Para que los próximos se registren solos, activa el reenvío automático en Gmail."
        )
      );

      const opened = yield* open;

      expect(viewOf(opened).unseen).toBe(0);
      expect(newOnes(opened)).toEqual([true, true, true]);
      expect(timesByDay(opened)).toEqual([
        ["Hoy", ["9:55 a. m.", "9:00 a. m."]],
        ["Ayer", ["10:00 a. m."]],
      ]);

      yield* run(OpenNotices.make({ open: false }));
      expect(newOnes(yield* open)).toEqual([false, false, false]);
      expect(accounts.alice.notices.map(({ seenAt }) => Option.isSome(seenAt))).toEqual([
        true,
        true,
        true,
      ]);

      const again = yield* (yield* reopen).run(goTo("asistente"));
      expect(viewOf(again).unseen).toBe(0);
    })
  );

  it.effect("does not count as new what WhatsApp or an agent already showed", () =>
    Effect.gen(function* () {
      const { accounts, entered, run, open } = yield* openAvisos([captured, waiting]);
      expect(viewOf(entered).unseen).toBe(2);

      accounts.alice.notices = [{ ...captured, seenAt: Option.some(now) }, waiting];

      expect(viewOf(yield* run(RefreshDashboard.make({}))).unseen).toBe(1);
      expect(newOnes(yield* open)).toEqual([false, true]);
    })
  );

  it.effect("counts what arrives while Avisos is out of sight, and sees it on the way back", () =>
    Effect.gen(function* () {
      const { accounts, open, run, until } = yield* openAvisos([waiting]);
      yield* open;
      accounts.alice.notices = [captured, ...accounts.alice.notices];
      yield* run(goTo("inicio"));
      expect(viewOf(yield* until((state) => viewOf(state).unseen === 1)).unseen).toBe(1);

      yield* run(goTo("asistente"));
      expect(newOnes(yield* until((state) => viewOf(state).unseen === 0))).toEqual([true, true]);
    })
  );

  it.effect("marks them seen once the server answers again, without counting them meanwhile", () =>
    Effect.gen(function* () {
      const { accounts, network, open, run, clock } = yield* openAvisos([captured]);
      network.answerNext(marking, unavailable, appliedYetUnavailable);

      expect(viewOf(yield* open).unseen).toBe(0);
      expect(viewOf(yield* run(RefreshDashboard.make({}))).unseen).toBe(0);

      yield* clock.pass("10 seconds");
      expect(Option.isSome(accounts.alice.notices[0]?.seenAt ?? Option.none())).toBe(true);
    })
  );

  it.effect("marks them seen with the next read when the server gave no answer at all", () =>
    Effect.gen(function* () {
      const { accounts, network, open, run, clock } = yield* openAvisos([captured]);
      network.answerAll(marking, unavailable);
      yield* open;
      yield* clock.pass("1 hour");
      expect(accounts.alice.notices[0]?.seenAt).toEqual(Option.none());

      network.answerNormally();
      yield* run(OpenNotices.make({ open: false }));
      yield* run(goTo("inicio"));
      expect(viewOf(yield* run(RefreshDashboard.make({}))).unseen).toBe(0);

      yield* clock.pass("1 second");
      expect(Option.isSome(accounts.alice.notices[0]?.seenAt ?? Option.none())).toBe(true);
    })
  );

  it.effect("counts what arrived while Fidy was in the background", () =>
    Effect.gen(function* () {
      const { accounts, run, until } = yield* openAvisos([waiting]);
      yield* run(become("background"));
      accounts.alice.notices = [captured, waiting];
      yield* run(become("active"));

      expect(viewOf(yield* until((state) => viewOf(state).unseen === 2)).unseen).toBe(2);
    })
  );

  it.effect("counts what arrived while Fidy was locked", () =>
    Effect.gen(function* () {
      const { accounts, run, within, until, clock } = yield* openAvisos([waiting], {
        session: "Protected",
        sensor: "match",
      });

      expect(viewOf(yield* run(become("active"))).unseen).toBe(1);
      yield* run(become("background"));
      yield* clock.pass("1 hour");
      accounts.alice.notices = [captured, waiting];
      yield* within(AppLockModel.use((model) => model.changePresence("active")));

      const unlocked = yield* until(
        (state) => Option.isSome(state.noticesView) && viewOf(state).unseen === 2
      );

      expect(unlocked.lock.screen).toBe("App");

      yield* run(goTo("asistente"));
      expect(viewOf(yield* run(OpenNotices.make({ open: true }))).unseen).toBe(0);
    })
  );

  it.effect("sees them after logging out from the lock and logging in again", () =>
    Effect.gen(function* () {
      const { run, clock } = yield* openAvisos([waiting], {
        session: "Protected",
        sensor: "match",
      });

      yield* run(become("active"));
      yield* run(SensorAnswers.make({ answer: "cancel" }));
      yield* run(become("background"));
      yield* clock.pass("1 hour");
      expect((yield* run(become("active"))).lock.screen).toBe("Lock");

      yield* run(Logout.make({}));
      yield* run(Login.make({ as: "alice" }));
      yield* run(goTo("asistente"));
      expect(newOnes(yield* run(OpenNotices.make({ open: true })))).toEqual([true]);
    })
  );

  it.effect("sees them after an unlock that finds no session and logging in again", () =>
    Effect.gen(function* () {
      const { run, clock, storage } = yield* openAvisos([waiting], {
        session: "Protected",
        sensor: "match",
      });

      yield* run(become("active"));
      yield* run(become("background"));
      yield* clock.pass("1 hour");
      yield* storage.memory.remove;
      expect((yield* run(become("active"))).session).toStrictEqual(signedOut);

      yield* run(Login.make({ as: "alice" }));
      yield* run(goTo("asistente"));
      expect(newOnes(yield* run(OpenNotices.make({ open: true })))).toEqual([true]);
      expect(viewOf(yield* run(goTo("inicio"))).unseen).toBe(0);
    })
  );

  it.effect("counts what arrived when a card of an answer leads to another screen", () =>
    Effect.gen(function* () {
      const { accounts, run, until } = yield* openAvisos([waiting]);
      accounts.alice.notices = [captured, ...accounts.alice.notices];

      yield* run(OpenCard.make({ link: TransactionLink.make({ id: lostTransaction }) }));

      yield* until((state) => viewOf(state).unseen === 2);
    })
  );

  it.effect("leaves as unseen what arrives while a conversation covers Avisos", () =>
    Effect.gen(function* () {
      const { accounts, open, run } = yield* openAvisos([waiting]);
      yield* open;
      yield* run(DraftMessage.make({ text: "¿Cómo voy este mes?" }));
      expect((yield* run(SendMessage.make({}))).notices.open).toBe(false);
      accounts.alice.notices = [captured, ...accounts.alice.notices];

      expect(viewOf(yield* run(RefreshDashboard.make({}))).unseen).toBe(1);
    })
  );

  it.effect("leaves as unseen what is read while Fidy is not on screen", () =>
    Effect.gen(function* () {
      const { accounts, open, run, within, network, until, clock } = yield* openAvisos([waiting]);
      yield* open;
      yield* clock.pass("1 second");

      const { asked, release } = yield* network.hold(listing);
      yield* within(NoticesModel.use((model) => model.reread));
      yield* asked;
      accounts.alice.notices = [captured, ...accounts.alice.notices];
      yield* run(become("background"));
      yield* release;
      yield* until((state) => viewOf(state).unseen === 1);
      expect(accounts.alice.notices[0]?.seenAt).toEqual(Option.none());

      yield* run(become("active"));
      yield* until((state) => viewOf(state).unseen === 0);
    })
  );

  it.effect("sees on the way back what it had read, also when it cannot be read again", () =>
    Effect.gen(function* () {
      const { accounts, open, run, within, network, until, clock } = yield* openAvisos([waiting]);
      yield* open;
      yield* clock.pass("1 second");

      const { asked, release } = yield* network.hold(listing);
      yield* within(NoticesModel.use((model) => model.reread));
      yield* asked;
      accounts.alice.notices = [captured, ...accounts.alice.notices];
      yield* run(become("background"));
      yield* release;
      yield* until((state) => viewOf(state).unseen === 1);

      network.answerAll(listing, unavailable);
      yield* run(become("active"));
      const back = yield* until((state) => viewOf(state).unseen === 0);
      expect(newOnes(back)).toEqual([true, true]);
    })
  );

  it.effect("has nothing to open without Notices", () =>
    Effect.gen(function* () {
      const { open } = yield* openAvisos([]);

      expect((yield* open).notices.open).toBe(false);
    })
  );

  it.effect("closes the list when the last Notice is gone", () =>
    Effect.gen(function* () {
      const { accounts, open, run } = yield* openAvisos([waiting]);
      yield* open;
      accounts.alice.notices = [];

      expect((yield* run(RefreshDashboard.make({}))).notices.open).toBe(false);
    })
  );

  it.effect("says nothing when the first read fails, and reads them on the next one", () =>
    Effect.gen(function* () {
      const { network, run } = yield* openApp({
        notices: [waiting],
        session: "Protected",
        sensor: "match",
      });

      network.answerAll(listing, unavailable);

      const failed = yield* run(become("active"));
      expect(failed.notices.loading).toBe("Failed");
      expect(viewOf(failed).latest).toEqual(Option.none());
      expect(failed.notices.refreshFailed).toBe(false);

      network.answerNormally();
      expect(viewOf(yield* run(goTo("asistente"))).unseen).toBe(1);
    })
  );

  it.effect("reads them again after an answer, and closes for the conversation opened next", () =>
    Effect.gen(function* () {
      const { accounts, open, run, until } = yield* openAvisos([waiting]);
      accounts.alice.notices = [{ ...waiting, seenAt: Option.some(now) }];
      yield* run(DraftMessage.make({ text: "¿Qué avisos tengo?" }));
      yield* run(SendMessage.make({}));
      const answered = yield* until((state) => viewOf(state).unseen === 0);

      const id = Option.map(answered.assistant.open, (conversation) => conversation.id);
      yield* run(OpenConversation.make({ id: Option.none() }));
      expect((yield* open).notices.open).toBe(true);
      expect((yield* run(OpenConversation.make({ id }))).notices.open).toBe(false);
    })
  );

  it.effect("keeps the message being written when Avisos opens", () =>
    Effect.gen(function* () {
      const { open, run } = yield* openAvisos();
      yield* run(DraftMessage.make({ text: "Gasté 45.000 en" }));

      expect((yield* open).assistant.draft).toBe("Gasté 45.000 en");
    })
  );

  it.effect("tells the Forwarding address as a link, and a repeated expense without its name", () =>
    Effect.gen(function* () {
      const { entered } = yield* openAvisos([disclosed, repeated]);

      const [told, duplicate] = textsOf(entered);
      expect(linksIn(told ?? "")).toEqual([address]);
      expect(duplicate).toBe(
        "El gasto de COP 28.700,00 ya estaba registrado, así que no lo registré otra vez."
      );
    })
  );

  it.effect("keeps the ones already read and says so when they cannot be read again", () =>
    Effect.gen(function* () {
      const { entered, network, run } = yield* openAvisos();
      network.answerAll(listing, unavailable);

      const failed = yield* run(RefreshDashboard.make({}));
      expect(viewOf(failed).days).toEqual(viewOf(entered).days);
      expect(failed.notices.refreshFailed).toBe(true);

      network.answerNormally();
      expect((yield* run(RefreshDashboard.make({}))).notices.refreshFailed).toBe(false);
    })
  );

  it.effect("leads to Por revisar and to the guide", () =>
    Effect.gen(function* () {
      const { open, run } = yield* openAvisos();

      expect(actionsOf(yield* open)).toEqual(["GmailGuide", "Review", "SupportedBanks"]);

      expect((yield* run(FollowNotice.make({ action: "GmailGuide" }))).openedPage).toEqual(
        Option.some("https://docs.fidyapp.com/correo/gmail")
      );
      expect((yield* run(FollowNotice.make({ action: "SupportedBanks" }))).openedPage).toEqual(
        Option.some("https://docs.fidyapp.com/correo/gmail#2-crea-el-filtro-de-tus-bancos")
      );
      expect((yield* run(FollowNotice.make({ action: "Review" }))).route._tag).toBe("por-revisar");
    })
  );

  it.effect.each([{ before: 0 }, { before: 1 }])(
    "leads to a movement that arrived after Por revisar was read with $before waiting",
    ({ before }) =>
      Effect.gen(function* () {
        const { accounts, open, run, until } = yield* openAvisos([waiting], {
          reviews: manyReviews(before),
        });

        expect((yield* run(goTo("movimientos"))).needsReview.pendingCount).toBe(before);
        yield* run(goTo("asistente"));
        yield* open;
        accounts.alice.reviews = manyReviews(before + 1);
        yield* run(FollowNotice.make({ action: "Review" }));

        const opened = yield* until(({ needsReview }) => needsReview.pendingCount === before + 1);

        expect(Option.isSome(opened.needsReview.open)).toBe(true);
      })
  );

  it.effect("returns from Por revisar to Avisos, and to Movimientos from elsewhere", () =>
    Effect.gen(function* () {
      const { accounts, open, run, until } = yield* openAvisos([waiting], {
        reviews: manyReviews(1),
      });

      yield* open;
      yield* run(FollowNotice.make({ action: "Review" }));
      yield* until(({ needsReview }) => Option.isSome(needsReview.open));
      accounts.alice.notices = [captured, ...accounts.alice.notices];

      const back = yield* run(LeaveReviews.make({}));
      expect([back.route._tag, back.notices.open]).toEqual(["asistente", true]);
      expect(back.needsReview.open).toEqual(Option.none());
      expect(newOnes(yield* until((state) => textsOf(state).length === 2))).toEqual([true, true]);

      yield* run(FollowNotice.make({ action: "Review" }));
      accounts.alice.notices = [];
      yield* run(become("background"));
      yield* run(become("active"));
      yield* until((state) => textsOf(state).length === 0);
      const emptied = yield* run(LeaveReviews.make({}));
      expect([emptied.route._tag, emptied.notices.open]).toEqual(["asistente", false]);

      yield* run(goTo("inicio"));
      yield* run(goTo("por-revisar"));
      expect((yield* run(LeaveReviews.make({}))).route._tag).toBe("movimientos");

      yield* run(goTo("asistente"));
      yield* run(OpenNotices.make({ open: false }));
      yield* run(goTo("por-revisar"));
      expect((yield* run(LeaveReviews.make({}))).route._tag).toBe("movimientos");
    })
  );
});
