import { DurableObject } from "cloudflare:workers";
import { Clock, Effect, Option, Schema } from "effect";
import { cloudflareWorkerTelemetry } from "~/runtime/telemetry/telemetry";
import { settledRowsOf } from "~/test-support/settled-rows.test-fixture";
import { coreQueue } from "./queue-runtime";

type Environment = Readonly<{ OWNER: DurableObjectNamespace<QueueRecorder>; WORK: Queue }>;

const Work = Schema.Struct({
  version: Schema.Literal(1),
  userId: Schema.String,
  submissionId: Schema.String,
});

type Work = typeof Work.Type;

const Offer = Schema.Struct({ userId: Schema.String, backlog: Schema.Int });

const decodeOffer = Schema.decodeUnknownPromise(Offer);

const maximumSendBatch = 100,
  submissionDigits = 12;

const unavailable = (): Promise<never> =>
  Promise.reject(new Error("Synthetic unavailable Workflow"));

const instance = (id: string): WorkflowInstance => ({
  id,
  pause: unavailable,
  resume: unavailable,
  terminate: unavailable,
  restart: unavailable,
  delete: unavailable,
  sendEvent: unavailable,
  subscribe: unavailable,
  status: () => Promise.resolve({ status: "running" }),
});

const now = (): number => Effect.runSync(Clock.currentTimeMillis);

export class QueueRecorder extends DurableObject {
  private readonly settledRows = settledRowsOf(this.ctx.storage);
  private readonly sql = this.ctx.storage.sql;
  constructor(state: DurableObjectState, env: Environment) {
    super(state, env);
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS statements(id TEXT PRIMARY KEY,queued_at_ms INTEGER)"
    );
    this.sql.exec("CREATE TABLE IF NOT EXISTS outage(id TEXT PRIMARY KEY)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS deliveries(id TEXT,attempt INTEGER)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS dead_letters(id TEXT)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS handoffs(id TEXT,completed_at_ms INTEGER)");
  }
  offer(userId: string, backlog: number): Work[] {
    this.sql.exec("DELETE FROM outage");

    return Array.from({ length: backlog }, (_, index) => {
      const submissionId = `20000000-0000-4000-8000-${String(index).padStart(submissionDigits, "0")}`;

      const added = this.sql
        .exec("INSERT OR IGNORE INTO statements VALUES(?,?) RETURNING 1", submissionId, now())
        .toArray();

      if (added.length > 0 && index === backlog / 2) {
        this.sql.exec("INSERT INTO outage VALUES(?)", submissionId);
      }

      return { version: 1, userId, submissionId };
    });
  }
  record(id: string, attempt: number, dead: boolean): void {
    if (dead) this.sql.exec("INSERT INTO dead_letters VALUES(?)", id);
    else this.sql.exec("INSERT INTO deliveries VALUES(?,?)", id, attempt);
  }
  create(id: string): void {
    const [refused] = this.sql
      .exec(
        "SELECT 1 FROM outage WHERE ?1 LIKE '%'||id UNION ALL SELECT 1 FROM handoffs WHERE id=?1",
        id
      )
      .toArray();

    if (refused !== undefined) throw Error("Synthetic refused Workflow");
    this.sql.exec("INSERT INTO handoffs VALUES(?,?)", id, now());
  }
  exists(id: string): boolean {
    return this.sql.exec("SELECT 1 FROM handoffs WHERE id=?", id).toArray().length > 0;
  }
  override fetch(request: Request): Promise<Response> {
    return Option.getOrElse(this.settledRows.answer(request), () =>
      Promise.resolve(new Response(null, { status: 200 }))
    );
  }
}

const workflow = (owner: DurableObjectStub<QueueRecorder>): Workflow => ({
  create: (options): Promise<WorkflowInstance> => {
    const id = options?.id ?? "missing";

    return owner.create(id).then(() => instance(id));
  },
  get: (id) => owner.exists(id).then((exists) => (exists ? instance(id) : unavailable())),
  createBatch: unavailable,
  deleteBatch: unavailable,
});

const consume = coreQueue(cloudflareWorkerTelemetry);

const receive = Effect.fnUntraced(function* (batch: MessageBatch<unknown>, env: Environment) {
  const dead = batch.queue === "recovery-dead";

  const works = batch.messages.map((message) => ({
    attempt: message.attempts,
    work: Schema.decodeUnknownSync(Work)(message.body),
  }));

  yield* Effect.forEach(
    works,
    ({ work, attempt }) =>
      Effect.tryPromise(() =>
        env.OWNER.getByName(work.userId).record(work.submissionId, attempt, dead)
      ),
    { discard: true }
  );

  const [first] = works;

  if (dead || first === undefined) return;

  yield* consume(batch, {
    RELEASE_GIT_SHA: "synthetic-proof",
    USER_STORE: env.OWNER,
    STATEMENT_EXTRACTION_WORKFLOW: workflow(env.OWNER.getByName(first.work.userId)),
  });
});

const offer = Effect.fnUntraced(function* (request: Request, env: Environment) {
  const { userId, backlog } = yield* Effect.tryPromise(() => request.json().then(decodeOffer));
  const works = yield* Effect.tryPromise(() => env.OWNER.getByName(userId).offer(userId, backlog));

  const messages = works.map((body) => ({ body }));

  const pages = Array.from({ length: Math.ceil(backlog / maximumSendBatch) }, (_, index) =>
    messages.slice(index * maximumSendBatch, (index + 1) * maximumSendBatch)
  );

  yield* Effect.forEach(pages, (page) => Effect.tryPromise(() => env.WORK.sendBatch(page)), {
    discard: true,
  });

  return new Response(null, { status: 202 });
});

export default {
  fetch: (request: Request, env: Environment): Promise<Response> =>
    Effect.runPromise(offer(request, env)),
  queue: (batch: MessageBatch<unknown>, env: Environment): Promise<void> =>
    Effect.runPromise(receive(batch, env)),
};
