import { Schema } from "effect";
import { base64url, importJWK } from "jose";
import { expect, it } from "vitest";
import { makeWorkerTelemetry } from "~/runtime/telemetry/telemetry";
import { makePublicWorker } from "~/workers/public-worker";

const jwks = "/connections/bancolombia/sandbox/jwks";

const callbackPath = "/connections/bancolombia/sandbox/callback";

const PublishedKeys = Schema.Struct({
  keys: Schema.Tuple([Schema.Record(Schema.String, Schema.String)]),
}).pipe(Schema.fromJsonString);

const keyId: unknown = expect.stringMatching(/^bancolombia-sandbox-./u);

const modulus: unknown = expect.any(String);

const secret = "bank-secret";

type Visit = Readonly<{ response: Response; text: string; seen: string; core: Array<string> }>;

const visit = (path: string, init: RequestInit = {}): Promise<Visit> => {
  const records: Array<unknown> = [];
  const core: Array<string> = [];

  const telemetry = makeWorkerTelemetry({
    exportWork: (record) => records.push(record),
    exportEvent: (event) => records.push(event),
  });

  const environment = {
    BROWSER_ORIGIN: "https://app.fidyapp.com",
    LOCAL_CANONICAL_READ_BEARER: "",
    PAT_ADMISSION_KEY: "test-only-admission-key-with-32-bytes",
    RELEASE_GIT_SHA: "c".repeat(40),
    CORE: {
      fetch: (input: RequestInfo | URL): Promise<Response> => {
        core.push(new Request(input).url);

        return Promise.resolve(
          new Response(secret, { headers: { location: `https://foreign.example/${secret}` } })
        );
      },
    },
  };

  return makePublicWorker(telemetry)
    .fetch(new Request(`https://api.fidyapp.com${path}`, init), environment)
    .then((response) =>
      response.text().then((text) => {
        expect(records).not.toEqual([]);
        const seen = JSON.stringify([text, Array.from(response.headers), records]);

        return { response, text, seen, core };
      })
    );
};

it("publishes one importable public signing key without calling Core", () =>
  visit(jwks).then(({ response, text, core }) => {
    const [published] = Schema.decodeSync(PublishedKeys)(text).keys;

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(published).toEqual({
      kty: "RSA",
      use: "sig",
      alg: "RS256",
      kid: keyId,
      n: modulus,
      e: "AQAB",
    });
    expect(base64url.decode(String(published["n"])).length).toBeGreaterThanOrEqual(256);
    expect(core).toEqual([]);

    return expect(importJWK(published, "RS256")).resolves.toMatchObject({ type: "public" });
  }));

const posted = { method: "POST", body: new URLSearchParams({ code: secret, state: secret }) };

it.each([
  { name: "a posted callback", path: callbackPath, init: posted, status: 405, allow: "GET" },
  { name: "a posted jwks request", path: jwks, init: posted, status: 405, allow: "GET" },
  {
    name: "a foreign origin",
    path: jwks,
    init: { headers: { origin: "https://foreign.example" } },
    status: 403,
    allow: null,
  },
  {
    name: "a lookalike path",
    path: jwks.replace("sandbox", "production"),
    init: {},
    status: 404,
    allow: null,
  },
])("refuses $name before Core", ({ path, init, status, allow }) =>
  visit(path, init).then(({ response, seen, core }) => {
    expect(response.status).toBe(status);
    expect(response.headers.get("allow")).toBe(allow);
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
    expect(seen).not.toContain(secret);
    expect(core).toEqual([]);
  })
);

it("drops a callback query above 8192 characters without calling Core", () =>
  visit(`${callbackPath}?code=${"c".repeat(8187)}`).then(({ response, core }) => {
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(callbackPath);
    expect(core).toEqual([]);
  }));

it.each([
  { name: "with the longest query", query: `?code=${secret}&state=${secret}`.padEnd(8192, "s") },
  { name: "without a query", query: "" },
])("forwards a callback $name and answers with the fixed redirect", ({ query }) =>
  visit(callbackPath + query).then(({ response, text, seen, core }) => {
    expect(core).toEqual([`https://core.internal${callbackPath}${query}`]);
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("https://app.fidyapp.com/connections/result");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(text).toBe("");
    expect(seen).not.toContain(secret);
  })
);
