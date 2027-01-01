import type { PATActivityAuthority } from "~/audit/declarations";
import type { UserId } from "~/identity/model.pure";
import { SqliteClient } from "@effect/sql-sqlite-do/SqliteClient";
import { type Data, Effect, Option, Schema } from "effect";
import { ActivePATList, PATRecipientLabel, TokenShortId } from "~/tokens/model.pure";
import { PATActivity, PATRevocationAuthority } from "~/tokens/declarations";
import {
  patIdentityQuery,
  preparePATActivityMetadata,
  preparePATMetadata,
  revocablePATGrants,
  revocablePairingGrants,
  revokeEveryPAT,
  revokeEveryPairing,
  revokeOnePAT,
} from "~/tokens/operations";
import {
  revokeAllPATConsents,
  revokeAllPairingConsents,
  revokeOnePATConsent,
} from "~/consent/operations";
import {
  preparePATActivity,
  recordOnePATRevocation,
  recordPATActivityQuery,
  recordPATList,
  recordPATRevocationCall,
} from "~/audit/operations";
import { type CatalogOperation } from "~/canonical-catalog/declarations";
import { liveWebSessionAuthority } from "~/identity/operations";
import type { OwnedStatement } from "~/owner-write/declarations";
import {
  type CanonicalRejection,
  type LocalMutationResult,
  notFoundRejection,
  unauthenticatedRejection,
} from "~/canonical-admission/canonical-admission-contract";
import { readBoundWebSessionProof } from "~/web-session/web-session";
import { freshSessionConditions } from "~/web-session/operations";
import { quoteUntrustedWhatsAppText } from "~/whatsapp/operations";
import { newId } from "~/secret-material/secret-material";
import { PATUnavailable } from "~/tokens/tokens-contract";

const read = Effect.fn(function* (statement: OwnedStatement) {
  return yield* (yield* SqliteClient).unsafe(statement.sql, statement.params);
});

const changed = Effect.fn(function* (statement: OwnedStatement) {
  return yield* (yield* SqliteClient).unsafe(statement.sql + " RETURNING id", statement.params);
});

const record = Effect.fn(function* (statement: OwnedStatement) {
  if ((yield* changed(statement)).length !== 1) {
    return yield* new PATUnavailable({ cause: Option.none() });
  }
});

const missing = (): CanonicalRejection => notFoundRejection("PAT not found.");

const ok = (data: Schema.Json): LocalMutationResult => ({
  status: 200,
  outcome: "success",
  body: { data, next: [] },
});

export const isPATManagement = (id: string): boolean =>
  ["pats.listPATs", "pats.getPATActivity", "pats.revokePAT", "pats.revokeAllPATs"].includes(id);

const revokeSingle = Effect.fn(function* ({
  authority,
  current,
  shortId,
}: {
  authority: PATRevocationAuthority;
  current: number;
  shortId: string;
}) {
  const { userId } = authority,
    sql = yield* SqliteClient;

  if (!Schema.is(TokenShortId)(shortId)) return yield* missing();

  const [owned] =
    yield* sql`SELECT revoked_at_ms FROM pats WHERE user_id=${userId} AND short_id=${shortId}`;

  if (owned === undefined) return yield* missing();

  if (owned.revoked_at_ms !== null) return ok({ shortId });
  const candidates = revocablePATGrants({ userId, shortId: Option.some(shortId), current });

  const evidence = yield* changed(
    revokeOnePATConsent({ authority, input: { id: newId(), shortId, current }, candidates })
  );

  if (evidence.length !== 1) return yield* new PATUnavailable({ cause: Option.none() });

  if ((yield* changed(revokeOnePAT({ authority, input: { shortId, current } }))).length !== 1) {
    return yield* new PATUnavailable({ cause: Option.none() });
  }

  yield* record(recordOnePATRevocation({ authority, input: { id: newId(), shortId, current } }));

  return ok({ shortId });
});

const revokeAll = Effect.fn(function* (authority: PATRevocationAuthority, current: number) {
  const { userId } = authority;

  const pats = revocablePATGrants({ userId, current, shortId: Option.none() }),
    pairs = revocablePairingGrants(userId);

  const grants = yield* read(pats.statement),
    approvals = yield* read(pairs.statement);

  if (
    (yield* changed(revokeAllPATConsents({ authority, current, candidates: pats }))).length !==
    grants.length
  ) {
    return yield* new PATUnavailable({ cause: Option.none() });
  }

  const revoked = yield* changed(revokeEveryPAT({ authority, current }));

  if (revoked.length !== grants.length) return yield* new PATUnavailable({ cause: Option.none() });

  if (
    (yield* changed(revokeAllPairingConsents({ authority, current, candidates: pairs }))).length !==
    approvals.length
  ) {
    return yield* new PATUnavailable({ cause: Option.none() });
  }

  if ((yield* changed(revokeEveryPairing(authority))).length !== approvals.length) {
    return yield* new PATUnavailable({ cause: Option.none() });
  }

  yield* record(
    recordPATRevocationCall({
      authority,
      input: { id: newId(), current, operation: "pats.revokeAllPATs", outcome: "accepted" },
    })
  );

  return ok({ revokedCount: revoked.length });
});

type HostedAuthority = Data.TaggedEnum.Value<PATRevocationAuthority, "HostedTurn">;

const Grant = Schema.Struct({
  id: Schema.String,
  recipientLabel: PATRecipientLabel,
  shortId: TokenShortId,
});

const describeGrant = ({ recipientLabel, shortId }: typeof Grant.Type): string =>
  `${quoteUntrustedWhatsAppText(recipientLabel)}, con código ${shortId}`;

const readRevocableGrants = Effect.fnUntraced(function* (
  input: Parameters<typeof revocablePATGrants>[0]
) {
  const { statement } = revocablePATGrants(input);

  return yield* Schema.decodeUnknownEffect(Schema.Array(Grant))(
    yield* read({
      sql: `SELECT id,recipient_label AS recipientLabel,short_id AS shortId FROM pats WHERE id IN (SELECT id FROM (${statement.sql})) ORDER BY created_at_ms,id`,
      params: statement.params,
    })
  );
});

type HostedRevocation = Readonly<{ authority: HostedAuthority; current: number }>;

const recordRefusal = (
  { authority, current }: HostedRevocation,
  operation: "pats.revokePAT" | "pats.revokeAllPATs"
): ReturnType<typeof record> =>
  record(
    recordPATRevocationCall({
      authority,
      input: { id: newId(), current, operation, outcome: "rejected" },
    })
  );

export const prepareRevocation = Effect.fn(function* (
  { authority, current }: HostedRevocation,
  shortId: string
) {
  const [grant] = yield* readRevocableGrants({
    userId: authority.userId,
    current,
    shortId: Option.some(shortId),
  });

  if (grant === undefined) {
    yield* recordRefusal({ authority, current }, "pats.revokePAT");

    return yield* notFoundRejection("No active PAT has that short id.");
  }

  return {
    targets: ["pat:" + grant.id],
    review: Effect.succeed({
      effect: `Revocar el token ${describeGrant(grant)}. Dejará de funcionar de inmediato y no se puede recuperar.`,
      revision: grant.id,
    }),
    commit: revokeSingle({ authority, current, shortId }),
  };
});

export const prepareRevocationOfAll = Effect.fn(function* ({
  authority,
  current,
}: HostedRevocation) {
  const { userId } = authority;
  const grants = yield* readRevocableGrants({ userId, current, shortId: Option.none() });

  const approvals = yield* Schema.decodeUnknownEffect(
    Schema.Array(Schema.Struct({ id: Schema.String }))
  )(yield* read(revocablePairingGrants(userId).statement));

  if (grants.length + approvals.length === 0) {
    yield* recordRefusal({ authority, current }, "pats.revokeAllPATs");

    return yield* notFoundRejection("No active PAT or approved PAT pairing to revoke.");
  }

  return {
    targets: ["pats"],
    review: Effect.succeed({
      effect: [
        `Revocar todos tus tokens. Activos: ${grants.length}. Aprobados sin usar: ${approvals.length}. Dejarán de funcionar de inmediato y no se pueden recuperar. Las conexiones MCP no cambian.`,
        ...grants.map((grant) => `- ${describeGrant(grant)}`),
      ].join("\n"),
      revision: yield* Schema.encodeEffect(Schema.String.pipe(Schema.Array, Schema.fromJsonString))(
        [...grants.map(({ id }) => id), ...approvals.map(({ id }) => id).toSorted()]
      ),
    }),
    commit: revokeAll(authority, current),
  };
});

const absentCredential = (): CanonicalRejection =>
  unauthenticatedRejection("Present a valid credential and retry.");

export const dispatchManagement = Effect.fn(function* (unit: {
  request: Request;
  operation: CatalogOperation;
  owns: (id: string) => boolean;
  storage: DurableObjectStorage;
}) {
  const proof = yield* Effect.tryPromise(() => readBoundWebSessionProof(unit.request));
  const id = unit.operation.id;
  const shortId = new URL(unit.request.url).pathname.split("/")[2] ?? "";

  return {
    ...unit,
    input: Effect.succeedSome(true),
    work: Effect.fn(function* (_unused: boolean, userId: UserId, current: number) {
      if (Option.isNone(proof)) {
        return yield* absentCredential();
      }

      const { binding, digest } = proof.value;
      const sql = yield* SqliteClient;

      const authority = liveWebSessionAuthority({
        subject: { id: binding, userId, digest },
        current,
      });

      if (id === "pats.listPATs") return yield* readMetadata({ authority, userId, current });

      if (id === "pats.getPATActivity") {
        return yield* readActivity({ authority, userId, current, shortId });
      }

      const fresh =
        yield* sql`SELECT 1 FROM web_sessions WHERE id=${binding} AND user_id=${userId} AND fresh_until_ms>${current}`;

      if (fresh.length !== 1) {
        return yield* absentCredential();
      }

      const revoking = PATRevocationAuthority.WebSession({
        userId,
        sessionId: binding,
        live: freshSessionConditions({ session: { id: binding, user_id: userId }, current }),
      });

      if (id === "pats.revokePAT") {
        return yield* revokeSingle({ authority: revoking, current, shortId });
      }

      return yield* revokeAll(revoking, current);
    }),
  };
});

type Metadata = { authority: PATActivityAuthority; userId: UserId; current: number };

export const readMetadata = Effect.fn(function* ({ authority, userId, current }: Metadata) {
  const select = preparePATMetadata({ userId, current, authority });
  const { data } = yield* select.decode(yield* read(select.statement));
  yield* record(recordPATList({ authority, input: { id: newId(), current } }));

  return ok(yield* Schema.encodeEffect(Schema.toCodecJson(ActivePATList))(data));
});

export const readActivity = Effect.fn(function* ({
  authority,
  userId,
  current,
  shortId,
}: Metadata & { shortId: string }) {
  const input = { userId, current, authority, shortId };
  const select = preparePATActivityMetadata(input);
  const pat = yield* select.decode(yield* read(select.statement));
  const activityInput = { ...input, grant: patIdentityQuery(input) };
  const activity = preparePATActivity(activityInput);
  const history = yield* activity.decode(yield* read(activity.statement));
  yield* record(recordPATActivityQuery({ ...activityInput, id: newId() }));

  if (Option.isNone(pat)) return yield* missing();

  return ok(
    yield* Schema.encodeEffect(Schema.toCodecJson(PATActivity))({
      pat: pat.value,
      ...history,
    })
  );
});
