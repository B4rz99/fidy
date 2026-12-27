type Fact = "money" | "direction" | "occurredAt" | "categoryId" | "counterparty" | "notes";

const financialEvidence = `EXISTS (SELECT 1 FROM source_attestations s
  WHERE s.user_id=m.user_id AND s.transaction_id=m.id AND s.kind='statement-line')`;

const authority = (field: Fact): string => {
  const fallback =
    field === "money" || field === "direction" || field === "occurredAt"
      ? financialEvidence
      : `json_extract(m.user_decisions,'$.${field}')=1`;

  return `JOIN transactions AS ${field}_member ON ${field}_member.user_id=d.user_id
    AND ${field}_member.id=COALESCE(
      (SELECT c.transaction_id FROM transaction_corrections c
       WHERE c.user_id=d.user_id AND c.transaction_id IN (d.first_transaction_id,d.second_transaction_id)
       AND EXISTS (SELECT 1 FROM json_each(c.changed_fields) field WHERE field.value='${field}')
       ORDER BY c.corrected_at_ms DESC,c.transaction_id DESC LIMIT 1),
      (SELECT m.id FROM transactions m
       WHERE m.user_id=d.user_id AND m.id IN (d.first_transaction_id,d.second_transaction_id)
       AND ${fallback} ORDER BY m.created_at_ms DESC,m.id DESC LIMIT 1),
      d.visible_transaction_id)`;
};

const columns =
  "user_id,id,amount,currency,direction,category_id,category_revision,counterparty,notes,occurred_at_ms,created_at_ms,revision";

const linked = `SELECT d.user_id,d.visible_transaction_id FROM transaction_reconciliation_decisions d
  JOIN transaction_projection_state p ON p.user_id=d.user_id AND p.readiness='ready'
  WHERE d.state='linked'`;

export const transactionAuthority = [
  "DROP VIEW transaction_effective_source",
  `CREATE VIEW transaction_effective_source AS
  WITH effective AS (
    SELECT ${columns} FROM transactions WHERE deleted_at_ms IS NULL AND reconciliation_first_id IS NULL
    UNION ALL
    SELECT d.user_id,d.visible_transaction_id,money_member.amount,money_member.currency,
      direction_member.direction,categoryId_member.category_id,categoryId_member.category_revision,
      counterparty_member.counterparty,notes_member.notes,occurredAt_member.occurred_at_ms,
      visible.created_at_ms,visible.revision
    FROM transaction_reconciliation_decisions d
    JOIN transactions visible ON visible.user_id=d.user_id AND visible.id=d.visible_transaction_id
    ${authority("money")}
    ${authority("direction")}
    ${authority("occurredAt")}
    ${authority("categoryId")}
    ${authority("counterparty")}
    ${authority("notes")}
    WHERE d.state='linked'
    AND (SELECT COUNT(*) FROM transactions member
      WHERE member.user_id=d.user_id AND member.id IN (d.first_transaction_id,d.second_transaction_id)
        AND member.reconciliation_first_id=d.first_transaction_id
        AND member.reconciliation_second_id=d.second_transaction_id) = 2
  )
  SELECT user_id,id,amount,currency,direction,counterparty,category_id,notes,occurred_at_ms,created_at_ms,
    strftime('%Y-%m-%dT%H:%M:%fZ',occurred_at_ms/1000.0,'unixepoch') AS occurred_at,
    strftime('%Y-%m-%dT%H:%M:%fZ',created_at_ms/1000.0,'unixepoch') AS created_at,
    revision,category_revision FROM effective`,
  `DELETE FROM transaction_projection_leaf WHERE (user_id,id) IN (${linked})`,
  `INSERT INTO transaction_projection_leaf(${columns})
    SELECT ${columns} FROM transaction_effective_source WHERE (user_id,id) IN (${linked})`,
  `UPDATE transaction_projection_state SET fact_revision=fact_revision+1,
    repair_revision=repair_revision+CASE WHEN readiness='ready' THEN 0 ELSE 1 END,
    readiness=CASE WHEN readiness='ready' THEN readiness ELSE 'dirty' END
    WHERE user_id IN (SELECT user_id FROM transaction_reconciliation_decisions WHERE state='linked')`,
] as const;
