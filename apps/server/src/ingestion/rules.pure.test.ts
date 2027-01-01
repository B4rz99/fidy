import { expect, it } from "@effect/vitest";
import { DateTime, Option, Schema } from "effect";
import {
  DeferredForwardedEmailActivation,
  MediaAdmissionDecision,
  decideDeferredForwardedEmailActivation,
  decideForwardedEmailAdmission,
  decideMediaAdmission,
  describeForwardedEmailProviderFailure,
  emailAllowancePeriod,
  forwardedEmailAllowanceRemaining,
  redactEmailCandidate,
} from "./decisions.pure";

const at = DateTime.makeUnsafe;

const { Admit, QuotaExhausted } = MediaAdmissionDecision;

const { Activate, RemainDeferred } = DeferredForwardedEmailActivation;

const october = at("2026-10-15T12:00:00Z");

it.each([
  ["free", 0, Admit({ consumesFreeAllowance: true, remaining: Option.some(1) })],
  ["free", 1, Admit({ consumesFreeAllowance: true, remaining: Option.some(0) })],
  ["pro", 2, Admit({ consumesFreeAllowance: false, remaining: Option.none() })],
] as const)("admits media for %s after %i in the month", (access, consumed, decision) => {
  expect(decideMediaAdmission({ access, consumed, now: october })).toStrictEqual(decision);
});

it.each([
  ["2026-11-01T04:59:59.999Z", "2026-11-01T05:00:00.000Z"],
  ["2026-11-01T05:00:00.000Z", "2026-12-01T05:00:00.000Z"],
  ["2026-12-15T12:00:00.000Z", "2027-01-01T05:00:00.000Z"],
])("refuses the third Free media at %s until %s", (now, resetsAt) => {
  expect(decideMediaAdmission({ access: "free", consumed: 2, now: at(now) })).toStrictEqual(
    QuotaExhausted({ resetsAt: at(resetsAt) })
  );
});

it.each([
  [{ access: "free", consumed: 0, deferred: 0, outstanding: 0 }, "queued", Option.some(29)],
  [{ access: "free", consumed: 28, deferred: 0, outstanding: 99 }, "queued", Option.some(1)],
  [{ access: "free", consumed: 29, deferred: 50, outstanding: 0 }, "queued", Option.some(0)],
  [{ access: "free", consumed: 30, deferred: 49, outstanding: 99 }, "deferred", Option.some(0)],
  [{ access: "free", consumed: 31, deferred: 50, outstanding: 0 }, "backlog-full", Option.some(0)],
  [{ access: "free", consumed: 0, deferred: 0, outstanding: 100 }, "backlog-full", Option.some(0)],
  [{ access: "pro", consumed: 30, deferred: 50, outstanding: 99 }, "queued", Option.none()],
  [{ access: "pro", consumed: 0, deferred: 0, outstanding: 100 }, "backlog-full", Option.none()],
] as const)("for %o a forwarded email is %s", (counts, status, remaining) => {
  expect(decideForwardedEmailAdmission(counts)).toStrictEqual({ status, remaining });
});

it("reports the forwarded emails that remain without going below zero", () => {
  expect(
    [0, 29, 30, 31].map((consumed) =>
      forwardedEmailAllowanceRemaining({ access: "free", consumed })
    )
  ).toStrictEqual([Option.some(30), Option.some(1), Option.some(0), Option.some(0)]);
  expect(forwardedEmailAllowanceRemaining({ access: "pro", consumed: 0 })).toStrictEqual(
    Option.none()
  );
});

const resume = at("2026-11-01T05:00:00.000Z");

const nextResume = at("2026-12-01T05:00:00.000Z");

const justBefore = at("2026-11-01T04:59:59.999Z");

it.each([
  [{ access: "free", consumed: 29, now: resume }, Activate({ consumesFreeAllowance: true })],
  [{ access: "free", consumed: 30, now: resume }, RemainDeferred({ resumeAt: nextResume })],
  [{ access: "free", consumed: 0, now: justBefore }, RemainDeferred({ resumeAt: resume })],
  [{ access: "pro", consumed: 30, now: justBefore }, Activate({ consumesFreeAllowance: false })],
] as const)("decides whether a deferred email activates (case %#)", (state, decision) => {
  expect(
    decideDeferredForwardedEmailActivation({ ...state, resumeAt: resume, nextResumeAt: nextResume })
  ).toStrictEqual(decision);
});

it("takes the Bogotá calendar month of an instant as its allowance period", () => {
  expect(emailAllowancePeriod(at("2026-09-01T04:59:59Z"))).toStrictEqual({
    from: at("2026-08-01T05:00:00Z"),
    toExclusive: at("2026-09-01T05:00:00Z"),
  });
});

it("describes a provider failure by its reason with an empty path", () => {
  expect(describeForwardedEmailProviderFailure("invalid-provider-response")).toStrictEqual({
    path: "",
    message: "Email retrieval stopped safely: invalid-provider-response.",
  });
});

it.each([
  ["Compra aprobada, señor!", "[TEXT] [TEXT], [TEXT]!"],
  ["de ana.2+x@correo1.banco-2.com.co hoy", "[TEXT] [EMAIL] [TEXT]"],
  ["7ana@9banco.co", "[EMAIL]"],
  ["ana@banco", "[TEXT]@[TEXT]"],
  ["$45.000,50 $ 7 COP45000 cop 12 COP $ 9", "[MONEY] [MONEY] [MONEY] [MONEY] [MONEY]"],
  ["COP  12 COP$12 COP  $  12 €5", "[MONEY] [MONEY] [MONEY] [MONEY]"],
  ["COPxyz 123", "[TEXT] [DIGITS]"],
  ["$!123", "$![DIGITS]"],
  ["*1234 9", "*[DIGITS] [DIGITS]"],
  ["\uE000\uE001 a \uE002\uE003", " [TEXT] "],
])("keeps only the structure of the email candidate %j", (content, structure) => {
  expect(redactEmailCandidate(content)).toBe(structure);
});

it.prop(
  "keeps media charges and deferred email activation within the Bogotá allowance window",
  {
    pro: Schema.Boolean,
    used: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 31 })),
    offset: Schema.Int.check(Schema.isBetween({ minimum: -2, maximum: 2 })),
  },
  ({ pro, used, offset }) => {
    const access = pro ? "pro" : "free";
    const resumeAt = at("2026-08-01T05:00:00Z");
    const nextResumeAt = at("2026-09-01T05:00:00Z");
    const now = at(resumeAt.epochMilliseconds + offset);
    const media = decideMediaAdmission({ access, consumed: used, now });

    const mail = decideDeferredForwardedEmailActivation({
      access,
      consumed: used,
      now,
      resumeAt,
      nextResumeAt,
    });

    expect(media._tag).toBe(pro || used < 2 ? "Admit" : "QuotaExhausted");
    expect(mail._tag).toBe(pro || (offset >= 0 && used < 30) ? "Activate" : "RemainDeferred");
    expect(emailAllowancePeriod(now).toExclusive).toEqual(offset < 0 ? resumeAt : nextResumeAt);
  }
);
