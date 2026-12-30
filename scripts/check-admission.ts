import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { NodeFileSystem } from "@effect/platform-node";
import { Effect, FileSystem } from "effect";
import * as fc from "fast-check";

const [billing, oauth] = await Effect.runPromise(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;

    return yield* Effect.all([
      fs.readFileString("apps/server/src/subscription/internal/local-billing-work.ts"),
      fs.readFileString("apps/server/src/oauth-confirmation/internal/local.ts"),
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
CREATE TABLE billing_provider_transactions(attempt_id);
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

  if (evidence) db.exec("INSERT INTO billing_provider_transactions VALUES(1)");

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

db.close();
