import { IssuedPAT, type PATScope, TokenBearer } from "@fidy/server/client";
import { Redacted, Schema, Struct } from "effect";
import { type Credential, apiOrigin } from "../../src/credential/contract";

const PAT = IssuedPAT.fields.pat;

const PATFields = Schema.toCodecJson(PAT.mapFields(Struct.omit(["_tag"])));

export const decodePAT = (fields: typeof PATFields.Encoded): IssuedPAT["pat"] =>
  PAT.make(Schema.decodeSync(PATFields)(fields));

export const firstBearer = "fin_abcd1234_first-login-secret-aaaaaaaaaaaaaaaaaaaa";

export const secondBearer = "fin_wxyz9876_second-login-secret-bbbbbbbbbbbbbbbbbbb";

const shortIdStart = "fin_".length;

const shortIdEnd = shortIdStart + "abcd1234".length;

export const grantLifetimeMilliseconds = 604_800_000;

export const savedLogin = ({
  bearer = firstBearer,
  scopes = ["read"],
  recipientLabel = "Mi agente",
}: Partial<
  Readonly<{ bearer: string; scopes: ReadonlyArray<PATScope>; recipientLabel: string }>
> = {}): Credential => ({
  grant: {
    origin: apiOrigin,
    pat: decodePAT({
      id: "01900000-0000-4000-8000-000000000001",
      shortId: bearer.slice(shortIdStart, shortIdEnd),
      recipientLabel,
      scopes,
      lifetimeDays: 7,
      lastUsedAt: null,
      revokedAt: null,
      createdAt: "1970-01-01T00:00:00.000Z",
      expiresAt: "1970-01-08T00:00:00.000Z",
    }),
  },
  bearer: Redacted.make(TokenBearer.make(bearer)),
});
