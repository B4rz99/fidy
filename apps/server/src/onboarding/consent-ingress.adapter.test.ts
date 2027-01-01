import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { expect } from "vitest";
import { browserLoginApprovalMessage } from "~/browser-login/declarations";
import { StartedBrowserLoginPairing } from "~/browser-login/model.pure";
import { loginOnlyBrowser } from "~/test-support/browser-bootstrap.test-fixture";
import { native } from "~/test-support/user-store.test-fixture";
import type { FidyObject } from "./in-process-fidy.test-fixture";
import { buttonOf, openSignup, textOf } from "./signup-journey.test-fixture";

const wrongSecret = "another-kapso-secret";

const sandboxEndpoint = "987654321012345";

const webhookLimitBytes = 1_048_576;

it.live("refuses a forged or oversized webhook before it costs or records anything", () =>
  Effect.gen(function* () {
    const { directory, send, sent } = yield* openSignup();

    expect(yield* send(textOf("hola"), { secret: wrongSecret })).toBe(401);
    expect(yield* send(textOf("a".repeat(webhookLimitBytes)))).toBe(413);

    expect(yield* sent).toEqual([]);
    expect(
      directory.rows(
        "SELECT (SELECT count(*) FROM whatsapp_consent_exchanges) AS exchanges,(SELECT count(*) FROM whatsapp_routes) AS routes,(SELECT count(*) FROM bootstrap_admissions) AS charges"
      )
    ).toEqual([{ exchanges: 0, routes: 0, charges: 0 }]);
  })
);

it.live("stores a known caller's signed text once, with the phone number only in the sandbox", () =>
  Effect.gen(function* () {
    const { compose, deliver, signedUp, user } = yield* openSignup();
    const { id, user: owner } = yield* signedUp;

    const inbound = (): ReturnType<FidyObject["rows"]> =>
      user(owner).rows(
        "SELECT message,reply_to,endpoint,sandbox_phone FROM hosted_whatsapp_inbound ORDER BY occurred_ms"
      );

    const text = yield* compose(textOf("almuerzo 25 mil"), { reply: id });
    expect(yield* deliver({ ...text, secret: wrongSecret })).toBe(401);
    expect(inbound()).toEqual([]);

    const stored = {
      message: text.message,
      reply_to: id,
      endpoint: "123456789012345",
      sandbox_phone: null,
    };

    expect(yield* deliver(text)).toBe(202);
    expect(yield* deliver(text)).toBe(202);
    expect(inbound()).toEqual([stored]);

    user(owner).rows("UPDATE hosted_turns SET state='interrupted'");
    const sandbox = yield* compose(textOf("café 5 mil"), { endpoint: sandboxEndpoint });
    expect(yield* deliver(sandbox)).toBe(202);
    expect(inbound()).toEqual([
      stored,
      {
        message: sandbox.message,
        reply_to: null,
        endpoint: sandboxEndpoint,
        sandbox_phone: "+573001234567",
      },
    ]);
  })
);

it.live("signs a browser in only through the caller of an established WhatsAppIdentity", () =>
  Effect.gen(function* () {
    const { directory, runtime, send, sent, signedUp } = yield* openSignup();
    yield* signedUp;
    const web = loginOnlyBrowser(runtime);
    const started = yield* web.post("/web/pairings", {});

    const pairing = yield* Schema.decodeUnknownEffect(
      Schema.Struct({ ...StartedBrowserLoginPairing.fields, confirmationNumber: Schema.Int })
    )(yield* native(() => started.clone().json()));

    const proof: unknown = yield* native(() => started.json());

    const redeemed = Effect.gen(function* () {
      const response = yield* web.post("/web/pairings/redeem", proof);
      directory.rows("UPDATE browser_pairings SET last_poll_ms=NULL");

      return {
        status: response.status,
        session: response.headers.get("set-cookie")?.split("=")[0],
      };
    });

    const approval = textOf(browserLoginApprovalMessage(pairing.publicCode));
    const before = yield* sent;

    expect(yield* send(approval, { caller: "CO.Stranger" })).toBe(409);
    expect(yield* sent).toEqual(before);
    expect(yield* redeemed).toEqual({ status: 202, session: undefined });

    expect(yield* send(approval)).toBe(200);
    const [prompt] = (yield* sent).slice(before.length);

    const matching = prompt?.buttons.find(
      ({ title }) => title === String(pairing.confirmationNumber)
    );

    if (matching === undefined) return yield* Effect.die("The matching number was not offered");
    expect(prompt?.recipient).toBe("CO.Alice");
    expect(yield* redeemed).toEqual({ status: 202, session: undefined });

    expect(yield* send(buttonOf(matching))).toBe(200);
    expect(yield* redeemed).toEqual({ status: 200, session: "__Host-fidy_session" });
  })
);
