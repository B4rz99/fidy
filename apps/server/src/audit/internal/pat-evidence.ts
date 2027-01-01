import type { CanonicalOperationId } from "~/canonical-operations/model.pure";
import { patIdentityQuery } from "~/tokens/operations";
import { Option } from "effect";
import { authorizedCallStatement } from "./recording";
import type { OwnedStatement } from "~/owner-write/declarations";
import type { FreshSessionSubject } from "~/web-session/declarations";
import {
  type AuditedPATOperation,
  type PATAuthority,
  PATRevocationAuthority,
} from "~/tokens/declarations";

type AuditTime = Readonly<{ id: string; current: number }>;

export const recordedPATCallProof = ({
  auditId,
  operation,
}: Readonly<{ auditId: string; operation: AuditedPATOperation }>): OwnedStatement => ({
  sql: "SELECT 1 FROM audit_entries WHERE record_type='credential_call' AND id = ? AND user_id = pats.user_id AND pat_id = pats.id AND operation = ? AND outcome = 'accepted'",
  params: [auditId, operation],
});

export const recordedPATReplayCallProof = ({
  auditId,
  operation,
}: Readonly<{ auditId: string; operation: CanonicalOperationId }>): OwnedStatement => ({
  sql: "SELECT 1 FROM audit_entries WHERE record_type='credential_call' AND id = ? AND user_id = pats.user_id AND pat_id = pats.id AND operation = ? AND outcome = 'accepted'",
  params: [auditId, operation],
});

type TransitionInput = AuditTime &
  Readonly<{
    operation: "pats.approvePATPairing" | "pats.createManualPAT";
    patId: Option.Option<string>;
  }>;

export const recordSessionPATTransition = ({
  session,
  input,
}: Readonly<{ session: FreshSessionSubject; input: TransitionInput }>): OwnedStatement =>
  Option.isNone(input.patId)
    ? {
        sql: `INSERT INTO audit_entries(record_type,id,user_id,session_id,operation,outcome,occurred_at_ms) SELECT 'credential_call',?,?,?,?,'accepted',? WHERE changes() = 1`,
        params: [input.id, session.user_id, session.id, input.operation, input.current],
      }
    : {
        sql: `INSERT INTO audit_entries(record_type,id,user_id,session_id,pat_id,operation,outcome,occurred_at_ms) SELECT 'credential_call',?,?,?,?,?,'accepted',? WHERE changes() = 1`,
        params: [
          input.id,
          session.user_id,
          session.id,
          input.patId.value,
          input.operation,
          input.current,
        ],
      };

export const recordClaimedPAT = (
  input: AuditTime & Readonly<{ userId: string; patId: string }>
): OwnedStatement => ({
  sql: `INSERT INTO audit_entries(record_type,id,user_id,pat_id,operation,outcome,occurred_at_ms) SELECT 'credential_call',?,?,?,'pats.claim','accepted',? WHERE changes() = 1`,
  params: [input.id, input.userId, input.patId, input.current],
});

export const recordPATList = ({
  authority,
  input,
}: Readonly<{
  authority: Readonly<{
    table: "web_sessions" | "hosted_turns";
    predicate: string;
    bindings: ReadonlyArray<string | number | Uint8Array>;
  }>;
  input: AuditTime;
}>): OwnedStatement => ({
  sql: `INSERT INTO audit_entries(record_type,id,user_id,${authority.table === "hosted_turns" ? "hosted_turn_id" : "session_id"},operation,outcome,occurred_at_ms) SELECT 'credential_call',?,user_id,id,'pats.listPATs','accepted',? FROM ${authority.table} WHERE ${authority.predicate}`,
  params: [input.id, input.current, ...authority.bindings],
});

const auditedCaller = PATRevocationAuthority.$match({
  WebSession: ({ sessionId }) => ({ column: "session_id", id: sessionId }),
  HostedTurn: ({ turnId }) => ({ column: "hosted_turn_id", id: turnId }),
});

type RevokeAuditInput = AuditTime & Readonly<{ shortId: string }>;

export const recordOnePATRevocation = ({
  authority,
  input,
}: Readonly<{ authority: PATRevocationAuthority; input: RevokeAuditInput }>): OwnedStatement =>
  PATRevocationAuthority.$match(authority, {
    WebSession: ({ userId, sessionId }): OwnedStatement => {
      const selected = patIdentityQuery({ userId, shortId: input.shortId });

      return {
        sql: `INSERT INTO audit_entries(record_type,id,user_id,session_id,pat_id,operation,outcome,occurred_at_ms) SELECT 'credential_call',?,?,?,id,'pats.revokePAT','accepted',? FROM (${selected.sql}) WHERE changes() = 1`,
        params: [input.id, userId, sessionId, input.current, ...selected.params],
      };
    },
    HostedTurn: ({ userId, turnId }): OwnedStatement => ({
      sql: `INSERT INTO audit_entries(record_type,id,user_id,hosted_turn_id,operation,outcome,occurred_at_ms) SELECT 'credential_call',?,?,?,'pats.revokePAT','accepted',? WHERE changes() = 1`,
      params: [input.id, userId, turnId, input.current],
    }),
  });

export const recordPATRevocationCall = ({
  authority,
  input,
}: Readonly<{
  authority: PATRevocationAuthority;
  input: AuditTime &
    (
      | Readonly<{ operation: "pats.revokeAllPATs"; outcome: "accepted" }>
      | Readonly<{ operation: "pats.revokePAT" | "pats.revokeAllPATs"; outcome: "rejected" }>
    );
}>): OwnedStatement => {
  const caller = auditedCaller(authority);

  return {
    sql: `INSERT INTO audit_entries(record_type,id,user_id,${caller.column},operation,outcome,occurred_at_ms) SELECT 'credential_call',?,?,?,?,?,? WHERE ${authority.live.sql}`,
    params: [
      input.id,
      authority.userId,
      caller.id,
      input.operation,
      input.outcome,
      input.current,
      ...authority.live.params,
    ],
  };
};

type CanonicalAuditInput = AuditTime &
  Readonly<{
    operation: AuditedPATOperation;
    outcome: "accepted" | "rejected";
    afterOwnerWrite: boolean;
  }>;

export const recordCanonicalPATWork = ({
  authority,
  input,
}: Readonly<{ authority: PATAuthority; input: CanonicalAuditInput }>): OwnedStatement =>
  authorizedCallStatement({ authority, ...input });

export const recordRejectedPATWork = ({
  authority,
  input,
}: Readonly<{
  authority: PATAuthority;
  input: AuditTime & Readonly<{ operation: AuditedPATOperation }>;
}>): OwnedStatement =>
  recordCanonicalPATWork({
    authority,
    input: { ...input, afterOwnerWrite: false, outcome: "rejected" },
  });
