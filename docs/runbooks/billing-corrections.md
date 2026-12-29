# Billing corrections (Sandbox)

Implements the development slice of [#225](https://github.com/B4rz99/fidy/issues/225)
under ADR 0034. This is **not production refund approval**. No production correction can be
accepted or executed by this implementation, even if the operator has refund permission.

## Enable protected Sandbox support

- Verify the installed User schema and release identity through the [release procedure](../operations/production-releases.md).
- Use `WOMPI_ENVIRONMENT=sandbox` and the merchant's `prv_test_…` private key.
- Configure a **separate Cloudflare Access application** for
  `/internal/support/billing-refunds` and its per-attempt subpaths. Its allow policy grants refund permission
  only to authorized human support operators. Configure its audience as `BILLING_SUPPORT_AUDIENCE`.
- The team issuer is `CLOUDFLARE_ACCESS_ISSUER`. The refund audience must differ from the existing
  `CLOUDFLARE_ACCESS_AUDIENCE` used for support recovery. Missing or shared audiences fail closed.
- Access must protect the public support paths. Core independently verifies the assertion signature,
  issuer, audience, expiry and attributable human subject. Service-token assertions are refused.
- The public Worker forwards only the assertion and content type. Browser cookies, PATs, hosted agents
  and MCP do not grant refund authority. Do not add this mutation to the canonical operation catalog.

The Alchemy composition binds `BillingRefundWorkflowV1` and reuses the private billing Queue.
Scheduled dispatch recovers an accepted intent even when no immediate publication happens.
Configuring the support audience grants permission; it does not bypass the Sandbox-only money gate.
No deployment or merchant mutation is needed for the synthetic test suite.

## Initiate and observe

`POST /internal/support/billing-refunds`, with `Content-Type: application/json` and a valid
`Cf-Access-Jwt-Assertion` for the refund application:

```json
{
  "userId": "10000000-0000-4000-8000-000000000001",
  "billingAttemptId": "40000000-0000-4000-8000-000000000001",
  "requestId": "50000000-0000-4000-8000-000000000001",
  "intent": { "kind": "refund", "money": { "amount": "4000", "currency": "COP" } },
  "reason": "user-request"
}
```

Other reasons are `duplicate-collection` and `service-error`. For a whole card-transaction void,
replace the intent with `{ "kind": "card-void" }`; Fidy derives its exact Money from the original
charge. This never disables a payment source.

Acceptance returns HTTP 202 with a pending RefundAttempt, before any provider mutation. Keep the
same request identity for transport retries. Identical canonical input returns the existing attempt;
changed Money, kind, reason or BillingAttempt conflicts. Never issue a new identity to work around
an uncertain submission.

Read with `GET /internal/support/billing-refunds/{userId}/{refundAttemptId}` under the same permission.
Views expose Fidy identities, Money, reason, policy, lifecycle and UTC times, not provider ids,
payment-source details, private keys, assertions or arbitrary support notes.

Pending attempts include a `recovery` field based on the durable submission claim and check count.
It describes the recovery path even if a crash left `progress` at `verifying`. It never authorizes
a POST, proves that Wompi received the request or establishes the financial outcome.

| Recovery                     | Operator action                                                                       |
| ---------------------------- | ------------------------------------------------------------------------------------- |
| `unclaimed`                  | Inspect dispatch and erasure status. An erasure fence can prevent initial submission. |
| `provider-evidence-required` | Keep the reservation. No verified Refund V2 lookup is available. Do not resubmit.     |
| `automatic-void-checks`      | Check the workflow and wait for the remaining scheduled transaction reads.            |
| `operator-void-check`        | Follow the audited recheck procedure below. Cooldown and authorization still apply.   |

## Lifecycle and policy

| Observation                                                     | Correction                | Access and renewals                                                    |
| --------------------------------------------------------------- | ------------------------- | ---------------------------------------------------------------------- |
| Accepted, not submitted                                         | Pending / queued          | Unchanged; Money reserved                                              |
| Claimed, verification in progress                               | Pending / verifying       | Unchanged; Money reserved                                              |
| Lost response, ERROR, PENDING, malformed or uncorrelated result | Pending / outcome-unknown | Unchanged; reservation retained                                        |
| Correlated documented Sandbox DECLINED or CANCELLED             | Failed                    | Unchanged; reservation released                                        |
| Correlated APPROVED refund or verified VOIDED card transaction  | Succeeded                 | End this paid period's access at verification and stop future renewals |

The policy is `refund-ends-paid-period-v1`. Both full and partial refunds end the refunded period's
paid-Pro access immediately on verified success. The whole-card-void correction uses the same
consequence provisionally in Sandbox; its production access/renewal policy still needs explicit
confirmation. There is no automatic proration: support chooses positive exact Money explicitly.
Newer unrelated paid periods and an independently active original TrialPeriod still grant access.
Original successful BillingAttempts, Price snapshots and purchased-period intervals remain unchanged.
Historical attempt views retain their original period end; current standing and protected Pro checks
use the separate access adjustment. Renewal stops remove due intents and prevent late charge
settlement from recreating them. Renewal execution must honor these stops.

Available Money is collected Money minus successful corrections and pending reservations. The SQLite store
insertion guard enforces this atomically, including concurrent support requests. A User can have at
most four pending corrections and twelve accepted corrections per hour. Replays retain the original
operator evidence. Multiple approved provider transactions under one BillingAttempt fail closed;
they need an explicit Fidy-owned charge selector before they can be corrected safely.

## Ambiguous submissions and reconciliation

A durable submission claim is inserted before a provider POST. It is never deleted or rearmed.
Queue redelivery, Workflow restart and expiration of Workflow history cannot authorize another POST.
Unknown Refund V2 outcomes remain reserved and require provider investigation. Do not delete a
claim, mark an attempt failed from a timeout, infer no money returned from ERROR/PENDING, or mutate
original collection evidence to force standing.

Card voids can be verified through the documented `GET /v1/transactions/{id}`. Fidy schedules bounded,
versioned read-only verification work, up to eight lookup attempts with a cooldown. A verification
message requires an existing submission claim and cannot initiate a mutation. Exhausting lookups
leaves the attempt pending; it does not establish failure. Pending corrections are included in the
private operational billing-work observation. Inspect Workflow/platform failures as well as support
views when a submission remains verifying.

### Recheck a sandbox card void after eight automatic attempts

With the same support permission, wait one minute after the last lookup claim.
Send `POST /internal/support/billing-refunds/{userId}/{refundAttemptId}` with JSON
`{"action":"verify-card-void","requestId":"<fresh UUID>"}`. Reuse the same UUID
after a client timeout. The owner records the operator, request, attempt and
claim time before a single read-only Wompi lookup. This works during Draining.
It never submits another void and cannot resolve a Refund V2 request.

- HTTP 204 confirms stored VOIDED evidence.
- HTTP 202 leaves the result unresolved, including a replay while work is pending.
  A new lookup needs a new UUID after the cooldown.
- HTTP 403 or 404 means the operation is forbidden or ineligible. HTTP 409 means
  another operator or attempt owns that request ID within the same User Store.
- HTTP 429 means no lookup was claimed. Wait at least a minute before retrying.
- HTTP 503 does not confirm settlement. Retry with the same UUID first.

### Refund V2 limitations

Refund V2 lookup/listing, `Idempotency-Key`, refund event signatures, lost-response reconciliation,
merchant eligibility and method restrictions are **not established** by the contradictory support
replies. This implementation does not rely on them, send a presumed idempotency header, or install a
refund webhook. A known refund provider reference is retained only after correlated final evidence.
If a response or settlement write is lost, do not fabricate that evidence from an unsigned callback
or a screenshot. Extend the adapter with the confirmed lookup contract before resolving such refunds.

The current adapter sends a private-key `POST /v1/refunds`. Sandbox rejected the
tested request with HTTP 422 and indicated that V2 was required. A request to
`/v2/refunds` returned HTTP 403. Neither result establishes a working V2 endpoint.
Treat the [Sandbox guide](https://docs.wompi.co/docs/colombia/reembolsos-sandbox/)
as a reference pending confirmation. Track provider evidence in
[#2758](https://github.com/B4rz99/fidy/issues/2758).

The local fixture models a matching transaction ID, exact minor-unit amount and
echoed reference. APPROVED, DECLINED and CANCELLED can settle a matching response.
Keep HTTP errors and unverified results pending. Do not send another POST to
discover whether the first request succeeded. Card void verification uses the
separate [transaction lookup](https://docs.wompi.co/docs/colombia/transacciones/).

## Before production

Production acceptance currently returns `unsupported` before a reservation or Wompi call. The
outbound correction operations are themselves Sandbox-only, and Workflow execution also checks
both the captured charge environment and the current Sandbox private-key configuration.

Before changing those gates, obtain written merchant-specific provider confirmation and approved
accounting treatment from the accountant. Replace `accounting: { kind: "sandbox-only" }` with the
approved invoice/credit-note lineage, gross/base/tax allocation and rounding treatment; implement
its independent operational lifecycle. Provider success must never imply credit-note issuance.
Add verified asynchronous refund lookup/webhook reconciliation and the required negative tests.
Any real-money proof still requires explicit user approval. Keep #225's external acceptance criteria
open until those determinations and production proofs exist.
