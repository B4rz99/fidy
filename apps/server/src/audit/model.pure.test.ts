import { expect, it } from "@effect/vitest";
import { Exit, Schema, Struct } from "effect";
import { HostedAgentSessionId, TranscriptTurnId } from "~/agent/model.pure";
import { PATId } from "~/tokens/model.pure";
import { WebSessionId } from "~/web-session/model.pure";
import {
  AuditCaller,
  AuditLogEntry,
  HostedAuditCaller,
  HostedTurnAuditCaller,
  PatAuditCaller,
  WebSessionAuditCaller,
} from "./model.pure";

const id = "10000000-0000-4000-8000-000000000001";

const pat = PatAuditCaller.make({ patId: PATId.make(id) });

const decodeStrictly = Schema.decodeUnknownExit(AuditCaller, { onExcessProperty: "error" });

it.each([
  ["patId", "webSessionId", pat],
  ["webSessionId", "patId", WebSessionAuditCaller.make({ webSessionId: WebSessionId.make(id) })],
  [
    "hostedAgentSessionId",
    "patId",
    HostedAuditCaller.make({ hostedAgentSessionId: HostedAgentSessionId.make(id) }),
  ],
  ["turnId", "webSessionId", HostedTurnAuditCaller.make({ turnId: TranscriptTurnId.make(id) })],
] as const)("identifies the caller of a %s by that UUID alone", (own, foreign, caller) => {
  const tag = Struct.pick(caller, ["_tag"]);

  expect(decodeStrictly(caller)).toEqual(Exit.succeed(caller));

  for (const invalid of [
    tag,
    { ...tag, [own]: "turn-1" },
    { ...tag, [foreign]: id },
    { ...caller, [foreign]: id },
  ]) {
    expect(Exit.isFailure(decodeStrictly(invalid))).toBe(true);
  }
});

it("keeps every audited fact and drops the request body", () => {
  const entry = {
    id,
    subjectUserId: "20000000-0000-4000-8000-000000000002",
    caller: pat,
    operation: "transactions.create",
    outcome: "rejected",
    occurredAt: "2026-01-02T03:04:05.000Z",
  };

  const decoded = Schema.decodeUnknownSync(AuditLogEntry)({ ...entry, body: { amount: "1" } });

  expect(decoded).not.toHaveProperty("body");
  expect(Schema.encodeSync(AuditLogEntry)(decoded)).toEqual(entry);
});
