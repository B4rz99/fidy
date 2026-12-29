import { Effect, Option, Schema } from "effect";
import type { Miniflare } from "miniflare";
import { StartedBrowserLoginPairing } from "~/browser-login/model.pure";
import { browserOrigins, productionTopology } from "~/runtime/runtime-contract";
import { native } from "~/test-support/user-store.test-fixture";
import { type FixtureUser, approvePairingAs } from "./app-login.test-fixture";

const api = `https://${productionTopology.ingress.hostname}`;

export type Answer = Readonly<{ status: number; setCookie: Option.Option<string>; body: string }>;

export type Call = Partial<
  Readonly<{ method: string; headers: Readonly<Record<string, string>>; body: unknown }>
>;

export const sendAs = Effect.fn(function* (runtime: Miniflare, path: string, call: Call = {}) {
  const response = yield* native(() =>
    runtime.dispatchFetch(api + path, {
      method: call.method ?? "GET",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "192.0.2.35",
        ...call.headers,
      },
      body: call.body === undefined ? undefined : JSON.stringify(call.body),
    })
  );

  const answer: Answer = {
    status: response.status,
    setCookie: Option.fromNullishOr(response.headers.get("set-cookie")),
    body: yield* native(() => response.text()),
  };

  return answer;
});

const Binding = Schema.fromJsonString(Schema.Struct({ binding: Schema.String }));

export const browserSessionAs = Effect.fn(function* (runtime: Miniflare, user: FixtureUser) {
  const origin = browserOrigins.production;
  const started = yield* sendAs(runtime, "/web/pairings", { method: "POST", headers: { origin } });

  const pairing = yield* Schema.decodeEffect(Schema.fromJsonString(StartedBrowserLoginPairing))(
    started.body
  );

  const approved = yield* approvePairingAs(runtime, user.caller, pairing.publicCode);
  yield* native(() => approved.arrayBuffer());

  const redeemed = yield* sendAs(runtime, "/web/pairings/redeem", {
    method: "POST",
    headers: { origin },
    body: yield* Schema.encodeEffect(StartedBrowserLoginPairing)(pairing),
  });

  const cookie = Option.getOrElse(redeemed.setCookie, () => "").split(";")[0] ?? "";
  const bound = yield* sendAs(runtime, "/web/session/binding", { headers: { origin, cookie } });
  const { binding } = yield* Schema.decodeEffect(Binding)(bound.body);

  return { cookie, binding, headers: { origin, cookie, "Fidy-Session-Binding": binding } };
});
