import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { NodeFileSystem } from "@effect/platform-node";
import { Effect, FileSystem, Option } from "effect";
import * as fc from "fast-check";

const [
  billing,
  oauth,
  access,
  settlement,
  planning,
  refunds,
  purge,
  recovery,
  documents,
  receipts,
  quotas,
] = await Effect.runPromise(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;

    return yield* Effect.all([
      fs.readFileString("apps/server/src/subscription/internal/local-billing-work.ts"),
      fs.readFileString("apps/server/src/oauth-confirmation/internal/local.ts"),
      fs.readFileString("apps/server/src/subscription/internal/query-sql.ts"),
      fs.readFileString("apps/server/src/subscription/internal/billing-settlement.ts"),
      fs.readFileString("apps/server/src/budgets/internal/sqlite-planning.ts"),
      fs.readFileString("apps/server/src/subscription/internal/native-refund-work.ts"),
      fs.readFileString("apps/server/src/user-store/internal/erasure-purge.ts"),
      fs.readFileString("apps/server/src/recovery/internal/local-support.ts"),
      fs.readFileString("apps/server/src/ingestion/internal/local-document.ts"),
      fs.readFileString("apps/server/src/ingestion/internal/email-capture/receipts.ts"),
      fs.readFileString("apps/server/src/quotas/quotas.ts"),
    ]);
  }).pipe(Effect.provide(NodeFileSystem.layer))
);

const statement = (source: string, prefix: string): string => {
  const matches = source
    .split("sql\x60")
    .slice(1)
    .filter((part) => part.startsWith(prefix));

  assert.equal(matches.length, 1);
  const [body] = String(matches[0]).split("\x60");
  assert.ok(body);

  return body;
};

const db = new DatabaseSync(":memory:");

db.exec(`
CREATE TABLE billing_attempts(id PRIMARY KEY, subscription_id, collection_state, status,
  collection_sent_at_ms, previous_paid_attempt_id, period_starts_at_ms, next_offer_ms,
  finalized_at_ms, no_charge_confirmed_at_ms, followup_due_at_ms);
CREATE TABLE subscriptions(id,user_id);
INSERT INTO subscriptions VALUES(1,1);
CREATE TABLE billing_provider_transactions(attempt_id,status,finalized_at_ms,negative_observed_at_ms);
CREATE TABLE erasure_requests(user_id);
CREATE TABLE oauth_operation_intents(reference,user_id,connection_id,operation,input_json,
  input_digest,binding_json,disclosure_revision,created_at_ms,expires_at_ms);
`);

const bind = (body: string): string => body.replaceAll(/\$\{[^}]+\}/gu, "?");

const retire = db.prepare(
  bind(statement(billing, "UPDATE billing_attempts SET collection_state="))
);

const offer = db.prepare(bind(statement(billing, "UPDATE billing_attempts SET next_offer_ms=")));

const grace = 259200000;

const day = 86400000;

const cooldown = 60000;

const pageSize = 16;

const seed = ({
  renewal,
  sent,
  evidence,
  erasing,
}: Readonly<{ renewal: boolean; sent: boolean; evidence: boolean; erasing: boolean }>): void => {
  db.exec(
    "DELETE FROM billing_attempts; DELETE FROM billing_provider_transactions; DELETE FROM erasure_requests;"
  );
  db.prepare("INSERT INTO billing_attempts VALUES(1,1,?,'pending',?,?,0,0,NULL,NULL,NULL)").run(
    sent ? "sent" : "armed",
    sent ? 0 : null,
    renewal ? 1 : null
  );

  if (evidence) db.exec("INSERT INTO billing_provider_transactions(attempt_id) VALUES(1)");

  if (erasing) db.exec("INSERT INTO erasure_requests VALUES(1)");
};

await fc.assert(
  fc.property(
    fc.record({
      renewal: fc.boolean(),
      sent: fc.boolean(),
      evidence: fc.boolean(),
      erasing: fc.boolean(),
      delta: fc.constantFrom(-1, 0, 1, day),
    }),
    ({ renewal, sent, evidence, erasing, delta }) => {
      seed({ renewal, sent, evidence, erasing });

      const now = grace + delta;
      const expired = renewal && delta >= 0;
      const closed = expired && !sent && !evidence && !erasing;
      assert.equal(retire.run(now, now, grace, now).changes, Number(closed));
      assert.equal(retire.run(now, now, grace, now).changes, 0);
      assert.equal(
        offer.all(now + cooldown, now, grace, now, pageSize, grace).length,
        Number(!expired && !sent && !erasing)
      );
    }
  ),
  { numRuns: 500, seed: 2777 }
);

const expiry = 10;

const start = expiry - 1;

const fields = 8;

const predicate = statement(oauth, "reference=");

const consume = db.prepare(
  bind(
    statement(oauth, "DELETE FROM oauth_operation_intents WHERE ${matches}").replace(
      "${matches}",
      predicate
    )
  )
);

await fc.assert(
  fc.property(
    fc.integer({ min: -1, max: fields - 1 }),
    fc.constantFrom(start, expiry, expiry + 1),
    (changed, at) => {
      db.exec(
        "DELETE FROM oauth_operation_intents; INSERT INTO oauth_operation_intents VALUES(1,2,3,4,5,6,7,8,0,10)"
      );

      const args = Array.from({ length: fields }, (_, index) =>
        changed === index ? 0 : index + 1
      );

      const accepted = changed === -1 && at < expiry;
      assert.equal(consume.all(...args, start, at).length, Number(accepted));
      assert.equal(consume.all(...args, start, at).length, 0);
      assert.equal(
        db.prepare("SELECT count(*) AS n FROM oauth_operation_intents").get()?.n,
        Number(!accepted)
      );
    }
  ),
  { numRuns: 200, seed: 2789 }
);

db.exec(`
CREATE TABLE subscription_renewal_fences(user_id);
CREATE TABLE refund_attempts(billing_attempt_id,access_ends_at_ms);
CREATE TABLE standing(id, user_id, paid_ends_at_ms);
INSERT INTO standing VALUES(1,1,0);
`);

const expression = access.split("export const paidAccessEndSql = \x60")[1]?.split("\x60")[0];

assert.ok(expression);

const end = db.prepare(
  `SELECT ${bind(expression)} AS deadline FROM standing a JOIN subscriptions s ON s.user_id=a.user_id`
);

await fc.assert(
  fc.property(
    fc.boolean(),
    fc.option(fc.integer({ min: -day, max: day })),
    (cancelled, adjustment) => {
      db.exec("DELETE FROM subscription_renewal_fences; DELETE FROM refund_attempts;");

      if (cancelled) db.exec("INSERT INTO subscription_renewal_fences VALUES(1)");

      if (adjustment !== null) {
        db.prepare("INSERT INTO refund_attempts VALUES(1,?)").run(adjustment);
      }

      const ordinary = cancelled ? 0 : grace;
      const expected = adjustment === null ? ordinary : Math.min(0, adjustment);

      assert.equal(end.get(grace)?.deadline, expected);
    }
  ),
  { seed: 2776, numRuns: 200 }
);

const prepared = settlement.replaceAll(".prepare(\x60", "sql\x60");

const approve = db.prepare(statement(prepared, "UPDATE billing_attempts SET status = 'succeeded'"));

const decline = db.prepare(statement(prepared, "UPDATE billing_attempts SET status = 'failed'"));

const outcome = (approved: boolean, failed: boolean): string => {
  if (approved) return "succeeded";

  return failed ? "failed" : "pending";
};

const observation = fc.constantFrom("APPROVED", "PENDING", "DECLINED");

await fc.assert(
  fc.property(fc.array(observation, { minLength: 1, maxLength: 12 }), (observations) => {
    seed({ sent: true, renewal: true, evidence: false, erasing: false });

    let approved = false;
    let pending = false;
    let failed = false;

    for (const status of observations) {
      db.prepare("INSERT INTO billing_provider_transactions VALUES(1,?,0,0)").run(status);
      approve.run(1, 1, 1);
      decline.run(day, 1, 1, 1, 1, 0);
      approved ||= status === "APPROVED";
      pending ||= status === "PENDING";
      failed ||= !pending && status === "DECLINED";

      const expected = outcome(approved, failed);

      assert.equal(db.prepare("SELECT status FROM billing_attempts").get()?.status, expected);
    }
  }),
  { seed: 2776, numRuns: 300 }
);

db.exec(`
CREATE TABLE budgets(id,category_id,category_revision,created_at_ms,updated_at_ms,group_name,currency,cap,starts_month,user_id);
CREATE TABLE budget_month_plan_records(kind,user_id,month,currency,budget_id,cap);
INSERT INTO budgets VALUES(1,1,1,0,0,'Food','COP',100,1,1),(2,1,1,0,0,'Food','USD',1,1,2);
`);

const planned = db.prepare(
  bind(statement(planning, "SELECT b.id,b.category_id,b.category_revision,b.created_at_ms"))
);

const record = db.prepare("INSERT INTO budget_month_plan_records VALUES(?,?,?,?,1,?)");

const change = fc.record({
  user: fc.constantFrom(1, 2),
  month: fc.integer({ min: 1, max: 12 }),
  currency: fc.constantFrom("COP", "USD"),
  kind: fc.constantFrom("cap", "currency"),
  cap: fc.integer({ min: 1, max: 1000 }),
});

const initialCap = 100;

const months = 12;

await fc.assert(
  fc.property(
    fc.uniqueArray(change, {
      selector: (item) => [item.kind, item.user, item.month].join("-"),
      maxLength: 20,
    }),
    (changes) => {
      db.exec("DELETE FROM budget_month_plan_records");

      for (const item of changes) {
        record.run(item.kind, item.user, item.month, item.currency, item.cap);
      }

      for (let month = 1; month <= months; month += 1) {
        const applicable = changes
          .filter((item) => item.user === 1 && item.month <= month)
          .sort((one, two) => two.month - one.month);

        const cap = applicable.find((item) => item.kind === "cap")?.cap ?? initialCap;
        const currency = applicable.find((item) => item.kind === "currency")?.currency ?? "COP";
        const rows = planned.all(month, month, month, 1, null, null, 2);

        assert.equal(rows.length, 1);
        assert.ok(rows[0]);
        assert.equal(rows[0].cap, cap);
        assert.equal(rows[0].currency, currency);
      }
    }
  ),
  { seed: 2786, numRuns: 250 }
);

db.exec(`
ALTER TABLE subscriptions ADD COLUMN current_paid_attempt_id;
CREATE TABLE billing_attempt_context(id,user_id,status,paid_starts_at_ms,paid_ends_at_ms);
INSERT INTO billing_attempt_context VALUES
(1,1,'succeeded',0,1),(2,1,'succeeded',0,1),(3,1,'succeeded',1,2),(4,1,'failed',2,3);
CREATE TABLE effects(id);
`);

const promote = db.prepare(
  statement(prepared, "UPDATE subscriptions SET current_paid_attempt_id").replaceAll(
    "?1",
    "$attempt"
  )
);

const later = 3;

await fc.assert(
  fc.property(fc.array(fc.integer({ min: 1, max: 4 }), { minLength: 2, maxLength: 15 }), (ids) => {
    db.exec("UPDATE subscriptions SET current_paid_attempt_id=NULL");
    let winner = Option.none<number>();

    for (const id of ids) {
      promote.run({ attempt: id });

      if (id === later || (Option.isNone(winner) && id < later)) winner = Option.some(id);
      assert.equal(
        db.prepare("SELECT current_paid_attempt_id AS id FROM subscriptions").get()?.id,
        Option.getOrNull(winner)
      );
    }
  }),
  { seed: 2795, numRuns: 300 }
);

const attemptWrite = (commit: boolean): void => {
  db.exec("BEGIN");
  const args = Array.from({ length: fields }, (_, index) => index + 1);
  const claimed = consume.all(...args, start, start);

  if (claimed.length === 1) db.exec("INSERT INTO effects VALUES(1)");
  db.exec(commit ? "COMMIT" : "ROLLBACK");
};

await fc.assert(
  fc.property(fc.array(fc.boolean(), { minLength: 1, maxLength: 15 }), (commits) => {
    db.exec(
      "DELETE FROM effects; DELETE FROM oauth_operation_intents; INSERT INTO oauth_operation_intents VALUES(1,2,3,4,5,6,7,8,0,10)"
    );

    for (const commit of commits) attemptWrite(commit);
    assert.equal(
      db.prepare("SELECT count(*) AS n FROM effects").get()?.n,
      Number(commits.includes(true))
    );
  }),
  { seed: 2789, numRuns: 200 }
);

db.exec(`
DELETE FROM erasure_requests;
ALTER TABLE erasure_requests ADD COLUMN state;
DROP TABLE refund_attempts;
CREATE TABLE refund_attempts(id,status,submission_claimed_at_ms,progress,intent_json,kind,verification_attempts);
`);

const filter = refunds.split('"intent_json IS NOT NULL')[1]?.split('"')[0];

const barrier = purge
  .split("\n")
  .find((line) => line.includes("NOT EXISTS(SELECT 1 FROM refund_attempts WHERE status="));

assert.ok(filter);

assert.ok(barrier);

const due = db.prepare("SELECT id FROM refund_attempts WHERE intent_json IS NOT NULL" + filter);

const claimRefund = db.prepare(
  bind(statement(refunds, "UPDATE refund_attempts SET submission_claimed_at_ms="))
);

const clear = db.prepare("SELECT 1 WHERE 1 " + barrier);

await fc.assert(
  fc.property(fc.boolean(), fc.boolean(), fc.boolean(), (sent, draining, cancelled) => {
    db.exec(
      "DELETE FROM refund_attempts; DELETE FROM erasure_requests; DELETE FROM subscription_renewal_fences; INSERT INTO refund_attempts VALUES(1,'pending',NULL,NULL,'{}','card-void',0)"
    );

    if (cancelled) db.exec("INSERT INTO subscription_renewal_fences VALUES(1)");

    if (sent) assert.equal(claimRefund.all(start, 1).length, 1);

    if (draining) db.exec("INSERT INTO erasure_requests VALUES(1,'Draining')");
    assert.equal(due.all().length, 1);
    assert.equal(clear.all().length, 0);

    assert.equal(claimRefund.all(start, 1).length, Number(!sent));
    assert.equal(claimRefund.all(start, 1).length, 0);
    assert.equal(clear.all().length, 0);
    db.exec("UPDATE refund_attempts SET status='succeeded'");
    assert.equal(clear.all().length, 1);
  }),
  { seed: 2795, numRuns: 100 }
);

db.exec(`
CREATE TABLE backup_recovery_credentials(user_id,code_digest,revision,consumed_at_ms);
CREATE TABLE browser_handoffs(pairing_id);
`);

const redeem = db.prepare(
  bind(statement(recovery, "UPDATE backup_recovery_credentials SET consumed_at_ms="))
);

const consumeRecovery = (variant: string): number =>
  redeem.all(
    start,
    variant === "owner" ? 2 : 1,
    variant === "digest" ? "CD" : "AB",
    variant === "revision" ? 2 : 3,
    variant === "pairing" ? 2 : 1
  ).length;

await fc.assert(
  fc.property(
    fc.boolean(),
    fc.array(fc.constantFrom("valid", "owner", "digest", "revision", "pairing"), {
      minLength: 1,
      maxLength: 10,
    }),
    (erasing, attempts) => {
      db.exec(
        "DELETE FROM erasure_requests; DELETE FROM backup_recovery_credentials; INSERT INTO backup_recovery_credentials VALUES(1,unhex('AB'),3,NULL); DELETE FROM browser_handoffs; INSERT INTO browser_handoffs VALUES(2)"
      );

      if (erasing) db.exec("INSERT INTO erasure_requests VALUES(1,'Draining')");
      let consumed = false;

      for (const variant of [...attempts, "valid", "valid"]) {
        const accepted: boolean = !erasing && !consumed && variant === "valid";

        assert.equal(consumeRecovery(variant), Number(accepted));
        consumed ||= accepted;
      }

      assert.equal(
        db
          .prepare(
            "SELECT count(*) AS n FROM backup_recovery_credentials WHERE consumed_at_ms IS NOT NULL"
          )
          .get()?.n,
        Number(!erasing)
      );
    }
  ),
  { seed: 2791, numRuns: 200 }
);

db.exec(`
CREATE TABLE statement_submissions(user_id,id,used_free_statement);
INSERT INTO statement_submissions VALUES(1,'a',1),(1,'b',1),(2,'foreign',1);
CREATE TABLE statement_backfill(user_id PRIMARY KEY,submission_id,consumed_at_ms);
CREATE TABLE statement_documents(id,expires_at_ms);
CREATE TABLE ingestion_review_items(statement_submission_id,workspace_state,evidence_expires_at_ms);
CREATE TABLE commercial_allowance_consumptions(user_id,allowance,identity,period_start_ms,accepted_at_ms,units,PRIMARY KEY(user_id,allowance,identity));
`);

const documentSql = (prefix: string): string => {
  const fragment = documents.split("\x60").find((part) => part.startsWith(prefix));
  assert.ok(fragment);

  return fragment.replace("${pro.sql}", "?");
};

const reserveStatement = db.prepare(
  documentSql("INSERT INTO statement_backfill(user_id,submission_id)")
);

const releasedStatements = db.prepare(
  documentSql("SELECT s.id,EXISTS(SELECT 1 FROM statement_backfill")
);

const releaseStatement = db.prepare(
  bind(statement(documents, "DELETE FROM statement_backfill WHERE consumed_at_ms"))
);

const recordEmail = db.prepare(
  bind(statement(receipts, "INSERT INTO commercial_allowance_consumptions"))
);

const countSql = quotas.split('"').find((part) => part.startsWith("SELECT coalesce(sum(units),0)"));

assert.ok(countSql);

const balance = db.prepare(countSql);

const held = db.prepare("SELECT submission_id AS id FROM statement_backfill WHERE user_id=1");

const restoreStatement = (id: string, pro: number): void => {
  const [row] = releasedStatements.all(1, JSON.stringify([id]), pro);

  if (row?.taken === 0) reserveStatement.run(1, id, pro);
};

const quotaAction = fc.record({
  id: fc.constantFrom("a", "b"),
  action: fc.constantFrom("reserve", "restore", "release", "email"),
  pro: fc.boolean(),
});

const boundary = Date.parse("2026-08-01T05:00:00Z");

const periods = [Date.parse("2026-07-01T05:00:00Z"), boundary] as const;

type MeterAction = typeof quotaAction extends fc.Arbitrary<infer Command> ? Command : never;

const storeQuotaStep = ({ action, id, pro }: MeterAction, time: number, period: number): void => {
  if (action === "email") recordEmail.run(1, id, period, time, Number(!pro));

  if (action === "release") {
    releaseStatement.run(time, time);
    releaseStatement.run(time, time);
  }

  if (action === "reserve" && held.get() === undefined) reserveStatement.run(1, id, Number(pro));

  if (action === "restore") restoreStatement(id, Number(pro));
};

const checkCounters = (expected: string, charged: ReadonlyMap<string, number>): void => {
  assert.equal(held.get()?.id ?? "", expected);

  for (const month of periods) {
    assert.equal(
      Object.values(balance.get(1, "forwarded_email", month) ?? {})[0],
      Array.from(charged.values()).filter((entry) => entry === month).length
    );
  }
};

await fc.assert(
  fc.property(fc.array(quotaAction, { minLength: 4, maxLength: 24 }), (actions) => {
    db.exec("DELETE FROM statement_backfill; DELETE FROM commercial_allowance_consumptions");
    const charged = new Map<string, number>();
    let expected = "";

    const step = (command: (typeof actions)[number], time: number, period: number): void => {
      const { action, id, pro } = command;

      storeQuotaStep(command, time, period);

      if (action === "email") {
        if (!charged.has(id)) charged.set(id, pro ? 0 : period);
      } else if (action === "release") expected = "";
      else if (expected === "" && !pro) expected = id;
      checkCounters(expected, charged);
    };

    actions.forEach((command, index) => {
      const before = index < actions.length / 2;
      step(command, before ? boundary - 1 : boundary, before ? periods[0] : periods[1]);
    });
    restoreStatement("foreign", 0);
    assert.equal(held.get()?.id ?? "", expected);
  }),
  { numRuns: 120, seed: 2810 }
);

db.close();
