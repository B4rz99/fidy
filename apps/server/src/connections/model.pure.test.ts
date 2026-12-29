import { expect, it } from "@effect/vitest";
import { Result, Schema } from "effect";
import {
  BrowserContinuation,
  ConnectInstitutionResult,
  InstitutionId,
  InstitutionSummary,
} from "./model.pure";

const connection = {
  id: "10000000-0000-4000-8000-000000000001",
  institutionId: "bancolombia",
  state: "Active",
};

const attempt = "0123abcd-ef45-4678-89ab-cdef01234567";

const continuationUrl = "https://app.fidyapp.com/connections/continue?attempt=" + attempt;

const expiresAt = "2026-01-01T00:10:00.000Z";

const accepts = (schema: Schema.Codec<unknown, unknown>, value: unknown): boolean =>
  Schema.is(schema)(value);

it("accepts an InstitutionId only as a lowercase ASCII slug of 1 to 64 characters", () => {
  const candidates = {
    a: true,
    z: true,
    "banco-9-z": true,
    ["a".repeat(64)]: true,
    "": false,
    ["a".repeat(65)]: false,
    "9banco": false,
    "-banco": false,
    Banco: false,
    bancO: false,
    banco_uno: false,
    "banco.uno": false,
    bancó: false,
    "banco\n": false,
  };

  expect(
    Object.fromEntries(Object.keys(candidates).map((id) => [id, accepts(InstitutionId, id)]))
  ).toStrictEqual(candidates);
});

it("accepts only the exact continuation URL with one attempt reference", () => {
  const decodes = (url: string): boolean =>
    Result.isSuccess(Schema.decodeResult(BrowserContinuation)({ url, expiresAt }));

  expect(decodes(continuationUrl)).toBe(true);

  const refused = [
    continuationUrl.replace("https:", "http:"),
    continuationUrl.replace("app.fidyapp.com", "api.fidyapp.com"),
    continuationUrl.replace("app.fidyapp", "appxfidyapp"),
    continuationUrl.replace("fidyapp.com", "fidyappxcom"),
    continuationUrl.replace("/continue", "/begin"),
    continuationUrl.replace("attempt=", "reference="),
    continuationUrl + "&next=1",
    " " + continuationUrl,
    continuationUrl + "\n",
    continuationUrl + "0",
    continuationUrl.slice(0, -1),
    continuationUrl.replace("0123abcd", "0123abcg"),
    continuationUrl.replace("0123abcd", "0123ABCD"),
  ];

  expect(refused.filter(decodes)).toStrictEqual([]);
});

it("discovers an institution with its Connection as null or as id and state alone", () => {
  const roundTrip = (current: unknown): (typeof InstitutionSummary.Encoded)["connection"] =>
    Schema.encodeSync(InstitutionSummary)(
      Schema.decodeUnknownSync(InstitutionSummary)({
        id: "bancolombia",
        displayName: "Bancolombia",
        availability: "available",
        connection: current,
      })
    ).connection;

  expect(roundTrip(null)).toBeNull();
  expect(roundTrip({ ...connection, grant: "private" })).toStrictEqual({
    id: connection.id,
    state: "Active",
  });
});

it("answers a start only with an Active Connection or a Connecting one and its continuation", () => {
  const roundTrip = (answer: unknown): typeof ConnectInstitutionResult.Encoded =>
    Schema.encodeSync(ConnectInstitutionResult)(
      Schema.decodeUnknownSync(ConnectInstitutionResult)(answer)
    );

  const continuation = { url: continuationUrl, expiresAt };
  const connecting = { ...connection, state: "Connecting" };
  const connected = { type: "already_connected", connection };
  const continued = { type: "continue_in_browser", connection: connecting, continuation };

  expect(roundTrip(connected)).toStrictEqual(connected);
  expect(roundTrip(continued)).toStrictEqual(continued);

  for (const answer of [
    { ...connected, connection: connecting },
    { ...continued, connection },
    { type: "continue_in_browser", connection: connecting },
  ]) {
    expect(() => roundTrip(answer)).toThrow();
  }
});
