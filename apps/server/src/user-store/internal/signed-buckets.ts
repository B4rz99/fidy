const bucket = (
  row: "NEW" | "OLD",
  seconds: "60" | "86400" | "size_seconds" | "segment.size_seconds"
): string => {
  const ms = row + ".occurred_at_ms";
  const width = "(" + seconds + " * 1000)";

  return `(${ms} / ${width} - (${ms} < 0 AND ${ms} % ${width} != 0))`;
};

const scaled = (row: "NEW" | "OLD" | "candidate"): string => {
  const amount = row + ".amount";

  return `CASE WHEN instr(${amount}, '.') = 0 THEN ${amount} || '0000'
    ELSE replace(${amount}, '.', '') || substr('0000', 1, 4 - (length(${amount}) - instr(${amount}, '.'))) END`;
};

const removedGroup = `user_id = OLD.user_id
    AND (size_seconds, bucket) IN (
      (60, ${bucket("OLD", "60")}),
      (86400, ${bucket("OLD", "86400")}))
    AND currency = OLD.currency
    AND direction = OLD.direction AND category_id = OLD.category_id
    AND bucket = ${bucket("OLD", "size_seconds")}`;

export const signedProjectionBuckets = [
  "CREATE TABLE pre_epoch_leaves AS SELECT * FROM transaction_projection_leaf WHERE occurred_at_ms < 0",
  "DELETE FROM transaction_projection_leaf WHERE occurred_at_ms < 0",
  "DROP TRIGGER transaction_projection_leaf_delete",
  "DROP TRIGGER transaction_projection_leaf_insert",
  `CREATE TRIGGER transaction_projection_leaf_delete AFTER DELETE ON transaction_projection_leaf
WHEN ((SELECT readiness FROM transaction_projection_state WHERE user_id = OLD.user_id)
  IN ('ready', 'linking', 'rebuilding'))
BEGIN
  UPDATE transaction_projection_bucket SET count = count - 1,
    max_minor = CASE WHEN max_minor != ltrim(${scaled("OLD")}, '0') THEN max_minor ELSE
      COALESCE((SELECT coalesce(nullif(ltrim(${scaled("candidate")}, '0'),''),'0') FROM transaction_projection_leaf candidate
        INDEXED BY transaction_projection_leaf_category_recent
        WHERE candidate.user_id = OLD.user_id AND candidate.currency = OLD.currency
          AND candidate.direction = OLD.direction AND candidate.category_id = OLD.category_id
          AND candidate.occurred_at_ms >= bucket * size_seconds * 1000
          AND candidate.occurred_at_ms < (bucket + 1) * size_seconds * 1000
        ORDER BY length(ltrim(${scaled("candidate")}, '0')) DESC, ltrim(${scaled("candidate")}, '0') DESC LIMIT 1), '0') END
  WHERE ${removedGroup};
  SELECT CASE WHEN changes()<>2 THEN RAISE(ABORT,'dashboard_bucket_removed') END;
  DELETE FROM transaction_projection_bucket
  WHERE ${removedGroup} AND count = 0;
  UPDATE transaction_projection_digit SET digit_sum = digit_sum - CAST(substr(
    ${scaled("OLD")},
    -position - 1, 1) AS INTEGER)
  WHERE ${removedGroup}
    AND position < length(${scaled("OLD")});
  DELETE FROM transaction_projection_digit
  WHERE ${removedGroup}
    AND digit_sum = 0;
END`,
  `CREATE TRIGGER transaction_projection_leaf_insert AFTER INSERT ON transaction_projection_leaf
WHEN (SELECT readiness FROM transaction_projection_state WHERE user_id = NEW.user_id)
  IN ('ready', 'linking', 'rebuilding')
BEGIN
  INSERT INTO transaction_projection_bucket
    (user_id, size_seconds, bucket, currency, direction, category_id, count, max_minor)
  SELECT NEW.user_id, segment.size_seconds,
    ${bucket("NEW", "segment.size_seconds")},
    NEW.currency, NEW.direction, NEW.category_id, 1,
    coalesce(nullif(ltrim(${scaled("NEW")}, '0'),''),'0')
  FROM (SELECT 60 AS size_seconds UNION ALL SELECT 86400) segment WHERE true
  ON CONFLICT (user_id, size_seconds, bucket, currency, direction, category_id)
  DO UPDATE SET count = count + 1,
    max_minor = (CASE WHEN length(excluded.max_minor) > length(max_minor)
      OR (length(excluded.max_minor) = length(max_minor) AND excluded.max_minor > max_minor)
      THEN excluded.max_minor ELSE max_minor END);
  SELECT CASE WHEN changes()<>2 THEN RAISE(ABORT,'dashboard_bucket_missing') END;
  INSERT INTO transaction_projection_digit
    (user_id, size_seconds, bucket, currency, direction, category_id, position, digit_sum)
  WITH RECURSIVE
    minor(text) AS (SELECT ${scaled("NEW")}),
    digit(position) AS (SELECT 0 UNION ALL SELECT position + 1 FROM digit, minor
      WHERE position + 1 < length(minor.text))
  SELECT NEW.user_id, segment.size_seconds,
    ${bucket("NEW", "segment.size_seconds")},
    NEW.currency, NEW.direction, NEW.category_id, digit.position,
    CAST(substr(minor.text, -digit.position - 1, 1) AS INTEGER)
  FROM digit CROSS JOIN minor CROSS JOIN
    (SELECT 60 AS size_seconds UNION ALL SELECT 86400) segment WHERE true
  ON CONFLICT (user_id, size_seconds, bucket, currency, direction, category_id, position)
  DO UPDATE SET digit_sum = digit_sum + excluded.digit_sum;
  SELECT CASE WHEN changes()<>2*length(${scaled("NEW")})
    THEN RAISE(ABORT,'dashboard_digits_missing') END;
END`,
  "INSERT INTO transaction_projection_leaf SELECT * FROM pre_epoch_leaves",
  "DROP TABLE pre_epoch_leaves",
] as const;
