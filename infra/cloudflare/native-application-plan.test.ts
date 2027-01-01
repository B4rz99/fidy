import * as Cloudflare from "@alchemy.run/cloudflare";
import { NoticeTemplateConfiguration } from "@fidy/server/whatsapp-contract";
import { layer } from "@effect/vitest";
import * as Alchemy from "alchemy";
import { Context, Effect, Layer, Schema } from "effect";
import { expect } from "vitest";
import { nativeApplication } from "./native-application";
import {
  type PlannedStack,
  accountId,
  oneTimePin,
  planStack,
  release,
  stackServices,
} from "./planned-stack.test-fixture";
import { nativeStack } from "./storage-installation";

const { ProviderLinkReminder, GmailForwardingVerified } = NoticeTemplateConfiguration.fields;

const environment = {
  ...release,
  OPENAI_API_KEY: "openai",
  KAPSO_API_KEY: "kapso",
  KAPSO_WEBHOOK_SECRET: "kapso-webhook",
  RESEND_API_KEY: "resend",
  GOOGLE_CLIENT_ID: "google-client",
  GOOGLE_CLIENT_SECRET: "google-secret",
  MICROSOFT_CLIENT_ID: "microsoft-client",
  MICROSOFT_CLIENT_SECRET: "microsoft-secret",
  WOMPI_ENVIRONMENT: "production",
  WOMPI_PUBLIC_KEY: "wompi-public",
  WOMPI_PRIVATE_KEY: "wompi-private",
  WOMPI_INTEGRITY_SECRET: "wompi-integrity",
  WOMPI_EVENT_SECRET: "wompi-event",
  WHATSAPP_BUSINESS_PORTFOLIO_ID: "portfolio",
  PAT_ADMISSION_KEY: "admission",
  HOSTED_AI_MODEL: "gpt-6-luna",
  CLOUDFLARE_ACCESS_ISSUER: "https://fidy.cloudflareaccess.com",
  RECOVERY_OPERATOR_EMAIL: "operator@fidyapp.com",
  SAMPLE_REVIEWER_EMAIL: "obarboza@fidyapp.com",
  BETA_PRO_OPERATOR_EMAIL: "obarboza@fidyapp.com",
  NOTICE_TEMPLATES_JSON: Schema.encodeSync(Schema.fromJsonString(NoticeTemplateConfiguration))({
    ProviderLinkReminder: {
      name: "reminder",
      language: "es",
      approval: "approved",
      body: ProviderLinkReminder.fields.body.literal,
    },
    GmailForwardingVerified: {
      name: "verified",
      language: "es",
      approval: "approved",
      body: GmailForwardingVerified.fields.body.literal,
    },
    OAuthConnectionExpiring: {
      name: "fidy_oauth_connection_expiring",
      language: "es",
      approval: "approved",
      body: "La conexión de tu agente con Fidy está por vencer. Para reconectarlo, inicia una nueva conexión desde tu agente con https://api.fidyapp.com/mcp.",
    },
    TrialPeriodEnding: {
      name: "fidy_trial_period_ending",
      language: "es",
      approval: "approved",
      body: "Tu periodo de prueba de Fidy termina mañana. Para conservar Pro, suscríbete en https://app.fidyapp.com/upgrade.",
    },
    CaptureNeedsReview: {
      name: "fidy_capture_needs_review",
      language: "es",
      approval: "approved",
      body: "Recibí un correo de tu banco por reenvío automático, pero no pude registrarlo con certeza, así que lo dejé en Por revisar. Escríbeme «¿Qué tengo por revisar?» y lo completamos aquí.",
    },
  }),
};

const stack = Alchemy.Stack(
  nativeStack,
  { providers: Cloudflare.providers(), state: Alchemy.inMemoryState() },
  nativeApplication
);

class ProductionPlan extends Context.Service<ProductionPlan, PlannedStack>()(
  "@fidy/cloudflare-infra/native-application-plan.test/ProductionPlan"
) {
  static readonly layer = Layer.effect(
    ProductionPlan,
    planStack(stack, { stage: "production", environment })
  ).pipe(Layer.provide(stackServices));
}

const bindings = (plan: PlannedStack, id: string): ReadonlyArray<Schema.Json> =>
  plan.resources.filter((resource) => resource.id === id).flatMap((resource) => resource.bindings);

const text = (name: string, value: string): Schema.JsonObject => ({
  type: "plain_text",
  name,
  text: value,
});

const observability = {
  enabled: true,
  headSamplingRate: 1,
  redactQueryString: true,
  issues: { enabled: true },
  logs: { enabled: true, headSamplingRate: 1, invocationLogs: false, persist: true },
};

layer(ProductionPlan.layer)("planned Production application", (it) => {
  it.effect("aborts incomplete markers after one day without expiring completed objects", () =>
    Effect.gen(function* () {
      const buckets = (yield* ProductionPlan).props("Cloudflare.R2.Bucket");

      for (const id of [
        "StatementStagingBucket",
        "ApprovedIngestSamples",
        "ForwardedEmailBucket",
      ]) {
        expect(buckets[id]).toHaveProperty("lifecycleRules", [
          {
            id: "abort-incomplete-markers",
            enabled: true,
            prefix: "",
            abortMultipartUploadsTransition: { condition: { type: "Age", maxAge: 86_400 } },
          },
        ]);
      }
    })
  );

  it.effect("puts each operator path behind its own one-time PIN Access application", () =>
    Effect.gen(function* () {
      const plan = yield* ProductionPlan;

      const access = (path: string, include: Schema.Json): Schema.JsonObject => ({
        type: "self_hosted",
        domain: `api.fidyapp.com${path}`,
        destinations: [{ type: "public", uri: `api.fidyapp.com${path}` }],
        allowedIdps: [oneTimePin],
        autoRedirectToIdentity: true,
        policies: [{ decision: "allow", include: [include] }],
      });

      const owner = { email: { email: "obarboza@fidyapp.com" } };
      const applications = plan.props("Cloudflare.Access.Application");

      expect(Object.keys(applications)).toHaveLength(4);
      expect(applications).toMatchObject({
        SupportRecoveryAccess: access("/internal/support-recovery", {
          group: "RecoveryOperators.groupId",
        }),
        TitularErasureAccess: access("/internal/titular-erasure", owner),
        IngestSampleReviewAccess: access("/internal/sample-review", owner),
        BetaProAccess: access("/internal/beta-pro", owner),
      });
      expect(plan.props("Cloudflare.Access.Group")).toMatchObject({
        RecoveryOperators: { include: [{ email: { email: "operator@fidyapp.com" } }] },
      });
      expect(plan.props("Cloudflare.Access.IdentityProvider")).toEqual({});
      expect(plan.requests).toContain(
        `GET /client/v4/accounts/${accountId}/access/identity_providers`
      );
      expect(plan.requests.filter((request) => !request.startsWith("GET "))).toEqual([]);
      expect(bindings(plan, "Core")).toEqual(
        expect.arrayContaining([
          text("CLOUDFLARE_ACCESS_AUDIENCE", "SupportRecoveryAccess.aud"),
          text("ERASURE_SUPPORT_AUDIENCE", "TitularErasureAccess.aud"),
          text("SAMPLE_REVIEW_AUDIENCE", "IngestSampleReviewAccess.aud"),
          text("BETA_PRO_AUDIENCE", "BetaProAccess.aud"),
        ])
      );
    })
  );

  it.effect("exposes only the ingress and the web application on their own hosts", () =>
    Effect.gen(function* () {
      const plan = yield* ProductionPlan;
      const workers = plan.props("Cloudflare.Worker");
      const worker = { workersDev: false, observability };

      expect(Object.keys(workers)).toHaveLength(4);
      expect(workers).toMatchObject({
        Core: worker,
        Ingress: { ...worker, domain: "api.fidyapp.com" },
        Web: { ...worker, domain: "app.fidyapp.com" },
        ForwardedEmail: worker,
      });
      expect(workers).not.toHaveProperty("Core.domain");
      expect(workers).not.toHaveProperty("ForwardedEmail.domain");
      expect(plan.resources.filter(({ id }) => /release-?smoke/iu.test(id))).toEqual([]);
      expect(bindings(plan, "Core")).toEqual(
        expect.arrayContaining([
          text("BROWSER_ORIGIN", "https://app.fidyapp.com"),
          text("GOOGLE_CLIENT_ID", "google-client"),
          text("GOOGLE_REDIRECT_URI", "https://api.fidyapp.com/providers/google/callback"),
          text("MICROSOFT_CLIENT_ID", "microsoft-client"),
          text("MICROSOFT_REDIRECT_URI", "https://api.fidyapp.com/providers/microsoft/callback"),
          text("APPLE_REDIRECT_URI", "https://api.fidyapp.com/providers/apple/callback"),
          text("RELEASE_GIT_SHA", release.RELEASE_GIT_SHA),
          text("CONTRACT_DIGEST", release.CONTRACT_DIGEST),
        ])
      );
      expect(bindings(plan, "Ingress")).toEqual(
        expect.arrayContaining([
          { type: "service", name: "CORE", service: "Core.workerName" },
          text("BROWSER_ORIGIN", "https://app.fidyapp.com"),
          text("LOCAL_CANONICAL_READ_BEARER", ""),
        ])
      );
    })
  );

  it.effect("sends every address of the forwarding zone to the ForwardedEmail Worker", () =>
    Effect.gen(function* () {
      const plan = yield* ProductionPlan;

      const mail = plan.resources.filter(({ type }) => /^Cloudflare\.(?:Zone|Email)\./u.test(type));

      expect(mail.map(({ type, props }) => ({ type, props }))).toEqual([
        { type: "Cloudflare.Zone.Zone", props: { name: "fidymail.com" } },
        { type: "Cloudflare.Email.Routing", props: { zone: "ForwardingZone.zoneId" } },
        {
          type: "Cloudflare.Email.CatchAll",
          props: {
            zone: "ForwardingRouting.zoneId",
            name: "Fidy Forwarding addresses",
            actions: [{ type: "worker", value: ["ForwardedEmail.workerName"] }],
          },
        },
      ]);
    })
  );

  it.effect("runs every queue consumer in Core on its own queue with the shared dead letters", () =>
    Effect.gen(function* () {
      const plan = yield* ProductionPlan;

      const consumer = (queue: string, batchSize: number): Schema.JsonObject => ({
        queueId: `${queue}.queueId`,
        scriptName: "Core.workerName",
        deadLetterQueue: "AsyncDeadLetters.queueName",
        settings: { batchSize, maxRetries: 3, maxWaitTimeMs: 0 },
      });

      const queue = (name: string, id: string): Schema.JsonObject => ({
        type: "queue",
        name,
        queueName: `${id}.queueName`,
        queueId: `${id}.queueId`,
      });

      expect(plan.props("Cloudflare.Queues.Consumer")).toEqual({
        OperationalCanaryConsumer: consumer("OperationalCanaryQueue", 1),
        ForwardedEmailConsumer: consumer("ForwardedEmailQueue", 10),
        ConnectionSynchronizationConsumer: consumer("ConnectionSynchronizationQueue", 10),
        StatementExtractionConsumer: consumer("StatementExtractionQueue", 10),
        BillingCollectionConsumer: consumer("BillingCollectionQueue", 10),
        BrowserPairingEmailConsumer: consumer("BrowserPairingEmailQueue", 10),
        WeeklyDeliveryConsumer: consumer("WeeklyDeliveryQueue", 10),
        HostedWhatsAppConsumer: consumer("HostedWhatsAppQueue", 10),
      });
      expect(bindings(plan, "Core")).toEqual(
        expect.arrayContaining([
          queue("ASYNC_DEAD_LETTERS", "AsyncDeadLetters"),
          queue("FORWARDED_EMAIL_QUEUE", "ForwardedEmailQueue"),
          queue("CONNECTION_SYNCHRONIZATION_QUEUE", "ConnectionSynchronizationQueue"),
          queue("STATEMENT_EXTRACTION_QUEUE", "StatementExtractionQueue"),
          queue("OPERATIONAL_CANARY_QUEUE", "OperationalCanaryQueue"),
          queue("BILLING_COLLECTION_QUEUE", "BillingCollectionQueue"),
          queue("HOSTED_WHATSAPP_QUEUE", "HostedWhatsAppQueue"),
          queue("WEEKLY_DELIVERY_QUEUE", "WeeklyDeliveryQueue"),
          queue("BROWSER_PAIRING_EMAIL_QUEUE", "BrowserPairingEmailQueue"),
          text("CONNECTION_SYNCHRONIZATION_QUEUE_NAME", "ConnectionSynchronizationQueue.queueName"),
          text("OPERATIONAL_CANARY_QUEUE_NAME", "OperationalCanaryQueue.queueName"),
        ])
      );
    })
  );
});
