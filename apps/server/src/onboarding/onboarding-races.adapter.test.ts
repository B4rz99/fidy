import { NodeFileSystem } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect, Option, Order, Schema } from "effect";
import type { Miniflare } from "miniflare";
import { expect } from "vitest";
import { whatsappConnectDisclosure } from "~/consent/operations";
import { providerLinkPaths } from "~/provider-authentication/declarations";
import { browserOrigins, productionTopology } from "~/runtime/runtime-contract";
import { linkingBrowser } from "~/test-support/browser-bootstrap.test-fixture";
import { alice, seed } from "~/test-support/financial-user-store.test-fixture";
import { inboundWith } from "~/test-support/signed-whatsapp.test-fixture";
import {
  directoryOf,
  native,
  nativeBrowserPlatform,
  settledRows,
  userStoreOf,
} from "~/test-support/user-store.test-fixture";
import { sentWhatsAppMessages, tapButton } from "~/web-session/app-login.test-fixture";
import { whatsappConnectionPaths } from "./declarations";

const caller = "CO.Racer";

const endpoint = "987654321012345";

const invitation = "wamid.signup";

const acceptance = { id: "fidy-consent-accept", title: "Acepto" };

const codeRefused =
  "Ese código no sirve: ya se usó o venció. Crea uno nuevo en la web de Fidy con «Conectar WhatsApp».";

const atOnce = { concurrency: "unbounded" } as const;

const says = Effect.fn(function* (runtime: Miniflare, body: string, from: string = caller) {
  const response = yield* inboundWith(runtime, {
    caller: from,
    endpoint,
    content: { type: "text", text: { body } },
  });

  yield* native(() => response.arrayBuffer());

  return response.status;
});

const accepts = Effect.fn(function* (runtime: Miniflare) {
  const response = yield* tapButton(runtime, acceptance, { caller, endpoint, reply: invitation });
  yield* native(() => response.arrayBuffer());

  return response.status;
});

const invite = Effect.fn(function* (runtime: Miniflare, body: string) {
  expect(yield* says(runtime, body)).toBe(200);

  const directory = yield* native(() =>
    runtime.unsafeGetDurableObjectStorage("core", "Directory", { name: "directory-v1" })
  );

  yield* native(() =>
    directory.exec("UPDATE whatsapp_consent_sends SET sent_at_ms=sent_at_ms-60000")
  );
});

const postAsAlice = Effect.fn(function* (runtime: Miniflare, path: string, body: Schema.Json) {
  const response = yield* native(() =>
    runtime.dispatchFetch(`https://${productionTopology.ingress.hostname}${path}`, {
      method: "POST",
      headers: {
        origin: browserOrigins.production,
        "content-type": "application/json",
        "Fidy-Session-Binding": alice.session,
        cookie: `__Host-fidy_session=${alice.bearer}`,
        connection: "close",
      },
      body: JSON.stringify(body),
    })
  );

  return { status: response.status, body: yield* native(() => response.text()) };
});

const Issued = Schema.fromJsonString(Schema.Struct({ code: Schema.String }));

const webUser = Effect.gen(function* () {
  const runtime = yield* (yield* nativeBrowserPlatform)();
  const { user } = yield* seed(runtime, alice, false);
  const issued = yield* postAsAlice(runtime, whatsappConnectionPaths.issue, {});
  const { code } = yield* Schema.decodeEffect(Issued)(issued.body);

  return { runtime, user, command: "Conectar WhatsApp " + code };
});

const Signup = Schema.Tuple([
  Schema.Struct({
    routes: Schema.Int,
    complete: Schema.Int,
    user: Schema.OptionFromNullOr(Schema.String),
  }),
]);

const signedUp = Effect.fn(function* (runtime: Miniflare) {
  const [{ user, ...directory }] = yield* Schema.decodeUnknownEffect(Signup)(
    yield* settledRows(
      yield* directoryOf(runtime),
      "SELECT (SELECT count(*) FROM whatsapp_routes) AS routes,(SELECT count(*) FROM whatsapp_routes r JOIN whatsapp_consent_exchanges e ON e.id=r.attempt_id AND e.user_id=r.user_id AND e.decision='accepted' WHERE r.established=1) AS complete,(SELECT max(user_id) FROM whatsapp_routes) AS user"
    )
  );

  if (Option.isNone(user)) return { ...directory, stored: [] };

  const stored = yield* settledRows(
    yield* userStoreOf(runtime)(user.value),
    "SELECT (SELECT count(*) FROM users WHERE whatsapp_bsuid=?) AS users,(SELECT count(*) FROM consent_history) AS consents",
    caller
  );

  return { ...directory, stored };
});

const Route = Schema.Tuple([Schema.Struct({ user_id: Schema.String })]);

const welcomes = Effect.fn(function* (runtime: Miniflare) {
  const [route] = yield* Schema.decodeUnknownEffect(Route)(
    yield* settledRows(yield* directoryOf(runtime), "SELECT user_id FROM whatsapp_routes")
  );

  yield* settledRows(
    yield* userStoreOf(runtime)(route.user_id),
    "SELECT 1 FROM whatsapp_notices WHERE kind='Welcome' AND outcome='accepted'"
  );

  return (yield* sentWhatsAppMessages(runtime)).filter(({ body }) =>
    body?.includes("Prueba: *almuerzo 25 mil*")
  );
});

const oneSignup = { routes: 1, complete: 1, stored: [{ users: 1, consents: 1 }] };

it.layer(NodeFileSystem.layer, { excludeTestServices: true })((test) => {
  test.effect("creates and welcomes one User when «Acepto» is tapped twice at once", () =>
    Effect.gen(function* () {
      const runtime = yield* (yield* nativeBrowserPlatform)();
      yield* invite(runtime, "hola");

      expect(yield* Effect.all([accepts(runtime), accepts(runtime)], atOnce)).toEqual([200, 200]);

      expect(yield* signedUp(runtime)).toEqual(oneSignup);
      expect(yield* welcomes(runtime)).toHaveLength(1);
    })
  );

  test.effect("signs up completely or not at all when «Acepto» meets a typed refusal", () =>
    Effect.gen(function* () {
      const runtime = yield* (yield* nativeBrowserPlatform)();
      yield* invite(runtime, "hola");

      yield* Effect.all([accepts(runtime), says(runtime, "no")], atOnce);

      expect([oneSignup, { routes: 0, complete: 0, stored: [] }]).toContainEqual(
        yield* signedUp(runtime)
      );
    })
  );

  test.effect("attaches WhatsApp completely or not at all when both answers arrive at once", () =>
    Effect.gen(function* () {
      const { runtime, user, command } = yield* webUser;
      yield* invite(runtime, command);
      expect(yield* accepts(runtime)).toBe(200);

      const answers = yield* Effect.all(
        [
          postAsAlice(runtime, whatsappConnectionPaths.decision, { decision: "confirm" }),
          postAsAlice(runtime, whatsappConnectionPaths.decision, { decision: "reject" }),
        ],
        atOnce
      );

      const [stored] = yield* settledRows(
        user,
        "SELECT (SELECT count(*) FROM users WHERE whatsapp_bsuid=?) AS identities,(SELECT count(*) FROM consent_history WHERE record_type='whatsapp_grant') AS consents",
        caller
      );

      const [directory] = yield* settledRows(
        yield* directoryOf(runtime),
        "SELECT count(*) AS routes,coalesce(sum(established),0) AS established FROM whatsapp_routes"
      );

      expect([
        {
          statuses: [200, 409],
          stored: { identities: 1, consents: 1 },
          directory: { routes: 1, established: 1 },
        },
        {
          statuses: [409, 200],
          stored: { identities: 0, consents: 0 },
          directory: { routes: 0, established: 0 },
        },
      ]).toContainEqual({ statuses: answers.map(({ status }) => status), stored, directory });
    })
  );

  test.effect("gives a code that two callers send at once to one of them", () =>
    Effect.gen(function* () {
      const { runtime, command } = yield* webUser;

      expect(
        yield* Effect.all([says(runtime, command), says(runtime, command, "CO.Rival")], atOnce)
      ).toEqual([200, 200]);

      expect(
        (yield* sentWhatsAppMessages(runtime)).map(({ body }) => body ?? "").toSorted(Order.String)
      ).toEqual([whatsappConnectDisclosure().text, codeRefused].toSorted(Order.String));
      expect(
        yield* settledRows(
          yield* directoryOf(runtime),
          "SELECT count(*) AS exchanges FROM whatsapp_consent_exchanges"
        )
      ).toEqual([{ exchanges: 1 }]);
    })
  );

  test.effect("links one provider account when two are linked at once", () =>
    Effect.gen(function* () {
      const runtime = yield* (yield* nativeBrowserPlatform)();
      const { exec, user } = yield* seed(runtime, alice, false);
      yield* exec(
        "UPDATE users SET whatsapp_portfolio_id='portfolio',whatsapp_bsuid=?,whatsapp_verified_at_ms=created_at_ms",
        caller
      );
      const { verified } = linkingBrowser(runtime);
      const first = yield* verified("first");
      const second = yield* verified("second");

      const answers = yield* Effect.all(
        [
          postAsAlice(runtime, providerLinkPaths.google, first.proof),
          postAsAlice(runtime, providerLinkPaths.google, second.proof),
        ],
        atOnce
      );

      expect(answers.map(({ status }) => status).toSorted(Order.Number)).toEqual([200, 409]);
      expect(
        yield* settledRows(
          user,
          "SELECT (SELECT count(*) FROM provider_credentials) AS credentials,(SELECT count(*) FROM backup_recovery_credentials) AS codes"
        )
      ).toEqual([{ credentials: 1, codes: 1 }]);
      expect(
        yield* settledRows(
          yield* directoryOf(runtime),
          "SELECT (SELECT count(*) FROM provider_routes) AS providers,(SELECT count(*) FROM recovery_routes) AS recoveries"
        )
      ).toEqual([{ providers: 1, recoveries: 1 }]);
    })
  );
});
