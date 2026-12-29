import { Database } from "bun:sqlite";
import { Option, Predicate } from "effect";

type Row = ReadonlyArray<SqlStorageValue>;

const maximumBindings = 100;

const maximumStatementBytes = 100_000;

const maximumColumns = 100;

const lexemes = /'(?:[^']|'')*'|"(?:[^"]|"")*"|--[^\n]*|\/\*[\s\S]*?\*\/|\?\d*|[^'";?/-]+|[\s\S]/gu;

const blank = String.raw`^(?:\s|--[^\n]*(?:\n|$)|/\*[\s\S]*?\*/)*`;

const onlyBlank = new RegExp(`${blank}$`, "u");

const unfinishedTrigger = new RegExp(
  String.raw`${blank}CREATE\s+TRIGGER\b(?![\s\S]*;\s*END\s*$)`,
  "iu"
);

const refusedStatement = new RegExp(
  String.raw`${blank}(?:BEGIN|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE|ATTACH|DETACH|CREATE\s+TEMP(?:ORARY)?|PRAGMA\s+user_version)\b`,
  "iu"
);

const lexemesOf = (text: string): ReadonlyArray<string> =>
  Array.from(text.matchAll(lexemes), ([lexeme]) => lexeme);

const isParameter = (lexeme: string): boolean => lexeme.startsWith("?");

type Parsed = {
  readonly earlier: ReadonlyArray<string>;
  readonly last: ReadonlyArray<string>;
};

const parsed = new Map<string, Parsed>();

const split = (text: string): ReadonlyArray<string> => {
  const statements: Array<string> = [];
  let current = "";

  for (const lexeme of lexemesOf(text)) {
    if (lexeme === ";" && !unfinishedTrigger.test(current)) {
      statements.push(current);
      current = "";
    } else {
      current += lexeme;
    }
  }

  return [...statements, current].filter((statement) => !onlyBlank.test(statement));
};

const parse = (text: string): Parsed => {
  const known = parsed.get(text);

  if (known !== undefined) return known;

  const statements = split(text);
  const earlier = statements.slice(0, -1);
  const last = statements.at(-1) ?? text;

  if (statements.some((statement) => refusedStatement.test(statement))) {
    throw new Error("not authorized: Durable Objects refuse this statement");
  }

  if (earlier.some((statement) => lexemesOf(statement).some(isParameter))) {
    throw new Error("Only the last of several statements can have parameters");
  }

  const result = { earlier, last: lexemesOf(last) };
  parsed.set(text, result);

  return result;
};

const withRealNumbers = (
  statement: ReadonlyArray<string>,
  bindings: ReadonlyArray<SqlStorageValue>
): string => {
  let highest = 0;

  return statement
    .map((lexeme) => {
      if (!isParameter(lexeme)) return lexeme;

      const position = lexeme === "?" ? highest + 1 : Number(lexeme.slice(1));
      highest = Math.max(highest, position);

      return Predicate.isNumber(bindings[position - 1]) ? `(${lexeme}+0.0)` : lexeme;
    })
    .join("");
};

const cell = (value: unknown): SqlStorageValue => {
  if (value === null || Predicate.isString(value)) return value;

  return Predicate.isUint8Array(value) ? new Uint8Array(value).buffer : Number(value);
};

class Rows {
  readonly columnNames: ReadonlyArray<string>;
  private readonly rows: ReadonlyArray<Row>;
  constructor(columnNames: ReadonlyArray<string>, rows: ReadonlyArray<Row>) {
    this.columnNames = columnNames;
    this.rows = rows;
  }
  raw(): IterableIterator<Row> {
    return this.rows.values();
  }
  toArray(): ReadonlyArray<Record<string, SqlStorageValue>> {
    return this.rows.map((row) =>
      Object.fromEntries(this.columnNames.map((name, index) => [name, row[index] ?? null]))
    );
  }
  one(): Record<string, SqlStorageValue> {
    const [first, ...others] = this.toArray();

    if (first === undefined || others.length > 0) throw new Error("Expected exactly one row");

    return first;
  }
}

class Sql {
  private readonly database: Database;
  constructor(database: Database) {
    this.database = database;
  }
  exec(statement: string, ...bindings: ReadonlyArray<SqlStorageValue>): Rows {
    if (bindings.length > maximumBindings) {
      throw new Error(`Durable Objects bind at most ${maximumBindings} parameters`);
    }

    if (new TextEncoder().encode(statement).length > maximumStatementBytes) {
      throw new Error(
        `Durable Objects accept statements of at most ${maximumStatementBytes} bytes`
      );
    }

    const { earlier, last } = parse(statement);

    for (const each of earlier) this.database.run(each);

    const prepared = this.database.query(withRealNumbers(last, bindings));

    const rows = prepared.values(
      ...bindings.map((value) =>
        Predicate.isString(value) || Predicate.isNumber(value) || value === null
          ? value
          : new Uint8Array(value)
      )
    );

    if (prepared.columnNames.length > maximumColumns) {
      throw new Error(`Durable Objects return at most ${maximumColumns} columns`);
    }

    return new Rows(
      prepared.columnNames,
      rows.map((row) => row.map(cell))
    );
  }
  get databaseSize(): number {
    return Number(
      this.exec(
        "SELECT page_count*page_size AS bytes FROM pragma_page_count(),pragma_page_size()"
      ).one()["bytes"]
    );
  }
}

type Transaction = { readonly rollback: () => void };

export class InProcessStorage {
  readonly database: Database;
  readonly sql: Sql;
  alarm = Option.none<number>();
  private depth = 0;
  constructor(schema: Option.Option<Uint8Array> = Option.none()) {
    this.database = Option.match(schema, {
      onNone: () => new Database(":memory:"),
      onSome: (image) => Database.deserialize(image),
    });
    this.sql = new Sql(this.database);
    this.database.run("PRAGMA foreign_keys=ON");
  }
  getAlarm(): ReturnType<DurableObjectStorage["getAlarm"]> {
    return Promise.resolve(Option.getOrNull(this.alarm));
  }
  setAlarm(instant: number | Date): Promise<void> {
    this.alarm = Option.some(Number(instant));

    return Promise.resolve();
  }
  deleteAlarm(): Promise<void> {
    this.alarm = Option.none();

    return Promise.resolve();
  }
  deleteAll(): Promise<void> {
    this.database.run("PRAGMA foreign_keys=OFF");

    const drops = this.sql.exec(
      "SELECT 'DROP '||type||' \"'||name||'\"' FROM sqlite_schema WHERE type IN ('view','table') AND name NOT LIKE 'sqlite_%' ORDER BY type DESC"
    );

    for (const [drop] of drops.raw()) {
      if (Predicate.isString(drop)) this.database.run(drop);
    }

    this.database.run("PRAGMA foreign_keys=ON");

    return this.deleteAlarm();
  }
  sync(): Promise<void> {
    return Promise.resolve();
  }
  transactionSync<Result>(body: () => Result): Result {
    const { rollback, release } = this.savepoint();

    try {
      return body();
    } catch (cause) {
      rollback();
      throw cause;
    } finally {
      release();
    }
  }
  transaction<Result>(body: (transaction: Transaction) => Promise<Result>): Promise<Result> {
    const { rollback, release } = this.savepoint();

    return body({ rollback })
      .catch((cause: unknown) => {
        rollback();
        throw cause;
      })
      .finally(release);
  }
  private savepoint(): Transaction & { readonly release: () => void } {
    const name = `in_process_${this.depth}`;
    const alarm = this.alarm;
    this.depth += 1;
    this.database.run(`SAVEPOINT ${name}`);

    return {
      rollback: (): void => {
        this.database.run(`ROLLBACK TO ${name}`);
        this.alarm = alarm;
      },
      release: (): void => {
        this.database.run(`RELEASE ${name}`);
        this.depth -= 1;
      },
    };
  }
}

export const asDurableObjectStorage = (
  storage: InProcessStorage
): InProcessStorage & DurableObjectStorage => {
  const accepts = (value: InProcessStorage): value is InProcessStorage & DurableObjectStorage =>
    value.sql.databaseSize >= 0;

  if (!accepts(storage)) throw new Error("In-process storage did not open");

  return storage;
};
