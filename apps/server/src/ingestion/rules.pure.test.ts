import { expect, it } from "@effect/vitest";
import { DateTime, Option } from "effect";
import {
  DeferredForwardedEmailActivation,
  decideDeferredForwardedEmailActivation,
  decideForwardedEmailAdmission,
  describeForwardedEmailProviderFailure,
  emailAllowancePeriod,
  forwardedEmailAllowanceRemaining,
  redactEmailCandidate,
} from "./decisions.pure";

it("preserves provider failure classification in visible review evidence", () => {
  expect(describeForwardedEmailProviderFailure("invalid-provider-response")).toEqual({
    path: "",
    message: "Email retrieval stopped safely: invalid-provider-response.",
  });
});

it("activates deferred email from a locked allowance snapshot", () => {
  const now = DateTime.makeUnsafe("2026-09-15T12:00:00Z");
  const resumeAt = DateTime.makeUnsafe("2026-09-01T05:00:00Z");
  const nextResumeAt = DateTime.makeUnsafe("2026-10-01T05:00:00Z");
  expect(
    decideDeferredForwardedEmailActivation({
      access: "free",
      consumed: 29,
      now,
      resumeAt,
      nextResumeAt,
    })
  ).toEqual(DeferredForwardedEmailActivation.Activate({ consumesFreeAllowance: true }));
  expect(
    decideDeferredForwardedEmailActivation({
      access: "free",
      consumed: 30,
      now,
      resumeAt,
      nextResumeAt,
    })
  ).toEqual(DeferredForwardedEmailActivation.RemainDeferred({ resumeAt: nextResumeAt }));
  expect(
    decideDeferredForwardedEmailActivation({
      access: "pro",
      consumed: 30,
      now,
      resumeAt: nextResumeAt,
      nextResumeAt,
    })
  ).toEqual(DeferredForwardedEmailActivation.Activate({ consumesFreeAllowance: false }));
});

it("changes deferred email eligibility at the exact reset instant", () => {
  const now = DateTime.makeUnsafe("2026-09-01T05:00:00Z");
  const nextResumeAt = DateTime.makeUnsafe("2026-10-01T05:00:00Z");

  for (const consumed of [0, 30]) {
    const input = { access: "free" as const, consumed, now, nextResumeAt };
    const future = DateTime.add(now, { milliseconds: 1 });
    expect(decideDeferredForwardedEmailActivation({ ...input, resumeAt: future })).toEqual(
      DeferredForwardedEmailActivation.RemainDeferred({ resumeAt: future })
    );
    expect(decideDeferredForwardedEmailActivation({ ...input, resumeAt: now })).toEqual(
      consumed === 0
        ? DeferredForwardedEmailActivation.Activate({ consumesFreeAllowance: true })
        : DeferredForwardedEmailActivation.RemainDeferred({ resumeAt: nextResumeAt })
    );
  }

  expect(
    decideForwardedEmailAdmission({ access: "free", consumed: 0, deferred: 0, outstanding: 0 })
  ).toEqual({
    status: "queued",
    remaining: Option.some(29),
  });
});

it("applies the Free forwarded-email allowance to a Bogota calendar month", () => {
  const period = emailAllowancePeriod(DateTime.makeUnsafe("2026-09-01T04:59:59Z"));
  expect(DateTime.formatIso(period.from)).toBe("2026-08-01T05:00:00.000Z");
  expect(DateTime.formatIso(period.toExclusive)).toBe("2026-09-01T05:00:00.000Z");
  expect(
    decideForwardedEmailAdmission({ access: "free", consumed: 29, deferred: 0, outstanding: 49 })
  ).toEqual({
    status: "queued",
    remaining: Option.some(0),
  });
  expect(
    decideForwardedEmailAdmission({ access: "free", consumed: 30, deferred: 0, outstanding: 50 })
  ).toEqual({
    status: "deferred",
    remaining: Option.some(0),
  });
  expect(
    decideForwardedEmailAdmission({ access: "free", consumed: 30, deferred: 50, outstanding: 99 })
  ).toEqual({
    status: "backlog-full",
    remaining: Option.some(0),
  });
  expect(
    decideForwardedEmailAdmission({ access: "free", consumed: 30, deferred: 0, outstanding: 100 })
  ).toEqual({
    status: "backlog-full",
    remaining: Option.some(0),
  });
  expect(
    decideForwardedEmailAdmission({ access: "pro", consumed: 500, deferred: 0, outstanding: 99 })
  ).toEqual({
    status: "queued",
    remaining: Option.none(),
  });
  expect(
    decideForwardedEmailAdmission({ access: "pro", consumed: 500, deferred: 0, outstanding: 100 })
  ).toEqual({ status: "backlog-full", remaining: Option.none() });
  expect(forwardedEmailAllowanceRemaining({ access: "free", consumed: 0 })).toEqual(
    Option.some(30)
  );
  expect(forwardedEmailAllowanceRemaining({ access: "free", consumed: 31 })).toEqual(
    Option.some(0)
  );
  expect(forwardedEmailAllowanceRemaining({ access: "pro", consumed: 31 })).toEqual(Option.none());
});

it("reduces an email to value-free structural evidence", () => {
  const candidate = redactEmailCandidate(
    "Hola Ana Pérez, compra por $45.900 COP en Restaurante El Sol, tarjeta 1234, ana@example.com"
  );

  expect(candidate).toContain("[TEXT]");
  expect(candidate).toContain("[MONEY]");
  expect(candidate).toContain("[DIGITS]");
  expect(candidate).toContain("[EMAIL]");
  expect(candidate).not.toMatch(/Ana|Pérez|Restaurante|Sol|45|1234|example/iu);
});

it.each([
  ["a multi-character word", "Hola", "[TEXT]"],
  ["a multi-character email local part", "ana@example.com", "[EMAIL]"],
  ["a numeric email local part", "1@example.com", "[EMAIL]"],
  ["a numeric email domain", "ana@123.co", "[EMAIL]"],
  ["a multi-label email domain", "ana@example.com.co", "[EMAIL]"],
  ["a multi-character email suffix", "ana@example.co", "[EMAIL]"],
  ["an alphanumeric email suffix", "ana@example.c1", "[EMAIL]"],
  ["an adjacent COP marker", "COP123", "[MONEY]"],
  ["a spaced COP marker", "COP 123", "[MONEY]"],
  ["a spaced currency symbol", "$ 123", "[MONEY]"],
  ["a multi-digit amount", "$123", "[MONEY]"],
  ["text between a COP marker and digits", "COPxyz 123", "[TEXT] [DIGITS]"],
  ["punctuation after a currency symbol", "$!123", "$![DIGITS]"],
])("preserves the redaction boundary for %s", (_case, content, expected) => {
  expect(redactEmailCandidate(content)).toBe(expected);
});
