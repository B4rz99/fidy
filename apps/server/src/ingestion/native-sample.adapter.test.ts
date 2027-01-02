import { it } from "@effect/vitest";
import { Clock, Effect, Option, Schema } from "effect";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { afterEach, expect, vi } from "vitest";
import { productionTopology } from "~/runtime/runtime-contract";
import { manualForward } from "~/test-support/forwarding-journey.test-fixture";
import { type InProcessUser, type Journey, startJourney } from "./in-process-user.test-fixture";
import { SampleReviewResult } from "./model.pure";

const minuteMs = 60_000;

const retentionMs = 90 * 86_400_000;

const issuer = "https://sample-review-tests.cloudflareaccess.com";

const audience = "fixture-sample-review";

const reviewer = "reviewer@example.com";

const operator = "reviewer-subject";

const deployment = {
  CLOUDFLARE_ACCESS_ISSUER: issuer,
  SAMPLE_REVIEW_AUDIENCE: audience,
  SAMPLE_REVIEWER_EMAIL: reviewer,
};

const artifact = {
  serviceMarket: "CO",
  sourceFormat: "notification-email",
  sourceProvider: "cloudflare-email",
  parserRevision: "cloudflare-mime-v1",
  anonymizationRevision: "structural-tags-v1",
  structure: { table: 1, tr: 1, td: 2, p: 0, span: 0, div: 2 },
};

const stored = JSON.stringify(artifact);

const promised = <Value>(run: () => Promise<Value>): Effect.Effect<Value> =>
  Effect.orDie(Effect.tryPromise(run));

const signingKey = Effect.runSync(
  promised(() => generateKeyPair("RS256", { extractable: true })).pipe(Effect.cached)
);

const assertionOf = Effect.fn(function* (claims: Readonly<Record<string, string | number>> = {}) {
  const { privateKey } = yield* signingKey;
  const issued = Math.floor((yield* Clock.currentTimeMillis) / 1000);

  return yield* promised(() =>
    new SignJWT({
      iss: issuer,
      aud: audience,
      type: "app",
      sub: operator,
      email: reviewer,
      iat: issued,
      exp: issued + 600,
      ...claims,
    })
      .setProtectedHeader({ alg: "RS256", kid: "fixture" })
      .sign(privateKey)
  );
});

const start = Effect.fn(function* (overrides: Readonly<Record<string, string>> = {}) {
  const journey = startJourney({ ...deployment, ...overrides });
  const { publicKey } = yield* signingKey;
  const jwk = yield* promised(() => exportJWK(publicKey));

  const outbound = (input: string | URL | Request, init?: RequestInit): Promise<Response> =>
    new Request(input, init).url === issuer + "/cdn-cgi/access/certs"
      ? Promise.resolve(Response.json({ keys: [{ ...jwk, kid: "fixture", alg: "RS256" }] }))
      : journey.outbound(input, init);

  vi.stubGlobal("fetch", outbound);

  return journey;
});

const post = Effect.fn(function* (
  { request }: Journey,
  { path, assertion }: Readonly<{ path: string; assertion: Option.Option<string> }>,
  command: unknown
) {
  const headers = new Headers({ "content-type": "application/json" });
  Option.map(assertion, (value) => headers.set("cf-access-jwt-assertion", value));

  return yield* promised(() =>
    request(
      new Request(`https://${productionTopology.ingress.hostname}/internal/${path}`, {
        method: "POST",
        headers,
        body: JSON.stringify(command),
      })
    )
  );
});

const review = Effect.fn(function* (journey: Journey, command: unknown) {
  const assertion = Option.some(yield* assertionOf());

  return yield* post(journey, { path: "sample-review", assertion }, command);
});

const statusOf = (journey: Journey, command: unknown): Effect.Effect<number> =>
  Effect.map(review(journey, command), ({ status }) => status);

const answerOf = Effect.fn(function* (journey: Journey, command: unknown) {
  const response = yield* review(journey, command);
  expect(response.status).toBe(200);
  const body = yield* promised(() => response.json());

  return yield* Schema.decodeUnknownEffect(SampleReviewResult, { onExcessProperty: "error" })(body);
});

const sampleIdOf = Effect.fn(function* (journey: Journey, command: unknown) {
  const answer = yield* answerOf(journey, command);

  if (!("sampleId" in answer)) return yield* Effect.die(new Error("Expected a sample"));
  expect(answer.status).toBe("published");

  return answer.sampleId;
});

const Disclosed = Schema.Struct({
  data: Schema.Struct({ address: Schema.Struct({ address: Schema.String }) }),
});

const contribute = Effect.fn(function* (
  journey: Journey,
  options: Parameters<Journey["join"]>[0] = {}
) {
  const user = yield* journey.join(options);
  const call = options.carrier === "browser" ? user.browser : user.app;
  const response = yield* call("/ingestion/email-forwarding");
  const body = yield* promised(() => response.json());
  const { address } = (yield* Schema.decodeUnknownEffect(Disclosed)(body)).data.address;
  const html = "<table><tr><td>Ana Pérez</td><td>$8.000</td></tr></table>";
  const quotedSender = "DAVIbankInforma@davibank.com";
  yield* user.sendEmail(address, manualForward({ to: address, quotedSender, html }));
  yield* journey.settle;

  return { ...user, preview: { action: "preview", userId: user.user } };
});

const previewed = Effect.fn(function* (
  journey: Journey,
  options: Parameters<typeof contribute>[1] = {}
) {
  const user = yield* contribute(journey, options);
  const preview = yield* answerOf(journey, user.preview);

  if (!("digest" in preview)) return yield* Effect.die(new Error("Expected a candidate"));
  const { candidateId, revision, digest } = preview;
  const approve = { action: "approve", userId: user.user, candidateId, revision, digest };

  return { user, preview, approve, reject: { ...approve, action: "reject" } };
});

const decisionsOf = (user: InProcessUser): ReturnType<InProcessUser["rows"]> =>
  user.rows("SELECT phase,artifact,operator,issuer,sample_id FROM ingest_sample_decisions");

const candidatesOf = (user: InProcessUser): ReturnType<InProcessUser["rows"]> =>
  user.rows("SELECT id FROM ingest_sample_candidates");

const reservationsOf = (user: InProcessUser): ReturnType<InProcessUser["rows"]> =>
  user.rows("SELECT nonce FROM ingest_sample_reservations");

const at = (now: number): void => {
  vi.useFakeTimers({ toFake: ["Date"], now });
};

afterEach(() => {
  vi.useRealTimers();
});

const supportAudience = "fixture-support";

const both = "reviewer@example.com,second@example.com";

it.live("opens the review only to the one assigned reviewer", () =>
  Effect.gen(function* () {
    const journey = yield* start();
    const user = yield* contribute(journey);
    const reviewAssertion = Option.some(yield* assertionOf());
    const supportAssertion = Option.some(yield* assertionOf({ aud: supportAudience }));

    const refused = yield* Effect.forEach(
      [
        Option.none<string>(),
        supportAssertion,
        Option.some(yield* assertionOf({ email: both })),
        Option.some(yield* assertionOf({ email: "second@example.com" })),
        Option.some(yield* assertionOf({ iss: "https://another-org.cloudflareaccess.com" })),
      ],
      (assertion) => post(journey, { path: "sample-review", assertion }, user.preview)
    );

    expect(refused.map(({ status }) => status)).toEqual([401, 401, 401, 401, 401]);
    expect(user.rows("SELECT 1 FROM ingest_sample_previews")).toEqual([]);
    expect(yield* statusOf(journey, user.preview)).toBe(200);

    const recovery = yield* Effect.forEach([reviewAssertion, supportAssertion], (assertion) =>
      post(journey, { path: "support-recovery", assertion }, {})
    );

    expect(recovery.map(({ status }) => status)).toEqual([401, 400]);
  })
);

it.live.each<readonly [string, string]>([
  ["nobody", ""],
  ["several people", both],
])("refuses every reviewer while %s is assigned", ([, assigned]) =>
  Effect.gen(function* () {
    const journey = yield* start({ SAMPLE_REVIEWER_EMAIL: assigned });
    const user = yield* contribute(journey);

    const refused = yield* Effect.forEach([reviewer, assigned], (email) =>
      Effect.flatMap(assertionOf({ email }), (assertion) =>
        post(journey, { path: "sample-review", assertion: Option.some(assertion) }, user.preview)
      )
    );

    expect(refused.map(({ status }) => status)).toEqual([401, 401]);
  })
);

it.live("previews only structure and publishes exactly the previewed version", () =>
  Effect.gen(function* () {
    const journey = yield* start();
    const { samples } = journey.buckets;
    const { user, preview, approve } = yield* previewed(journey);
    const [candidate] = candidatesOf(user);
    const digest = new Bun.CryptoHasher("sha256").update(stored).digest("hex");
    expect(preview).toEqual({
      status: "preview",
      candidateId: candidate?.["id"],
      revision: 1,
      digest,
      artifact,
    });

    expect(yield* statusOf(journey, { ...approve, revision: 2 })).toBe(409);
    user.rows("UPDATE ingest_sample_candidates SET structure=json_set(structure,'$.p',7)");
    expect(yield* statusOf(journey, approve)).toBe(409);
    user.rows("UPDATE ingest_sample_candidates SET structure=json_set(structure,'$.p',0)");
    user.rows("UPDATE ingest_sample_candidates SET revision=2");
    expect(yield* statusOf(journey, approve)).toBe(409);
    expect([decisionsOf(user), samples.objects.size]).toEqual([[], 0]);

    user.rows("UPDATE ingest_sample_candidates SET revision=1");
    const sampleId = yield* sampleIdOf(journey, approve);
    const receipts = user.rows("SELECT id FROM forwarded_email_receipts");
    expect([...receipts, candidate].map((row) => row?.["id"])).not.toContain(sampleId);
    const published = samples.objects.get("samples/" + sampleId);
    expect(samples.objects.size).toBe(1);
    expect(samples.text("samples/" + sampleId)).toEqual(Option.some(stored));
    expect(published?.customMetadata).toEqual({ purpose: "anonymous-ingest-sample" });
    expect(candidatesOf(user)).toEqual([]);
    expect(yield* sampleIdOf(journey, approve)).toBe(sampleId);
    expect(samples.objects.get("samples/" + sampleId)).toBe(published);

    expect(yield* answerOf(journey, { action: "withdraw", sampleId })).toEqual({
      status: "withdrawn",
    });
    expect(samples.objects.size).toBe(0);
    expect(yield* statusOf(journey, approve)).toBe(409);
    expect(samples.objects.size).toBe(0);
  })
);

it.live("resumes a publication whose acknowledgements were lost without writing it again", () =>
  Effect.gen(function* () {
    const journey = yield* start();
    const { samples } = journey.buckets;
    const { user, approve } = yield* previewed(journey);
    samples.onPut((write) =>
      write().then(() => Promise.reject(new Error("The acknowledgement was lost")))
    );
    expect(yield* statusOf(journey, approve)).toBe(503);
    expect(Array.from(samples.objects.values(), ({ customMetadata }) => customMetadata)).toEqual([
      { purpose: "sample-placeholder", nonce: reservationsOf(user)[0]?.["nonce"] },
    ]);

    expect(yield* statusOf(journey, approve)).toBe(503);
    const [decision] = decisionsOf(user);
    expect(decision).toMatchObject({ phase: "approved", artifact: stored, operator, issuer });
    const written = Array.from(samples.objects.values());
    expect(written.map(({ key }) => key)).toEqual([
      "samples/" + (yield* Schema.decodeUnknownEffect(Schema.String)(decision?.["sample_id"])),
    ]);

    expect(yield* sampleIdOf(journey, approve)).toBe(decision?.["sample_id"]);
    expect(Array.from(samples.objects.values())).toEqual(written);
    expect(samples.text(written[0]?.key ?? "")).toEqual(Option.some(stored));
    expect(decisionsOf(user)).toMatchObject([{ phase: "published", artifact: null }]);
  })
);

it.live("neither previews nor repeats an identifying field", () =>
  Effect.gen(function* () {
    const journey = yield* start();
    const user = yield* contribute(journey);
    user.rows(
      "UPDATE ingest_sample_candidates SET structure=json_set(structure,'$.titular','Ana')"
    );
    const response = yield* review(journey, user.preview);
    expect(response.status).toBe(503);
    expect(yield* promised(() => response.text())).not.toMatch(/titular|Ana/u);
    expect(user.rows("SELECT 1 FROM ingest_sample_previews")).toEqual([]);
  })
);

it.live("decides a candidate only while its original lives", () =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    at(now);
    const journey = yield* start();
    const timely = yield* previewed(journey);
    const late = yield* previewed(journey);
    at(now + retentionMs - 1);
    expect(yield* statusOf(journey, timely.approve)).toBe(200);
    at(now + retentionMs);
    expect(yield* statusOf(journey, late.approve)).toBe(409);
    expect(yield* statusOf(journey, late.reject)).toBe(409);
    expect(decisionsOf(late.user)).toEqual([]);
    expect(journey.buckets.samples.objects.size).toBe(1);
  })
);

it.live("rejects a candidate for good", () =>
  Effect.gen(function* () {
    const journey = yield* start();
    const { user, approve, reject } = yield* previewed(journey);
    expect(yield* answerOf(journey, reject)).toEqual({ status: "rejected" });
    expect(candidatesOf(user)).toEqual([]);
    expect(decisionsOf(user)).toEqual([
      { phase: "rejected", artifact: null, operator, issuer, sample_id: null },
    ]);
    expect(yield* statusOf(journey, approve)).toBe(409);
    expect(yield* answerOf(journey, reject)).toEqual({ status: "rejected" });
    expect(journey.buckets.samples.objects.size).toBe(0);
  })
);

it.live("withdraws an approval overtaken by erasure and cancels its reservation", () =>
  Effect.gen(function* () {
    const journey = yield* start();
    const { samples } = journey.buckets;
    const { user, approve } = yield* previewed(journey, { carrier: "browser" });
    const landing: Array<Parameters<Parameters<typeof samples.onPut>[0]>[0]> = [];
    samples.onPut((write) => {
      landing.push(write);

      return Promise.reject(new Error("The write has no known outcome"));
    });
    expect(yield* statusOf(journey, approve)).toBe(503);
    expect(decisionsOf(user)).toMatchObject([{ phase: "approved" }]);
    expect(reservationsOf(user)).toHaveLength(1);

    const erasure = yield* user.browser("/web/privacy/erasure", { body: { confirm: true } });
    expect(erasure.status).toBe(202);
    expect(yield* statusOf(journey, approve)).toBe(403);
    yield* promised(() => journey.user(user.user).runAlarm());
    expect(decisionsOf(user)).toMatchObject([{ phase: "withdrawn", artifact: null }]);
    expect(reservationsOf(user)).toEqual([]);

    const late = yield* promised(() => Promise.allSettled(landing.map((land) => land())));
    expect(late.map(({ status }) => status)).toEqual(["rejected"]);
    expect(samples.objects.size).toBe(0);
  })
);

it.live("publishes an approval again a minute after its reservation stalled", () =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    at(now);
    const journey = yield* start();
    const { samples } = journey.buckets;
    const { user, approve } = yield* previewed(journey);
    const stalled: Array<Parameters<Parameters<typeof samples.onPut>[0]>[0]> = [];
    samples.onPut((write) => {
      stalled.push(write);

      return Promise.reject(new Error("The write has no known outcome"));
    });
    expect(yield* statusOf(journey, approve)).toBe(503);
    samples.onPut((write) => write());

    at(now + minuteMs - 1);
    expect(yield* answerOf(journey, approve)).toMatchObject({ status: "approved" });
    expect(samples.objects.size).toBe(0);
    at(now + minuteMs);
    const sampleId = yield* sampleIdOf(journey, approve);
    expect(reservationsOf(user)).toEqual([]);

    const late = yield* promised(() => Promise.allSettled(stalled.map((land) => land())));
    expect(late.map(({ status }) => status)).toEqual(["rejected"]);
    expect(samples.text("samples/" + sampleId)).toEqual(Option.some(stored));
  })
);

it.live("keeps a payload written before erasure from landing after it", () =>
  Effect.gen(function* () {
    const journey = yield* start();
    const { samples } = journey.buckets;
    const { user, approve } = yield* previewed(journey, { carrier: "browser" });
    const landing: Array<Parameters<Parameters<typeof samples.onPut>[0]>[0]> = [];
    samples.onPut((write) => {
      if (samples.objects.size === 0) return write();
      landing.push(write);

      return Promise.reject(new Error("The write has no known outcome"));
    });
    expect(yield* statusOf(journey, approve)).toBe(503);
    expect(landing).toHaveLength(1);
    yield* user.browser("/web/privacy/erasure", { body: { confirm: true } });
    yield* promised(() => journey.user(user.user).runAlarm());
    expect(decisionsOf(user)).toMatchObject([{ phase: "withdrawn" }]);
    const landed = yield* promised(() => Promise.all(landing.map((land) => land())));
    expect(landed).toEqual([Option.none()]);
    expect(samples.objects.size).toBe(0);
  })
);
