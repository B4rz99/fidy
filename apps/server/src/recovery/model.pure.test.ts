import { Option, Result, Schema } from "effect";
import { expect, it } from "vitest";
import {
  BackupRecoveryCredential,
  SupportRecoveryCase,
  SupportRecoveryCaseEvent,
} from "~/recovery/internal/model.pure";
import { BackupRecoveryCode } from "./model.pure";

const id = "10000000-0000-4000-8000-000000000001";

const early = "2026-01-01T00:00:00.000Z";

const middle = "2026-01-01T00:05:00.000Z";

const late = "2026-01-01T00:10:00.000Z";

const verdict =
  <Value, Encoded>(schema: Schema.Codec<Value, Encoded>) =>
  (value: unknown): string =>
    Result.match(Schema.decodeUnknownResult(schema)(value), {
      onSuccess: () => "accepted",
      onFailure: ({ message }) => /at \["(\w+)"\]/u.exec(message)?.[1] ?? "refused",
    });

it("accepts only five hyphenated groups of five unambiguous uppercase symbols", () => {
  const code = "ABCDE-FGHJK-LMNPQ-RSTUV-WXY29";

  expect(
    [
      code,
      "34567-8AAAA-AAAAA-AAAAA-ZZZZZ",
      ...["I", "O", "0", "1", "a"].map((symbol) => code.replace("A", symbol)),
      ...["I", "O", "0", "1", "a"].map((symbol) => code.replace("9", symbol)),
      code.replaceAll("-", ""),
      code.slice(1),
      code.slice(0, -1),
      code.slice(6),
      ...["FGHJK", "LMNPQ", "RSTUV"].flatMap((group) => [
        code.replace(group, group.slice(1)),
        code.replace(group, `${group}A`),
      ]),
      code.replace("K-L", "-KL"),
      `${code}-AAAAA`,
      ` ${code}`,
      `A${code}`,
      `${code}A`,
      `${code}\n`,
    ].map(verdict(BackupRecoveryCode))
  ).toEqual(["accepted", "accepted", ...Array.from({ length: 26 }, () => "refused")]);
});

it("keeps a recovery credential either Active with its digest or Consumed after creation", () => {
  const shared = { userId: id, revision: 1, createdAt: middle };

  const active = {
    ...Schema.TaggedStruct("Active", {}).make({}),
    ...shared,
    codeDigest: new Uint8Array(32),
  };

  const consumed = {
    ...Schema.TaggedStruct("Consumed", {}).make({}),
    ...shared,
    consumedAt: late,
    consumedByCaseId: Option.some(id),
  };

  expect(
    [
      active,
      consumed,
      { ...consumed, consumedAt: middle },
      { ...consumed, consumedAt: early },
      { ...active, codeDigest: new Uint8Array(31) },
      { ...active, codeDigest: new Uint8Array(33) },
      { ...active, revision: 0 },
      { ...consumed, revision: 0 },
      { ...consumed, consumedByCaseId: Option.some("case") },
      { ...Schema.TaggedStruct("Active", {}).make({}), ...shared },
    ].map(verdict(BackupRecoveryCredential))
  ).toEqual([
    "accepted",
    "accepted",
    "accepted",
    "consumedAt",
    "codeDigest",
    "codeDigest",
    "revision",
    "revision",
    "consumedByCaseId",
    "codeDigest",
  ]);
  expect(
    Schema.decodeSync(BackupRecoveryCredential)({ ...active, ...consumed })
  ).not.toHaveProperty("codeDigest");
});

it("closes a Case only from its opening through its expiry", () => {
  const open = {
    id,
    userId: id,
    pairingId: id,
    credentialRevision: 1,
    openedAt: early,
    expiresAt: late,
    lifecycle: "open",
  };

  const closed = { ...open, lifecycle: "approved", closedAt: middle };

  expect(
    [
      open,
      closed,
      { ...closed, lifecycle: "refused", closedAt: early },
      { ...closed, lifecycle: "expired", closedAt: late },
      { ...open, lifecycle: "approved" },
      { ...open, expiresAt: early },
      { ...open, openedAt: late, expiresAt: early },
      { ...closed, openedAt: middle, closedAt: early },
      { ...closed, expiresAt: middle, closedAt: late },
      { ...open, credentialRevision: 0 },
    ].map(verdict(SupportRecoveryCase))
  ).toEqual([
    "accepted",
    "accepted",
    "accepted",
    "accepted",
    "closedAt",
    "expiresAt",
    "expiresAt",
    "closedAt",
    "closedAt",
    "credentialRevision",
  ]);
});

it("records only the fixed action and outcome pairs of a Case event", () => {
  const operator = {
    ...Schema.TaggedStruct("Operator", {}).make({}),
    operatorId: { issuer: "access", subject: "operator" },
  };

  const policy = {
    ...Schema.TaggedStruct("Policy", {}).make({}),
    policyRevision: "support-recovery-expiry-v1",
  };

  const opened = {
    id,
    caseId: id,
    ordinal: 1,
    occurredAt: early,
    actor: operator,
    action: "open",
    outcome: "accepted",
  };

  const decodes = (value: unknown): boolean =>
    verdict(SupportRecoveryCaseEvent)(value) === "accepted";

  expect(
    ["open", "decide", "approve", "close", "expire"].flatMap((action) =>
      ["accepted", "rejected", "refused", "expired"].flatMap((outcome) =>
        decodes({ ...opened, actor: action === "expire" ? policy : operator, action, outcome })
          ? [`${action} ${outcome}`]
          : []
      )
    )
  ).toEqual([
    "open accepted",
    "decide rejected",
    "approve accepted",
    "close refused",
    "expire expired",
  ]);
  expect(
    [
      { ...opened, ordinal: 7 },
      { ...opened, ordinal: 0 },
      { ...opened, ordinal: 8 },
      { ...opened, actor: policy },
      { ...opened, actor: { ...operator, operatorId: { issuer: "", subject: "operator" } } },
      { ...opened, actor: { ...operator, operatorId: { issuer: "access", subject: "" } } },
      { ...opened, id: "event" },
      { ...opened, caseId: "case" },
    ].map(decodes)
  ).toEqual([true, ...Array.from({ length: 7 }, () => false)]);
});
