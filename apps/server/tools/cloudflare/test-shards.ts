const isolationSuite = "src/transactions/native-history-channels.adapter.test.ts";

const estimatedSeconds = new Map(
  Object.entries({
    [isolationSuite]: 18.39,
    "src/transactions/transactions.adapter.test.ts": 14.36,
    "src/recurring-plans/user-store.adapter.test.ts": 11.14,
    "src/ingestion/native-platform.adapter.test.ts": 9.28,
    "src/agent/native-turn-lifecycle.adapter.test.ts": 8.21,
    "src/insights/user-store.adapter.test.ts": 7.8,
    "src/connections/native-connections.adapter.test.ts": 7.4,
    "src/subscription/cancellation-journey.adapter.test.ts": 7.01,
    "src/onboarding/onboarding-sequence.adapter.test.ts": 6.93,
    "src/directory/bootstrap.adapter.test.ts": 6.86,
    "src/transactions/user-store.adapter.test.ts": 6.69,
    "src/oauth-agents/native-allowance.adapter.test.ts": 6.65,
    "src/provider-authentication/native-provider.adapter.test.ts": 6.35,
    "src/core-http/browser-admission.adapter.test.ts": 6.34,
    "src/onboarding/whatsapp-connection.adapter.test.ts": 6.3,
    "src/ingestion/native-email.adapter.test.ts": 6.28,
    "src/erasure/erasure.adapter.test.ts": 6.25,
    "src/onboarding/whatsapp-signup.adapter.test.ts": 5.76,
    "src/budgets/budgets.adapter.test.ts": 5.56,
    "src/ingestion/native-document.adapter.test.ts": 5.18,
    "src/maintenance/watchdog.adapter.test.ts": 5.18,
    "src/memory/memory.adapter.test.ts": 5.13,
    "src/categories/keyword-rules.adapter.test.ts": 5.11,
    "src/erasure/native-journey.adapter.test.ts": 5.07,
    "src/browser-login/whatsapp-confirmation.adapter.test.ts": 4.87,
    "src/ingestion/app-file.adapter.test.ts": 4.74,
    "src/maintenance/monitoring-isolation.adapter.test.ts": 4.69,
    "src/provider-authentication/apple.adapter.test.ts": 4.56,
    "src/connections/connection-journeys.adapter.test.ts": 4.47,
    "src/insights/in-process.adapter.test.ts": 4.44,
    "src/agent/native-compaction.adapter.test.ts": 4.42,
    "src/oauth-agents/native-discovery.adapter.test.ts": 4.36,
    "src/email-authentication/native-redemption.adapter.test.ts": 4.27,
    "src/email-authentication/native-login.adapter.test.ts": 4.2,
    "src/recurring/recurring.adapter.test.ts": 4.17,
    "src/onboarding/onboarding-races.adapter.test.ts": 4.07,
    "src/email-authentication/native-replacement.adapter.test.ts": 4.06,
    "src/web-session/web-session.adapter.test.ts": 3.97,
    "src/audit/native-retention.adapter.test.ts": 3.94,
    "src/ingestion/native-statement-retention.adapter.test.ts": 3.9,
    "src/dashboard/user-store.adapter.test.ts": 3.85,
    "src/agent/user-store.adapter.test.ts": 3.78,
    "src/agent/native-whatsapp-provider.adapter.test.ts": 3.72,
    "src/ingestion/native-photo.adapter.test.ts": 3.67,
    "src/tokens/pats.adapter.test.ts": 3.26,
    "src/consent/browser.adapter.test.ts": 3.16,
    "src/canonical-operations/user-store.adapter.test.ts": 3.14,
    "src/recovery/recovery-stores.adapter.test.ts": 3.1,
    "src/provider-authentication/app-login.adapter.test.ts": 2.96,
    "src/provider-authentication/journey.adapter.test.ts": 2.94,
    "src/storage-bootstrap/transaction.adapter.test.ts": 2.79,
    "src/categories/taxonomy.adapter.test.ts": 2.77,
    "src/ingestion/native-sample.adapter.test.ts": 2.64,
    "src/dashboard/stored-view.adapter.test.ts": 2.4,
    "src/subscription/enrollment-journey.adapter.test.ts": 2.37,
    "src/ingestion/automatic-forwarding.adapter.test.ts": 2.35,
    "src/oauth-agents/native-grant.adapter.test.ts": 2.35,
    "src/ingestion/manual-forward-replies.adapter.test.ts": 2.22,
    "src/runtime/sqlite/migrations.adapter.test.ts": 2.19,
    "src/oauth-agents/native-connections.adapter.test.ts": 2.18,
    "src/whatsapp/native-callback.adapter.test.ts": 2.05,
    "src/dashboard/stored-document.adapter.test.ts": 2.02,
    "src/queue/native-recovery.adapter.test.ts": 2.01,
    "src/maintenance/watchdog-traversal.adapter.test.ts": 1.92,
    "src/subscription/cancellation.adapter.test.ts": 1.9,
    "src/subscription/refund-journey.adapter.test.ts": 1.79,
    "src/oauth-agents/native-ingestion-confirmation.adapter.test.ts": 1.72,
    "src/ingestion/native-media.adapter.test.ts": 1.63,
    "src/ingestion/native-review-authority.adapter.test.ts": 1.62,
    "src/subscription/refund.adapter.test.ts": 1.61,
    "src/identity/identity.adapter.test.ts": 1.57,
    "src/documents/document-parsing-limits.adapter.test.ts": 1.55,
    "src/onboarding/provider-linking.adapter.test.ts": 1.49,
    "src/onboarding/whatsapp-link-request.adapter.test.ts": 1.45,
    "src/subscription/enrollment.adapter.test.ts": 1.43,
    "src/subscription/pricing-journey.adapter.test.ts": 0.9,
    "src/subscription/settlement.adapter.test.ts": 0.81,
    "src/bancolombia-authentication/bancolombia-authentication.adapter.test.ts": 0.79,
    "src/ingestion/native-review.adapter.test.ts": 0.77,
    "src/ai/openai-conformance-worker.adapter.test.ts": 0.76,
    "src/subscription/beta-operator.adapter.test.ts": 0.66,
    "src/runtime/sqlite/capacity.adapter.test.ts": 0.56,
    "src/ingestion/native-forwarding.adapter.test.ts": 0.52,
    "src/onboarding/consent-ingress.adapter.test.ts": 0.49,
    "src/queue/queue-dispatch.adapter.test.ts": 0.49,
    "src/ingestion/native-ingestion-batch.adapter.test.ts": 0.48,
    "src/subscription/pricing.adapter.test.ts": 0.47,
    "src/oauth-agents/native-registration.adapter.test.ts": 0.44,
    "src/subscription/pro-grants.adapter.test.ts": 0.38,
    "src/core-http/core-http-runtime.adapter.test.ts": 0.35,
    "src/runtime/telemetry.adapter.test.ts": 0.24,
    "src/runtime/egress-guard.adapter.test.ts": 0.2,
    "src/documents/document-parsing-worker.adapter.test.ts": 0.16,
    "src/recovery/support-recovery.adapter.test.ts": 0.15,
    "src/workers/public-worker.adapter.test.ts": 0.11,
    "src/ingestion/statement-review-budget.adapter.test.ts": 0.1,
    "src/cli-distribution/cli-distribution.adapter.test.ts": 0.09,
    "src/runtime/application-observation/application-observation.adapter.test.ts": 0.08,
    "src/subscription/wompi-event.adapter.test.ts": 0.07,
    "src/documents/document-extraction-worker.adapter.test.ts": 0.06,
    "src/runtime/operational-health/operational-health.adapter.test.ts": 0.06,
    "src/http/request-body.adapter.test.ts": 0.04,
    "src/bancolombia-sandbox/bancolombia-sandbox.adapter.test.ts": 0.03,
    "src/outbound-http/outbound-http-runtime.adapter.test.ts": 0.03,
    "src/anonymous-admission/anonymous-admission.adapter.test.ts": 0.02,
    "src/maintenance/schedule.adapter.test.ts": 0.02,
    "src/transactions/internal/recovery-alarm.adapter.test.ts": 0.02,
    "src/canonical-admission/response-timing.adapter.test.ts": 0.01,
    "src/canonical-admission/upgrade-refusal.adapter.test.ts": 0.01,
    "src/notices/native-notice-channels.adapter.test.ts": 0.01,
    "src/notices/native-notice-journey.adapter.test.ts": 0.01,
    "src/notices/native-notice-review.adapter.test.ts": 0.01,
    "src/notices/native-notice-warnings.adapter.test.ts": 0.01,
    "src/notices/native-notices.adapter.test.ts": 0.01,
    "src/oauth-agents/native-approval.adapter.test.ts": 0.01,
    "src/oauth-agents/native-confirmation-policy.adapter.test.ts": 0.01,
    "src/oauth-agents/native-email-setup.adapter.test.ts": 0.01,
    "src/oauth-agents/native-onboarding.adapter.test.ts": 0.01,
    "src/oauth-agents/native-review-signup.adapter.test.ts": 0.01,
    "src/user-store/recover-user-work.adapter.test.ts": 0.01,
    "tools/cloudflare/test-shards.test.ts": 0.01,
    "src/ingestion/forwarded-email-delivery.adapter.test.ts": 0.01,
    "src/mcp/internal/native-reader.adapter.test.ts": 0.01,
    "src/secret-material/secret-material.adapter.test.ts": 0.01,
    "src/whatsapp/webhook-body.adapter.test.ts": 0.01,
    "src/mcp/native-catalog.adapter.test.ts": 0,
  })
);

export const cloudflareTestShards = ({
  files,
  count,
}: Readonly<{
  files: ReadonlyArray<string>;
  count: number;
}>): ReadonlyArray<ReadonlyArray<string>> => {
  if (!Number.isInteger(count) || count < 1) throw new Error("Shard count must be positive");

  const duration = (file: string): number => estimatedSeconds.get(file.replaceAll("\\", "/")) ?? 1;

  const shards = Array.from({ length: count }, () => {
    const shardFiles: string[] = [];

    return { files: shardFiles, seconds: 0 };
  });

  const ordered = [...files].sort((left, right) => {
    if (left === isolationSuite) return -1;

    if (right === isolationSuite) return 1;
    const difference = duration(right) - duration(left);

    if (difference !== 0) return difference;

    if (left < right) return -1;

    return left > right ? 1 : 0;
  });

  for (const file of ordered) {
    const lightest = shards.reduce((selected, shard) =>
      shard.seconds < selected.seconds ? shard : selected
    );

    lightest.files.push(file);
    lightest.seconds += duration(file);
  }

  return shards.map((shard) => shard.files);
};
