import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import * as fc from "fast-check";
import { Schema } from "effect";

const migration = new URL(
  "../apps/server/src/user-store/internal/transaction-authority.ts",
  import.meta.url
);

const { transactionAuthority } = Schema.decodeUnknownSync(
  Schema.Struct({ transactionAuthority: Schema.Array(Schema.String) })
)(await import(migration.href));

const fixture = `
CREATE TABLE transactions(user_id,id,amount,currency,direction,category_id,category_revision,
 counterparty,notes,occurred_at_ms,created_at_ms,revision,deleted_at_ms,reconciliation_first_id,reconciliation_second_id,user_decisions);
INSERT INTO transactions VALUES
 (1,'a',45,'COP','outflow','food','v1','A','a',5,1,0,NULL,'a','b','{}'),
 (1,'b',45,'COP','outflow','food','v1','B','b',6,2,0,NULL,'a','b','{}');
CREATE TABLE transaction_corrections(user_id,transaction_id,corrected_at_ms,changed_fields);
CREATE TABLE transaction_reconciliation_decisions(user_id,first_transaction_id,second_transaction_id,visible_transaction_id,state);
INSERT INTO transaction_reconciliation_decisions VALUES(1,'a','b','a','linked');
CREATE TABLE source_attestations(user_id,transaction_id,kind);
CREATE TABLE transaction_projection_state(user_id,readiness,fact_revision,repair_revision);
INSERT INTO transaction_projection_state VALUES(1,'ready',0,0);
CREATE VIEW transaction_effective_source AS SELECT * FROM transactions WHERE id='a';
CREATE TABLE transaction_projection_leaf AS SELECT * FROM transaction_effective_source;
`;

const migratePair = (): void => {
  const db = new DatabaseSync(":memory:");

  try {
    db.exec(fixture);
    db.exec(`
      UPDATE transactions SET amount=90,currency='USD',category_id='home',category_revision='v2' WHERE id='b';
      UPDATE transactions SET notes='updated' WHERE id='a';
      INSERT INTO transaction_corrections VALUES
        (1,'b',1,'["money","categoryId"]'),(1,'a',2,'["notes"]'),(2,'a',3,'["money"]');
      INSERT INTO source_attestations VALUES(1,'a','statement-line');
      INSERT INTO transaction_reconciliation_decisions VALUES(2,'a','b','a','linked');
      INSERT INTO transaction_projection_state VALUES(2,'rebuilding',5,3);
    `);
    db.exec(transactionAuthority.join(";"));

    const leaf = db
      .prepare(
        "SELECT id,amount,currency,category_id,category_revision,notes FROM transaction_projection_leaf"
      )
      .get();

    assert.deepEqual(
      { ...leaf },
      {
        id: "a",
        amount: 90,
        currency: "USD",
        category_id: "home",
        category_revision: "v2",
        notes: "updated",
      }
    );
    assert.deepEqual(
      db
        .prepare("SELECT * FROM transaction_projection_state ORDER BY user_id")
        .all()
        .map((row) => ({ ...row })),
      [
        { user_id: 1, readiness: "ready", fact_revision: 1, repair_revision: 0 },
        { user_id: 2, readiness: "dirty", fact_revision: 6, repair_revision: 4 },
      ]
    );
  } finally {
    db.close();
  }
};

migratePair();

const fields = {
  money: "amount",
  notes: "notes",
  occurredAt: "occurred_at_ms",
  categoryId: "category_id",
  counterparty: "counterparty",
  direction: "direction",
} as const;

const edit = fc.record({
  id: fc.constantFrom("a", "b"),
  field: fc.constantFrom("money", "notes", "occurredAt", "categoryId", "counterparty", "direction"),
  advance: fc.boolean(),
});

const baseValue = 90;

const refreshPair = (db: DatabaseSync): void => {
  const rows = db.prepare("SELECT * FROM transaction_projection_leaf");
  const before = rows.all();

  db.exec(`SAVEPOINT refresh;
          DELETE FROM transaction_projection_leaf WHERE user_id=1 AND id IN ('a','b');`);
  assert.deepEqual(rows.all(), []);
  db.exec("ROLLBACK TO refresh; RELEASE refresh");
  assert.deepEqual(rows.all(), before);

  const columns =
    "user_id,id,amount,currency,direction,category_id,category_revision,counterparty,notes,occurred_at_ms,created_at_ms,revision";

  db.exec(`DELETE FROM transaction_projection_leaf WHERE user_id=1 AND id IN ('a','b');
          INSERT INTO transaction_projection_leaf(${columns})
          SELECT ${columns} FROM transaction_effective_source WHERE user_id=1 AND id IN ('a','b');`);
};

const rollbackBatch = (): void => {
  const db = new DatabaseSync(":memory:");

  try {
    db.exec(fixture);
    db.exec(transactionAuthority.join(";"));

    const snapshot = (): object[][] =>
      [
        "transactions",
        "transaction_corrections",
        "transaction_projection_state",
        "transaction_projection_leaf",
        "transaction_effective_source",
      ].map((table) => db.prepare("SELECT * FROM " + table + " ORDER BY 1,2").all());

    const before = snapshot();

    for (const point of [
      "BEFORE UPDATE ON transactions WHEN NEW.id='b'",
      "BEFORE INSERT ON transaction_corrections WHEN NEW.transaction_id='b'",
      "BEFORE DELETE ON transaction_projection_leaf",
      "BEFORE INSERT ON transaction_projection_leaf",
    ]) {
      db.exec("CREATE TRIGGER fault " + point + " BEGIN SELECT RAISE(ABORT,'batch fault'); END");
      db.exec("BEGIN");
      assert.throws(() => {
        db.exec(`
          UPDATE transactions SET amount=77,revision=revision+1 WHERE id='a';
          INSERT INTO transaction_corrections VALUES(1,'a',1,'["money"]');
          UPDATE transactions SET notes='edited',revision=revision+1 WHERE id='b';
          INSERT INTO transaction_corrections VALUES(1,'b',2,'["notes"]');
          UPDATE transaction_projection_state SET fact_revision=fact_revision+1;`);
        refreshPair(db);
      }, /batch fault/u);
      db.exec("ROLLBACK");
      assert.deepEqual(snapshot(), before);
      db.exec("DROP TRIGGER fault");
    }
  } finally {
    db.close();
  }
};

rollbackBatch();

const fallback = fc.record({
  statement: fc.boolean(),
  notes: fc.boolean(),
  counterparty: fc.boolean(),
  categoryId: fc.boolean(),
});

type Decisions = Readonly<Record<"notes" | "counterparty" | "categoryId", boolean>>;

const preparePair = (db: DatabaseSync, statement: boolean, decisions: Decisions): void => {
  db.exec(fixture);
  db.exec(`
      INSERT INTO source_attestations VALUES(2,'b','statement-line');
      INSERT INTO transaction_corrections VALUES(2,'b',999,'["notes","occurredAt"]');
    `);
  db.prepare("UPDATE transactions SET user_decisions=?,category_id='home' WHERE id='b'").run(
    JSON.stringify(decisions)
  );

  if (statement) db.exec("INSERT INTO source_attestations VALUES(1,'b','statement-line')");
};

const firstOccurrence = 5;

const secondOccurrence = 6;

const initialFacts = (
  statement: boolean,
  decisions: Decisions
): Record<(typeof fields)[keyof typeof fields], string | number> => ({
  amount: 45,
  notes: decisions.notes ? "b" : "a",
  occurred_at_ms: statement ? secondOccurrence : firstOccurrence,
  category_id: decisions.categoryId ? "home" : "food",
  counterparty: decisions.counterparty ? "B" : "A",
  direction: "outflow",
});

const scenario = (
  { statement, ...decisions }: Decisions & { statement: boolean },
  commands: readonly { id: string; field: keyof typeof fields; advance: boolean }[]
): void => {
  const db = new DatabaseSync(":memory:");

  try {
    preparePair(db, statement, decisions);

    const expected = initialFacts(statement, decisions);
    const winners = new Map<string, { time: number; id: string }>();
    let time = 1;

    for (const [index, { id, field, advance }] of commands.entries()) {
      if (advance) time++;
      const column = fields[field];
      const value = index + baseValue;
      db.prepare("UPDATE transactions SET " + column + "=?,revision=revision+1 WHERE id=?").run(
        value,
        id
      );
      db.prepare("INSERT INTO transaction_corrections VALUES(1,?,?,?)").run(
        id,
        time,
        JSON.stringify([field])
      );
      const previous = winners.get(field);

      if (previous === undefined || previous.time < time || previous.id <= id) {
        winners.set(field, { time, id });
        expected[column] = value;
      }

      if (index === 0) db.exec(transactionAuthority.join(";"));

      const read = (table: string): object[] =>
        db
          .prepare("SELECT " + Object.values(fields).join(",") + " FROM " + table)
          .all()
          .map((row) => ({ ...row }));

      assert.deepEqual(read("transaction_effective_source"), [expected]);

      if (index > 0) refreshPair(db);

      assert.deepEqual(read("transaction_projection_leaf"), [expected]);
    }
  } finally {
    db.close();
  }
};

await fc.assert(fc.property(fallback, fc.array(edit, { minLength: 1, maxLength: 16 }), scenario), {
  seed: 2735,
  numRuns: 300,
});
