import { expect, it } from "vitest";
import { Option, Schema } from "effect";
import type { CanonicalCapability } from "~/canonical-operations/model.pure";
import {
  OperationAccess,
  OperationAccessCaller,
  OperationAccessDecision,
  type OperationPolicyValue,
  freshWebOrVerifiedWhatsAppHosted,
  freshWebSessionOnly,
  isUserOwnedAgentScoped,
  userOwnedAgentCapability,
  userOwnedAgentScoped,
  userOwnedAgentScopedChildren,
  verifiedWhatsAppHostedOnly,
  webOrHosted,
  webSessionOnly,
} from "./declarations";
import {
  admitsAppCarrier,
  completesHostedTurn,
  decideOperationPolicy,
  isHostedVisible,
} from "./operations";

const { PAT, OAuthAgent, WebSession, HostedAgentSession } = OperationAccessCaller;

const callers = {
  patWithWrite: PAT({ capabilities: ["read", "write"] }),
  patWithoutWrite: PAT({ capabilities: ["read", "dashboard"] }),
  patWithNothing: PAT({ capabilities: [] }),
  oauthWithWrite: OAuthAgent({ capabilities: ["write"] }),
  oauthWithoutWrite: OAuthAgent({ capabilities: ["read", "dashboard"] }),
  freshBrowser: WebSession({ fresh: true, carrier: "browser" }),
  staleBrowser: WebSession({ fresh: false, carrier: "browser" }),
  freshApp: WebSession({ fresh: true, carrier: "app" }),
  staleApp: WebSession({ fresh: false, carrier: "app" }),
  verifiedHosted: HostedAgentSession({ authorityRoot: "verified-whatsapp" }),
  unverifiedHosted: HostedAgentSession({ authorityRoot: "no-verified-whatsapp-authority" }),
};

const policyOf = (
  access: OperationAccess,
  overrides: Partial<OperationPolicyValue> = {}
): OperationPolicyValue => ({
  access,
  requiredTier: "free",
  agentConfirmation: "not-required",
  kind: "mutation",
  webSessionCarriers: "browser-and-app",
  ...overrides,
});

const reasonLetters = {
  user_owned_agent_scope_missing: "S",
  fresh_web_session_required: "F",
  caller_ineligible: "-",
};

const decisions = (policy: OperationPolicyValue): string =>
  Object.values(callers)
    .map((caller) =>
      OperationAccessDecision.$match(decideOperationPolicy(policy, caller), {
        Allowed: () => "A",
        Denied: ({ reason }) => reasonLetters[reason],
      })
    )
    .join(" ");

type Requirement = Readonly<{
  access: OperationAccess;
  published: typeof OperationAccess.Encoded;
  everyCarrier: string;
  browserOnly: string;
  capability: Option.Option<CanonicalCapability>;
}>;

const requirements: ReadonlyArray<Requirement> = [
  {
    access: userOwnedAgentScoped("write"),
    published: {
      type: "user-owned-agent-scoped",
      scope: { evaluation: "operation", capability: "write" },
    },
    everyCarrier: "A S S A S A A A A A A",
    browserOnly: "A S S A S A A - - A A",
    capability: Option.some("write"),
  },
  {
    access: userOwnedAgentScopedChildren,
    published: { type: "user-owned-agent-scoped", scope: { evaluation: "children" } },
    everyCarrier: "A A A A A A A A A A A",
    browserOnly: "A A A A A A A - - A A",
    capability: Option.none(),
  },
  {
    access: freshWebSessionOnly,
    published: { type: "fresh-web-session-only" },
    everyCarrier: "- - - - - A F A F - -",
    browserOnly: "- - - - - A F - - - -",
    capability: Option.none(),
  },
  {
    access: webSessionOnly,
    published: { type: "web-session-only" },
    everyCarrier: "- - - - - A A A A - -",
    browserOnly: "- - - - - A A - - - -",
    capability: Option.none(),
  },
  {
    access: webOrHosted,
    published: { type: "web-or-hosted" },
    everyCarrier: "- - - - - A A A A A A",
    browserOnly: "- - - - - A A - - A A",
    capability: Option.none(),
  },
  {
    access: verifiedWhatsAppHostedOnly,
    published: { type: "verified-whatsapp-hosted-only" },
    everyCarrier: "- - - - - - - - - A -",
    browserOnly: "- - - - - - - - - A -",
    capability: Option.none(),
  },
  {
    access: freshWebOrVerifiedWhatsAppHosted,
    published: { type: "fresh-web-or-verified-whatsapp-hosted" },
    everyCarrier: "- - - - - A F A F A -",
    browserOnly: "- - - - - A F - - A -",
    capability: Option.none(),
  },
];

it("converts every published access to its canonical form and back", () => {
  const accesses = requirements.map(({ access }) => access);
  const published = requirements.map((requirement) => requirement.published);

  expect(published.map((wire) => Schema.decodeSync(OperationAccess)(wire))).toStrictEqual(accesses);
  expect(accesses.map((access) => Schema.encodeSync(OperationAccess)(access))).toStrictEqual(
    published
  );
});

it.each(requirements)(
  "decides $published for every caller and carrier",
  ({ access, published, everyCarrier, browserOnly, capability }) => {
    const appColumn = Object.keys(callers).indexOf("freshApp");
    const browserPolicy = policyOf(access, { webSessionCarriers: "browser" });

    expect(decisions(policyOf(access))).toBe(everyCarrier);
    expect(decisions(browserPolicy)).toBe(browserOnly);
    expect(admitsAppCarrier(policyOf(access))).toBe(everyCarrier.split(" ")[appColumn] === "A");
    expect(admitsAppCarrier(browserPolicy)).toBe(false);
    expect([
      isHostedVisible(access, "verified-whatsapp"),
      isHostedVisible(access, "no-verified-whatsapp-authority"),
    ]).toEqual(
      everyCarrier
        .split(" ")
        .slice(-2)
        .map((letter) => letter === "A")
    );
    expect(isUserOwnedAgentScoped(access)).toBe(published.type === "user-owned-agent-scoped");
    expect(userOwnedAgentCapability(access)).toStrictEqual(capability);
  }
);

it("completes a hosted turn only with a mutation that writes for the User", () => {
  const completing = [
    userOwnedAgentScoped("write"),
    verifiedWhatsAppHostedOnly,
    freshWebOrVerifiedWhatsAppHosted,
  ];

  const continuing = [
    userOwnedAgentScoped("read"),
    userOwnedAgentScopedChildren,
    freshWebSessionOnly,
  ];

  const completes = (access: OperationAccess): boolean => completesHostedTurn(policyOf(access));

  expect(completing.map(completes)).toEqual([true, true, true]);
  expect(continuing.map(completes)).toEqual([false, false, false]);
  expect(
    completing.map((access) => completesHostedTurn(policyOf(access, { kind: "query" })))
  ).toEqual([false, false, false]);
});
