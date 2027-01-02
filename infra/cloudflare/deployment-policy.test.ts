import { operationCatalog } from "@fidy/server/canonical-catalog";
import { Result } from "effect";
import { describe, expect, it } from "vitest";
import { productionTopology } from "../../apps/server/src/runtime/runtime-contract";
import {
  InvalidDeploymentConfiguration,
  resolveDeploymentConfiguration,
  resolveStateBackend,
} from "./deployment-configuration";
import { edgeSecurityPolicy } from "./edge-security";

describe("deployment configuration", () => {
  const release = { gitRevision: "1a".repeat(20), contractDigest: "2b".repeat(32) };

  const production = { development: false, stage: "production", ...release };

  it("keeps development state local, Production state in Cloudflare and other state in memory", () => {
    expect(
      [
        { development: true, stage: "production" },
        { development: false, stage: "production" },
        { development: false, stage: "preview" },
      ].map(resolveStateBackend)
    ).toEqual(["local", "cloudflare", "memory"]);
  });

  it("releases exactly the given Production identity and a zero placeholder in development", () => {
    expect(resolveDeploymentConfiguration(production)).toEqual(Result.succeed(release));
    expect(
      resolveDeploymentConfiguration({ ...production, development: true, stage: "local" })
    ).toEqual(Result.succeed({ gitRevision: "0".repeat(40), contractDigest: "0".repeat(64) }));
  });

  it.each([
    ["unsupported_remote_stage", { stage: "preview" }],
    ["invalid_release_metadata", { gitRevision: "" }],
    ["invalid_release_metadata", { gitRevision: "0".repeat(40) }],
    ["invalid_release_metadata", { gitRevision: `${release.gitRevision}a` }],
    ["invalid_release_metadata", { contractDigest: "" }],
    ["invalid_release_metadata", { contractDigest: "0".repeat(64) }],
    ["invalid_release_metadata", { contractDigest: release.contractDigest.slice(1) }],
  ] as const)("refuses a release with %s for %o", (reason, change) => {
    const resolved = resolveDeploymentConfiguration({ ...production, ...change });

    expect(Result.isFailure(resolved) && resolved.failure).toStrictEqual(
      new InvalidDeploymentConfiguration({ reason })
    );
  });
});

const { customFirewall, httpDdos, managedFirewall, rateLimits } = edgeSecurityPolicy.rulesets;

const quoted = (expression: string): ReadonlyArray<string> =>
  Array.from(expression.matchAll(/"([^"]*)"/gu), ([, value]) => value ?? "");

const words = (text: string): ReadonlyArray<string> => text.trim().split(/\s+/u);

describe("edge policy", () => {
  it("gives every public host its own Worker and keeps Core without one", () => {
    expect(productionTopology).toEqual({
      docs: { hostname: "docs.fidyapp.com" },
      core: { localPort: 8788, workersDev: false },
      ingress: {
        coreBinding: "CORE",
        hostname: "api.fidyapp.com",
        localPort: 8787,
        workersDev: false,
      },
      site: {
        hostname: "fidyapp.com",
        localPort: 4321,
        workerName: "fidy-site",
        workersDev: false,
      },
      web: { hostname: "app.fidyapp.com", localPort: 5173, redirects: [], workersDev: false },
    });
  });

  it("covers the four ruleset phases, with managed and DDoS protection for every request", () => {
    const execute = { action: "execute", enabled: true, expression: "true" };

    expect([customFirewall.phase, httpDdos.phase, managedFirewall.phase, rateLimits.phase]).toEqual(
      ["http_request_firewall_custom", "ddos_l7", "http_request_firewall_managed", "http_ratelimit"]
    );
    expect(
      [managedFirewall.rules, httpDdos.rules]
        .flat()
        .map(({ action, enabled, expression, actionParameters }) => ({
          action,
          enabled,
          expression,
          actionParameters,
        }))
    ).toStrictEqual([
      { ...execute, actionParameters: { id: "77454fe2d30c4220b5701f6fdfb893ba" } },
      {
        ...execute,
        actionParameters: {
          id: "4d21379b4f9f4bb088e0729962c8b3cf",
          overrides: { action: "block", sensitivityLevel: "default" },
        },
      },
    ]);
  });

  it("blocks foreign hosts and methods and exempts only the API and public reads", () => {
    const [api, hosts, methods, marketing, docs, ...others] = customFirewall.rules;
    const signatures = { products: ["bic", "uaBlock"] };

    expect(others).toEqual([]);
    expect(api).toMatchObject({
      action: "skip",
      enabled: true,
      actionParameters: {
        phases: ["http_request_sbfm"],
        products: ["bic", "hot", "securityLevel", "uaBlock", "zoneLockdown"],
      },
      expression: '(http.host eq "api.fidyapp.com")',
    });
    expect(hosts).toMatchObject({
      action: "block",
      enabled: true,
      expression:
        'not http.host in {"docs.fidyapp.com" "fidyapp.com" "app.fidyapp.com" "api.fidyapp.com"}',
    });
    expect(methods).toMatchObject({
      action: "block",
      enabled: true,
      expression:
        '(http.host eq "api.fidyapp.com" and not (http.request.method in {"GET" "POST" "OPTIONS" "DELETE" "PUT" "PATCH"}))',
    });
    expect(docs).toMatchObject({
      action: "skip",
      enabled: true,
      expression: '(http.host eq "docs.fidyapp.com" and http.request.method in {"GET" "HEAD"})',
    });
    expect(marketing).toMatchObject({ action: "skip", enabled: true });
    expect([marketing?.actionParameters, docs?.actionParameters]).toStrictEqual([
      signatures,
      signatures,
    ]);

    const [scope = "", paths = ""] = (marketing?.expression ?? "").split(
      "http.request.uri.path in "
    );

    const pages = words(`
      politica terminos cookies about contact privacy docs
      funciones/transacciones funciones/presupuestos funciones/asistente
      funciones/tablero funciones/insights funciones/agentes
    `);

    expect(scope).toBe(
      '(http.host in {"fidyapp.com" "app.fidyapp.com"} and http.request.method in {"GET" "HEAD"} and '
    );
    expect(paths).toMatch(/^\{[^}]+\}\)$/u);
    expect(quoted(paths).toSorted()).toEqual(
      [
        ...["", ...pages].map((page) => `/${page}`),
        ...[...pages, "index", "404"].map((page) => `/${page}.md`),
        ...words(
          "/robots.txt /llms.txt /sitemap-index.xml /sitemap-0.xml /install.sh /install.ps1"
        ),
      ].toSorted()
    );
  });

  it("limits every public API path by source address whatever the host", () => {
    const [rule, ...others] = rateLimits.rules;
    const expression = rule?.expression ?? "";
    const exact = quoted(expression.slice(0, expression.indexOf("}")));
    const prefixes = quoted(expression.slice(expression.indexOf("}")));

    const limited = (path: string): boolean =>
      exact.includes(path) || prefixes.some((prefix) => path.startsWith(prefix));

    const providers = ["google", "microsoft", "apple"].flatMap((provider) => [
      `/web/providers/${provider}/start`,
      `/web/providers/${provider}/status`,
      `/web/providers/${provider}/complete`,
      `/providers/${provider}/callback`,
    ]);

    const operations = operationCatalog.operations.map(({ route }) =>
      route.replaceAll(/:\w+/gu, "1f")
    );

    expect(others).toEqual([]);
    expect(rule).toMatchObject({
      action: "block",
      enabled: true,
      ratelimit: {
        characteristics: ["cf.colo.id", "ip.src"],
        mitigationTimeout: 10,
        period: 10,
        requestsPerPeriod: 60,
      },
    });
    expect(expression).toMatch(
      /^http\.request\.uri\.path in \{[^}]+\}(?: or starts_with\(http\.request\.uri\.path, "[^"]+"\))+$/u
    );
    expect(operations).toContain("/budgets/1f");
    expect(
      Object.values(edgeSecurityPolicy.reservedIngress.httpCallbacks).map(({ path }) => path)
    ).toEqual(["/providers/kapso/callback", "/providers/wompi/billing-events"]);
    expect(
      [
        ...operations,
        ...providers,
        ...words(`
          /web/providers/disclosure /providers/kapso/callback /providers/wompi/billing-events
          /web/session/binding /web/session/logout /web/pairings /web/pairings/redeem
          /web/hosted-turns /web/hosted-turns/delivery /web/hosted-turns/progress
          /web/hosted-turns/conversations /web/hosted-turns/conversation
          /web/hosted-turns/conversation/forget
          /web/consent /web/consent/authorization /web/consent/renew /web/consent/withdraw
          /web/privacy/transactions /web/privacy/erasure /web/user
          /web/connections/review /web/connections/begin
          /web/email/authentication/start /web/email/authentication/complete
          /oauth/register /oauth/authorize /oauth/token
          /web/oauth/review /web/oauth/cancel /web/oauth/connect /web/oauth/connections
          /web/oauth/revoke /web/oauth/revoke-all
          /internal/support-recovery /internal/sample-review /internal/beta-pro
          /internal/titular-erasure /internal/support/prices
          /internal/support/billing-refunds /internal/support/billing-refunds/1f
          /.well-known/oauth-protected-resource/mcp /.well-known/oauth-authorization-server
          /email/replacement /web/email/replacement/verify
          /mcp /health /cli/latest.txt /pat-pairings /pat-pairings/claim
          /ingestion/statements/bytes /ingestion/files/1f
          /web/subscription/billing-attempts/1f /web/subscription/payment-enrollments/1f
        `),
      ].filter((path) => !limited(path))
    ).toEqual([]);
    expect(exact).toEqual(
      expect.arrayContaining(
        ["availability", "prepare", "submit"].map(
          (path) => `/web/subscription/payment-enrollments/${path}`
        )
      )
    );
    expect(
      ["/", "/unknown", "/healthz", "/web", "/budgetsx", "/ingestion/files"].filter(limited)
    ).toEqual([]);
  });
});
