import { NodeFileSystem } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Array as Arr, Context, Effect, Layer, Option } from "effect";
import type { Miniflare } from "miniflare";
import { expect } from "vitest";
import { newId } from "~/secret-material/secret-material";
import {
  native,
  nativeLoginPlatform,
  workflowReaches,
} from "~/test-support/user-store.test-fixture";
import { loginUser } from "./native-login.test-fixture";

class LoginRuntime extends Context.Service<LoginRuntime, Miniflare>()(
  "@fidy/server/email-authentication/native-redemption.adapter.test/LoginRuntime"
) {}

const sharedRuntime = Layer.effect(
  LoginRuntime,
  nativeLoginPlatform.pipe(Effect.flatMap((create) => create()))
).pipe(Layer.provide(NodeFileSystem.layer));

const freshUser = Effect.gen(function* () {
  const runtime = yield* LoginRuntime;
  const id = newId();

  return yield* loginUser(
    runtime,
    { user: id, session: newId(), bearer: (id + id).replaceAll("-", "").slice(0, 43) },
    `${id}@example.test`
  );
});

const heldUser = Effect.gen(function* () {
  const user = yield* freshUser;
  yield* user.exec(
    "CREATE TRIGGER hold_offer AFTER INSERT ON login_email_proofs BEGIN UPDATE login_email_proofs SET offer_at_ms=expires_at_ms; END"
  );

  return user;
});

const both = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<Array<A>, E, R> =>
  Effect.all([effect, effect], { concurrency: "unbounded" });

const statuses = (replies: ReadonlyArray<{ status: number }>): ReadonlyArray<number> =>
  replies.map(({ status }) => status).toSorted((left, right) => left - right);

it.layer(sharedRuntime, { excludeTestServices: true })((test) => {
  test.effect("admits five of eight parallel starts and never refunds them", () =>
    Effect.gen(function* () {
      const user = yield* heldUser;
      const pairings = yield* Effect.replicateEffect(user.pair, 8);

      const replies = yield* Effect.forEach(pairings, (pairing) => user.start(pairing), {
        concurrency: "unbounded",
      });

      expect(statuses(replies)).toEqual(Array.from({ length: 8 }, () => 202));
      const [used, shared] = yield* user.windows;
      expect([used, yield* user.proofs]).toEqual([5, 5]);
      yield* user.exec("DELETE FROM browser_handoffs");
      expect((yield* user.start(yield* user.pair)).status).toBe(202);
      expect(yield* user.windows).toEqual([5, shared]);
      expect(yield* user.proofs).toBe(0);
    })
  );

  test.effect("gives the last shared admission to one of two parallel starts", () =>
    Effect.gen(function* () {
      const user = yield* heldUser;
      const reset = user.now + 1_000_000;
      yield* user.directory("INSERT OR REPLACE INTO login_email_window VALUES(1,?,999)", reset);
      const pairings = yield* Effect.all([user.pair, user.pair]);

      const replies = yield* Effect.forEach(pairings, (pairing) => user.start(pairing), {
        concurrency: "unbounded",
      });

      expect(statuses(replies)).toEqual([202, 202]);
      expect(
        yield* user.directory("SELECT used,reset_at_ms AS reset FROM login_email_window")
      ).toEqual([{ used: 1000, reset }]);
      expect([yield* user.windows, yield* user.proofs]).toEqual([[1, 1000], 1]);
      yield* user.directory("DELETE FROM login_email_window");
    })
  );

  test.effect("sends, completes and redeems one login once under concurrent requests", () =>
    Effect.gen(function* () {
      const user = yield* heldUser;
      const { pairing, work } = yield* user.begin;
      yield* both(user.deliver(work));
      yield* user.deliver(work);
      const [code = "", ...others] = yield* user.codes();
      expect(others).toEqual([]);
      expect(statuses(yield* both(user.complete(pairing, code)))).toEqual([200, 400]);

      const older = `__Host-fidy_session=${user.subject.bearer}`;
      const redemptions = yield* both(user.redeem(pairing, older));
      expect(statuses(redemptions)).toEqual([200, 400]);
      const cookies = Arr.getSomes(redemptions.map(({ cookie }) => cookie));
      expect(cookies).toEqual([
        expect.stringMatching(/^__Host-fidy_session=[\w-]{43}; Path=\/; /u),
      ]);
      const [bearer = "", ...attributes] = (cookies[0] ?? "").split("; ");
      expect(attributes).toEqual(expect.arrayContaining(["Secure", "HttpOnly", "SameSite=Lax"]));
      expect(bearer).not.toBe(older);

      const sessions = yield* user.exec(
        "SELECT id FROM web_sessions WHERE id<>?",
        user.subject.session
      );

      expect(sessions).toHaveLength(1);
      expect((yield* user.binding(bearer)).body).toEqual({
        binding: sessions[0]?.["id"],
      });
      expect(yield* user.redeem(pairing)).toMatchObject({ status: 400, cookie: Option.none() });
    })
  );

  test.effect("sends one mail through the Queue and a restarted Workflow", () =>
    Effect.gen(function* () {
      const runtime = yield* LoginRuntime;
      const user = yield* freshUser;
      const { work } = yield* user.begin;
      yield* user.codes(user.address, 1);

      const { BROWSER_PAIRING_EMAIL_WORKFLOW: workflow } = yield* native(() =>
        runtime.getBindings<{ BROWSER_PAIRING_EMAIL_WORKFLOW: Workflow }>("core")
      );

      const instance = yield* native(() => workflow.get(work.id));

      const completed = Effect.andThen(
        workflowReaches(runtime)({
          binding: "BROWSER_PAIRING_EMAIL_WORKFLOW",
          id: work.id,
          status: "complete",
        }),
        native(() => instance.status())
      );

      const first = yield* completed;
      expect([first.status, first.output ?? null]).toEqual(["complete", null]);
      yield* native(() => instance.restart());
      expect((yield* completed).status).toBe("complete");
      expect(yield* user.codes()).toHaveLength(1);
    })
  );
});
