import { describe, expect, it } from "@effect/vitest";
import { Option, Schema } from "effect";
import { UserId } from "~/identity/model.pure";
import {
  dailyTurnsSpentText,
  decideHostedAdmission,
  shouldCompactConversation,
  terminalPrefixCursor,
} from "./decisions.pure";
import {
  HostedAdmissionDecision,
  type HostedAdmissionRequest,
  type HostedAdmissionState,
  HostedAgentSessionConsentBasis,
  HostedAgentSessionId,
} from "./model.pure";

type RetainedSession = Option.Option.Value<HostedAdmissionState["session"]>;

type Case = readonly [label: string, request: HostedAdmissionRequest];

const openedAt = 1_000_000;

const fifteenMinutes = 900_000;

const userId = UserId.make("05e20000-0000-4000-8000-000000000001");

const otherUserId = UserId.make("05e20000-0000-4000-8000-000000000002");

const sessionId = HostedAgentSessionId.make("5e550000-0000-4000-8000-000000000003");

const consent = (revision: string): HostedAgentSessionConsentBasis =>
  Schema.decodeSync(HostedAgentSessionConsentBasis)({
    grantId: "c0150000-0000-4000-8000-000000000004",
    disclosureRevision: revision,
    disclosureSha256: "a".repeat(64),
    policyRevision: revision,
    policySha256: "b".repeat(64),
  });

const currentConsent = consent("current");

const retained = (
  overrides: Partial<RetainedSession> = {}
): Pick<HostedAdmissionState, "session"> => ({
  session: Option.some({
    id: sessionId,
    userId,
    consentBasis: consent("accepted-before"),
    startedAtMs: openedAt,
    lastActivityAtMs: Option.none(),
    status: "active",
    ...overrides,
  }),
});

const request = (
  nowMs: number,
  state: Partial<HostedAdmissionState> = {},
  overrides: Partial<HostedAdmissionRequest> = {}
): HostedAdmissionRequest => ({
  userId,
  nowMs,
  currentConsent: Option.some(currentConsent),
  revoked: false,
  state: { session: Option.none(), pendingStartedAtMs: Option.none(), ...state },
  ...overrides,
});

const expectDecision = (
  cases: ReadonlyArray<Case>,
  decision: ReturnType<typeof decideHostedAdmission>
): void => {
  expect(cases.map(([label, input]) => [label, decideHostedAdmission(input)])).toEqual(
    cases.map(([label]) => [label, decision])
  );
};

const activeAt = (instant: number): Pick<HostedAdmissionState, "session"> =>
  retained({ lastActivityAtMs: Option.some(instant) });

const invalidState = HostedAdmissionDecision.Refused({ reason: "InvalidState" });

describe("hosted admission", () => {
  it("continues an active Hosted Agent Session until 15 minutes pass without activity", () => {
    const activity = openedAt + 5_000;

    expectDecision(
      [
        ["just before the limit", request(activity + fifteenMinutes - 1, activeAt(activity))],
        ["no activity since opening", request(openedAt + fifteenMinutes - 1, retained())],
        ["activity at the opening", request(openedAt + 1, activeAt(openedAt))],
        ["activity now", request(activity, activeAt(activity))],
        ["opened now", request(openedAt, retained())],
      ],
      HostedAdmissionDecision.ContinueSession({ sessionId })
    );
  });

  it("begins a Hosted Agent Session with the current Consent basis when none can continue", () => {
    const activity = openedAt + 5_000;

    expectDecision(
      [
        ["15 minutes after activity", request(activity + fifteenMinutes, activeAt(activity))],
        ["15 minutes after opening", request(openedAt + fifteenMinutes, retained())],
        ["no retained Session", request(openedAt)],
        ["instant zero", request(0)],
        [
          "idle-ended Session with recent activity",
          request(
            activity + 1,
            retained({ status: "idle-ended", lastActivityAtMs: Option.some(activity) })
          ),
        ],
      ],
      HostedAdmissionDecision.BeginSession({ consentBasis: currentConsent })
    );
  });

  it("requires current Consent", () => {
    const now = openedAt + 1;
    const pendingStartedAtMs = Option.some(openedAt);

    expectDecision(
      [
        ["revoked", request(now, retained(), { revoked: true })],
        ["absent", request(now, retained(), { currentConsent: Option.none() })],
        ["revoked without a Session", request(now, {}, { revoked: true })],
        [
          "revoked with a Pending Turn",
          request(now, { ...retained(), pendingStartedAtMs }, { revoked: true }),
        ],
      ],
      HostedAdmissionDecision.Refused({ reason: "ConsentRequired" })
    );
  });

  it("recovers a Pending Turn before admitting another", () => {
    const now = openedAt + fifteenMinutes;

    expectDecision(
      [openedAt, openedAt + 1, now].map((instant) => [
        `Pending since ${instant}`,
        request(now, { ...retained(), pendingStartedAtMs: Option.some(instant) }),
      ]),
      HostedAdmissionDecision.RecoverPending()
    );
  });

  it("refuses a clock that is not a non-negative safe integer", () => {
    const clocks = [-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1];

    expectDecision(
      clocks.flatMap((nowMs): ReadonlyArray<Case> => [
        [`${nowMs} without a Session`, request(nowMs)],
        [`${nowMs} with a Session`, request(nowMs, retained({ startedAtMs: -10 }))],
      ]),
      invalidState
    );
  });

  it("refuses retained state that contradicts the User or the clock", () => {
    const now = openedAt + 10;

    const pendingAt = (instant: number): HostedAdmissionState => ({
      ...retained(),
      pendingStartedAtMs: Option.some(instant),
    });

    expectDecision(
      [
        ["another User's Session", request(now, retained({ userId: otherUserId }))],
        ["Pending without a Session", request(now, { pendingStartedAtMs: Option.some(openedAt) })],
        ["activity before the opening", request(now, activeAt(openedAt - 1))],
        ["activity after now", request(now, activeAt(now + 1))],
        ["Pending before the opening", request(now, pendingAt(openedAt - 1))],
        ["Pending after now", request(now, pendingAt(now + 1))],
        ["opening after now", request(openedAt - 1, retained())],
        ["opening after now with activity", request(openedAt - 1, activeAt(openedAt))],
      ],
      invalidState
    );
  });
});

it("names the day's limit and when it restarts, from any hour in Bogotá", () => {
  const resetsAt = Date.parse("2026-12-31T00:00:00Z");

  const told = (tier: "free" | "pro", bogota: string): string =>
    dailyTurnsSpentText({ tier, resetsAt, now: Date.parse(`2026-12-${bogota}-05:00`) });

  const free =
    "Ya usaste tus 10 mensajes de hoy. Escríbeme otra vez después de las 7 p. m. o pasa a Pro.";

  expect(told("free", "30T00:00:00")).toBe(free);
  expect(told("free", "30T18:59:59")).toBe(free);
  expect(told("free", "29T23:59:59")).toBe(
    "Ya usaste tus 10 mensajes de hoy. Escríbeme otra vez mañana después de las 7 p. m. o pasa a Pro."
  );
  expect(told("pro", "30T09:00:00")).toBe(
    "Ya usaste tus 50 mensajes de hoy. Escríbeme otra vez después de las 7 p. m."
  );
  expect(told("pro", "29T19:00:00")).toBe(
    "Ya usaste tus 50 mensajes de hoy. Escríbeme otra vez mañana después de las 7 p. m."
  );
});

describe("Compaction", () => {
  it("triggers at 80 entries or 100,000 tokens, each alone", () => {
    expect(shouldCompactConversation({ entryCount: 80, tokenCount: 0 })).toBe(true);
    expect(shouldCompactConversation({ entryCount: 0, tokenCount: 100_000 })).toBe(true);
    expect(shouldCompactConversation({ entryCount: 79, tokenCount: 99_999 })).toBe(false);
  });

  it("ends the terminal prefix at the last entry before the first Pending Turn", () => {
    const pending = { sequence: 12, status: "pending" } as const;
    const completed = { sequence: 0, status: "completed" } as const;
    const failed = { sequence: 7, status: "failed" } as const;
    const interrupted = { sequence: 20, status: "interrupted" } as const;

    expect(terminalPrefixCursor([])).toEqual(Option.none());
    expect(terminalPrefixCursor([pending, interrupted])).toEqual(Option.none());
    expect(terminalPrefixCursor([completed, pending])).toEqual(Option.some(0));
    expect(
      terminalPrefixCursor([completed, failed, pending, interrupted, { ...pending, sequence: 21 }])
    ).toEqual(Option.some(7));
    expect(terminalPrefixCursor([completed, failed, interrupted])).toEqual(Option.some(20));
  });
});
