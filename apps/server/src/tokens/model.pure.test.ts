import { expect, it } from "@effect/vitest";
import { DateTime, Effect, Exit, Option, Redacted, Schema } from "effect";
import {
  IssuedPAT,
  ManualPATGrantInput,
  PATId,
  PATLifetimeDays,
  PATPairingDeviceCode,
  PATPairingLifecycle,
  PATPairingPublicCodeInput,
  PATRecipientLabel,
  PATScopes,
  ResolvedToken,
  TokenBearer,
  TokenGrant,
  TokenSecret,
  TokenShortId,
} from "./model.pure";
import { getTokenShortId, makeTokenBearer } from "./decisions.pure";

const secret = "aZ09_-".repeat(6).slice(0, 32);

const bearer = `fin_ab12cd34_${secret}`;

const start = "2026-01-01T00:00:00.000Z";

const end = "2026-01-08T00:00:00.000Z";

const grant = Schema.encodeSync(TokenGrant)(
  TokenGrant.make({
    id: PATId.make("10000000-0000-4000-8000-000000000001"),
    shortId: TokenShortId.make("ab12cd34"),
    recipientLabel: PATRecipientLabel.make("agent"),
    scopes: ["read"],
    lifetimeDays: 7,
    createdAt: DateTime.makeUnsafe(start),
    expiresAt: DateTime.makeUnsafe(end),
    lastUsedAt: Option.none(),
    revokedAt: Option.none(),
  })
);

const accepted = <A>(
  schema: Schema.Codec<unknown, unknown>,
  values: ReadonlyArray<A>
): ReadonlyArray<A> =>
  values.filter((value) => Exit.isSuccess(Schema.decodeUnknownExit(schema)(value)));

it.effect("accepts only a bearer of prefix, short id and long secret, and reads its short id", () =>
  Effect.gen(function* () {
    const shortId = TokenShortId.make("ab12cd34");
    const made = yield* makeTokenBearer({ shortId, secret: TokenSecret.make(secret) });
    expect(made).toBe(bearer);
    expect(yield* getTokenShortId(made)).toBe(shortId);
    expect(
      accepted(TokenBearer, [
        bearer,
        `${bearer}more`,
        ` ${bearer}`,
        `${bearer}!`,
        bearer.slice(0, -1),
        bearer.replace("fin_", "pat_"),
        bearer.replace("ab12cd34", "AB12cd34"),
      ])
    ).toEqual([bearer, `${bearer}more`]);
    expect(
      accepted(TokenShortId, [shortId, "ab12cd3", "ab12cd345", "ab12cd3_", "AB12cd34"])
    ).toEqual([shortId]);
    expect(accepted(TokenSecret, [secret, secret.slice(1), `${secret}!`, `!${secret}`])).toEqual([
      secret,
    ]);
  })
);

it("accepts only the published scopes, lifetimes, pairing states and device codes", () => {
  const all = ["read", "write", "dashboard"];
  expect(accepted(PATScopes, [all, ["read"], [], ["read", "read"], ["admin"]])).toEqual([
    all,
    ["read"],
  ]);
  expect(accepted(PATLifetimeDays, [1, 7, 30, 60, 90, 365, 366])).toEqual([7, 30, 90, 365]);

  const states = [
    "pending_approval",
    "approved_awaiting_claim",
    "claimed",
    "expired_unapproved",
    "revoked_unclaimed",
  ];

  expect(accepted(PATPairingLifecycle, [...states, "approved"])).toEqual(states);
  expect(PATPairingLifecycle.literals).toHaveLength(states.length);
  const code = "aZ09_-x".repeat(7).slice(0, 43);
  expect(
    accepted(PATPairingDeviceCode, [code, `${code}a`, code.slice(1), `${code.slice(1)}+`])
  ).toEqual([code]);
});

it("trims a recipient label and limits it to 80 Unicode characters", () => {
  const longest = "😀".repeat(80);
  const input = { recipientLabel: `  ${longest}\n`, scopes: ["read"], reviewExpiresAt: end };
  const decoded = Schema.decodeUnknownSync(ManualPATGrantInput)(input);
  expect(decoded).toMatchObject({ recipientLabel: longest, lifetimeDays: 90 });
  expect(Schema.encodeSync(ManualPATGrantInput)(decoded)).toMatchObject({
    recipientLabel: longest,
  });
  expect(
    accepted(ManualPATGrantInput, [
      { ...input, recipientLabel: "   " },
      { ...input, recipientLabel: `${longest}a` },
    ])
  ).toEqual([]);
  expect(JSON.stringify(Schema.toJsonSchemaDocument(PATRecipientLabel))).toContain(
    '"maxLength":80'
  );
});

it("round-trips a TokenGrant and discloses an issued bearer only when encoded", () => {
  expect(grant).toMatchObject({
    createdAt: start,
    expiresAt: end,
    lastUsedAt: null,
    revokedAt: null,
  });
  const token = Schema.decodeSync(TokenGrant)(grant);
  expect(token.createdAt).toEqual(DateTime.makeUnsafe(start));
  expect(token.lastUsedAt).toEqual(Option.none());

  const issued = Schema.decodeSync(IssuedPAT)({ pat: grant, bearer });
  expect(Redacted.value(issued.bearer)).toBe(bearer);
  expect(JSON.stringify(issued)).not.toContain(secret);
  expect(Schema.encodeSync(IssuedPAT)(issued)).toEqual({ pat: grant, bearer });

  const identity = {
    tokenId: grant.id,
    subjectUserId: "10000000-0000-4000-8000-000000000002",
    scopes: ["read", "write"],
    lastUsedAt: grant.createdAt,
  };

  expect(accepted(ResolvedToken, [identity])).toEqual([identity]);
});

it("orders creation, last use, revocation and expiry of a TokenGrant", () => {
  const beforeCreation = "2025-12-31T23:59:59.999Z";
  const lastInstant = "2026-01-07T23:59:59.999Z";
  const day = "2026-01-02T00:00:00.000Z";

  const rejectedField = (dates: Partial<Record<keyof typeof grant, string>>): string =>
    Exit.match(Schema.decodeUnknownExit(TokenGrant)({ ...grant, ...dates }), {
      onSuccess: () => "",
      onFailure: (cause) => /at \["(\w+)"\]/u.exec(String(cause))?.[1] ?? String(cause),
    });

  expect(
    [
      { expiresAt: "2026-01-01T00:00:00.001Z" },
      { lastUsedAt: grant.createdAt, revokedAt: grant.createdAt },
      { lastUsedAt: lastInstant },
      { lastUsedAt: day, revokedAt: day },
    ].map(rejectedField)
  ).toEqual(["", "", "", ""]);
  expect(
    [
      { expiresAt: grant.createdAt },
      { expiresAt: "2026-01-08T00:00:00.001Z" },
      { lastUsedAt: beforeCreation },
      { lastUsedAt: grant.expiresAt },
      { revokedAt: beforeCreation },
      { lastUsedAt: day, revokedAt: "2026-01-01T23:59:59.999Z" },
    ].map(rejectedField)
  ).toEqual(["expiresAt", "expiresAt", "lastUsedAt", "lastUsedAt", "revokedAt", "revokedAt"]);
});

it("normalizes a typed public code and refuses anything else in it", () => {
  const code = "BCDF-GHJK";
  const decode = Schema.decodeUnknownSync(PATPairingPublicCodeInput);
  expect(
    ["bcdfghjk", "BCDF-ghjk", "\t\n\r  bcdfghjk \r\n\t"].map((input) => decode(input))
  ).toEqual([code, code, code]);
  expect(Schema.encodeSync(PATPairingPublicCodeInput)(decode("bcdfghjk"))).toBe(code);
  expect(
    accepted(PATPairingPublicCodeInput, [
      "BCDF GHJK",
      " BCDFGHJK",
      "BCDFGHJK ",
      "BCDFGHJKL",
      "LBCDF-GHJK",
      "BCDF-GHJKL",
      "ABCD-FGHJ",
    ])
  ).toEqual([]);
});
