import { NodeFileSystem } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Clock, Effect, Schema } from "effect";
import { afterAll, expect } from "vitest";
import { TranscriptText } from "~/agent/model.pure";
import { Sha256Digest } from "~/consent/model.pure";
import { dayMs } from "~/kernel/time.pure";
import { connected, connectedJourney, tool } from "~/oauth-agents/connection.test-fixture";
import { newId } from "~/secret-material/secret-material";
import { closeSharedNativeRuntimes } from "~/test-support/financial-user-store.test-fixture";
import { native } from "~/test-support/user-store.test-fixture";
import { ManualForwardResult, Notice } from "./model.pure";
import { listedNotices, markSeen } from "./notice-agent.test-fixture";

afterAll(closeSharedNativeRuntimes);

const Suggested = Schema.Struct({
  structuredContent: Schema.Struct({ next: Schema.Array(Schema.Struct({ tool: Schema.String })) }),
});

type Staged = Readonly<{ notice: Notice; stagedMs: number }> &
  Partial<Readonly<{ notBeforeMs: number; expiresMs: number }>>;

const openInbox = Effect.gen(function* () {
  const agent = yield* connectedJourney(["read", "write"]);
  const now = yield* Clock.currentTimeMillis;

  return {
    agent,
    now,
    insert: Effect.fn(function* ({ notice, stagedMs, notBeforeMs, expiresMs }: Staged) {
      const id = newId();
      const encoded = yield* Schema.encodeEffect(Schema.fromJsonString(Notice))(notice);

      yield* native(() =>
        agent.exec(
          "INSERT INTO notices(id,user_id,kind,natural_key,notice_json,correlation,staged_ms,not_before_ms,expires_ms,retain_until_ms,due_ms) VALUES(?1,?2,?3,?1,?4,?1,?5,?6,?7,?8,?5)",
          id,
          agent.holder.user,
          notice._tag,
          encoded,
          stagedMs,
          notBeforeMs ?? stagedMs,
          expiresMs ?? stagedMs + dayMs,
          stagedMs + 7 * dayMs
        )
      );

      return id;
    }),
    suggested: agent.call(tool("categories.listCategories")).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Suggested)),
      Effect.map(({ structuredContent }) => structuredContent.next.map((next) => next.tool))
    ),
  };
});

const anyInstant: unknown = expect.any(String);

const reading = ["notices.listNotices"];

const pageSize = 50;

const manualForward = (): Notice =>
  Notice.cases.ManualForwardOutcome.make({
    receipt: newId(),
    text: TranscriptText.make("Registré $36.900 en Comercio (Restaurantes)."),
    outcome: ManualForwardResult.cases.NeedsReview.make({}),
  });

it.layer(NodeFileSystem.layer, { excludeTestServices: true })((test) => {
  test.effect(
    "a User-owned agent reads recent Notices through the MCP query and they are no longer new for another connection once marked seen",
    () =>
      Effect.gen(function* () {
        const { agent, now, insert } = yield* openInbox;
        yield* insert({ notice: manualForward(), stagedMs: now - 1000 });
        yield* insert({
          notice: Notice.cases.UnsupportedSender.make({
            digest: Sha256Digest.make("ab".repeat(32)),
            text: TranscriptText.make("Ese remitente no es un banco que entienda todavía."),
          }),
          stagedMs: now - 2000,
        });
        yield* insert({
          notice: Notice.cases.GmailForwardingVerified.make({
            digest: Sha256Digest.make("cd".repeat(32)),
          }),
          stagedMs: now - 3000,
        });
        yield* insert({ notice: Notice.cases.WhatsAppConnected.make({}), stagedMs: now - 4000 });

        const notices = yield* listedNotices(agent);
        expect(notices.map(({ notice, seenAt }) => [notice._tag, seenAt])).toEqual([
          ["ManualForwardOutcome", null],
          ["UnsupportedSender", null],
          ["GmailForwardingVerified", null],
        ]);
        expect(yield* listedNotices(agent)).toEqual(notices);

        yield* markSeen(agent, notices);
        const other = yield* connected(agent, agent.holder.user, ["read"]);
        expect((yield* listedNotices(other)).map(({ seenAt }) => seenAt)).toEqual(
          notices.map(() => anyInstant)
        );
      })
  );

  test.effect("canonical responses suggest reading Notices only while unread ones exist", () =>
    Effect.gen(function* () {
      const { agent, now, insert, suggested } = yield* openInbox;
      expect(yield* suggested).toEqual([]);

      yield* insert({ notice: manualForward(), stagedMs: now - 1000 });
      expect(yield* suggested).toEqual(reading);

      const listed = yield* listedNotices(agent);
      expect(yield* suggested).toEqual(reading);

      yield* markSeen(agent, listed);
      expect(yield* suggested).toEqual([]);
    })
  );

  test.effect("suggests an unread Notice beyond the first listing page", () =>
    Effect.gen(function* () {
      const { agent, now, insert, suggested } = yield* openInbox;
      const oldest = yield* insert({ notice: manualForward(), stagedMs: now - 51_000 });

      yield* Effect.forEach(
        Array.from({ length: pageSize }, (_, index) => now - index * 1000),
        (stagedMs) => insert({ notice: manualForward(), stagedMs }),
        { discard: true }
      );

      const firstPage = yield* listedNotices(agent);
      expect(firstPage).toHaveLength(pageSize);
      expect(firstPage.map(({ id }) => id)).not.toContain(oldest);

      yield* markSeen(agent, firstPage);
      expect(yield* suggested).toEqual(reading);
    })
  );

  test.effect(
    "lists a wanted Notice beyond fifty unwanted newer ones and stops suggesting it once seen",
    () =>
      Effect.gen(function* () {
        const { agent, now, insert, suggested } = yield* openInbox;
        yield* native(() =>
          agent.exec(
            "INSERT INTO provider_credentials(issuer,subject,user_id,established_at_ms) VALUES('https://issuer.example',?1,?1,?2)",
            agent.holder.user,
            now
          )
        );
        const wanted = yield* insert({ notice: manualForward(), stagedMs: now - 51_000 });

        yield* Effect.forEach(
          Array.from({ length: pageSize }, (_, index) => index),
          (index) => {
            const trialEndsAt = now + (index + 2) * dayMs;

            return insert({
              notice: Notice.cases.ProviderLinkReminder.make({ trialEndsAt }),
              stagedMs: now - index * 1000,
              expiresMs: trialEndsAt,
            });
          },
          { discard: true }
        );

        const listed = yield* listedNotices(agent);
        expect(listed.map(({ id }) => id)).toEqual([wanted]);
        expect(yield* suggested).toEqual(reading);

        yield* markSeen(agent, listed);
        expect(yield* suggested).toEqual([]);
      })
  );

  test.effect(
    "a Notice staged for the future is neither listed nor suggested until it is due",
    () =>
      Effect.gen(function* () {
        const { agent, now, insert, suggested } = yield* openInbox;

        const id = yield* insert({
          notice: manualForward(),
          stagedMs: now - 1000,
          notBeforeMs: now + dayMs,
          expiresMs: now + 2 * dayMs,
        });

        expect(yield* suggested).toEqual([]);
        expect(yield* listedNotices(agent)).toEqual([]);

        yield* native(() =>
          agent.exec("UPDATE notices SET not_before_ms=? WHERE id=?", now - 1, id)
        );
        expect((yield* listedNotices(agent)).map((notice) => notice.id)).toEqual([id]);
        expect(yield* suggested).toEqual(reading);
      })
  );
});
