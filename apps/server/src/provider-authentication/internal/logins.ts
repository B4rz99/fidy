import { SqliteClient } from "@effect/sql-sqlite-do/SqliteClient";
import { Effect, Schema } from "effect";
import type { UserId } from "~/identity/model.pure";
import { ProviderLogin } from "~/provider-authentication/declarations";

const ProviderLogins = Schema.Array(ProviderLogin);

export const listProviderLogins = Effect.fn(function* (user: UserId) {
  const sql = yield* SqliteClient;

  return yield* Schema.decodeUnknownEffect(ProviderLogins)(
    yield* sql`SELECT CASE WHEN issuer='https://accounts.google.com' THEN 'google'
      WHEN issuer='https://appleid.apple.com' THEN 'apple'
      WHEN issuer LIKE 'https://login.microsoftonline.com/%' THEN 'microsoft' END AS provider,contact_email AS contactEmail
      FROM provider_credentials WHERE user_id=${user} ORDER BY established_at_ms,provider`
  );
});
