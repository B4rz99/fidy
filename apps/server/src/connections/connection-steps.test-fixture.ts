import type { Miniflare } from "miniflare";
import { Effect, Schema } from "effect";
import { ConnectInstitutionResult } from "./model.pure";
import type { SynchronizationWork } from "./connections-contract";
import {
  type NativeSubject,
  alice,
  nativeBrowserWrite,
} from "~/test-support/financial-user-store.test-fixture";
import { native } from "~/test-support/user-store.test-fixture";

type Caller = Parameters<typeof nativeBrowserWrite>[0] & Readonly<{ runtime: Miniflare }>;

type Target = Readonly<{
  fetch: (
    input: string,
    init?: { method: string; body: string }
  ) => Promise<{ status: number; text: () => Promise<string> }>;
}>;

const BankStatus = Schema.Struct({
  calls: Schema.Int,
  revocations: Schema.Int,
  lastRevoked: Schema.optionalKey(Schema.String),
  state: Schema.optionalKey(Schema.String),
}).pipe(Schema.fromJsonString);

const Started = Schema.Struct({ data: ConnectInstitutionResult });

export const connectBody = { institutionId: "bancolombia" };

export const workOf = (jobId: string): Readonly<Record<keyof SynchronizationWork, string>> => ({
  kind: "connection-synchronization",
  userId: alice.user,
  jobId,
});

export const tellBank = Effect.fn(function* (
  bank: Target,
  command: "release" | "repeat" | "allow-cleanup" | "hold-cleanup"
) {
  const reply = yield* native(() => bank.fetch("https://fixture.invalid/" + command));
  yield* native(() => reply.text());
});

export const askBank = Effect.fn(function* (bank: Target, query = "") {
  const reply = yield* native(() => bank.fetch("https://fixture.invalid/status" + query));

  return yield* Schema.decodeEffect(BankStatus)(yield* native(() => reply.text()));
});

type CallbackResult = Readonly<{ code: string } | { error: string }>;

type Steps = Readonly<{
  request: ReturnType<typeof nativeBrowserWrite>;
  start: ReturnType<ReturnType<typeof nativeBrowserWrite>>;
  attempt: Effect.Effect<string, Schema.SchemaError>;
  prepare: Effect.Effect<Readonly<{ begun: Response; state: string }>, Schema.SchemaError>;
  callback: (
    subject: NativeSubject,
    result: CallbackResult & Readonly<{ state: string }>
  ) => Effect.Effect<number>;
  authorize: (
    result: CallbackResult
  ) => Effect.Effect<Readonly<{ state: string; status: number }>, Schema.SchemaError>;
}>;

export const connectionSteps = ({
  journey,
  bank,
}: Readonly<{ journey: Caller; bank: Target }>): Steps => {
  const request = nativeBrowserWrite(journey);

  const start = request(alice, { path: "/connections", method: "POST", body: connectBody });

  const attempt = Effect.gen(function* () {
    const started = yield* start;

    const { data } = yield* Schema.decodeUnknownEffect(Schema.toCodecJson(Started))(
      yield* native(() => started.json())
    );

    if (data.type !== "continue_in_browser") return yield* Effect.die("The User is connected");

    return new URL(data.continuation.url).searchParams.get("attempt") ?? "";
  });

  const prepare = Effect.gen(function* () {
    const begun = yield* request(alice, {
      path: "/web/connections/begin",
      method: "POST",
      body: { attempt: yield* attempt },
    });

    return { begun, state: (yield* askBank(bank)).state ?? "" };
  });

  const callback: Steps["callback"] = (subject, result) =>
    native(() =>
      journey.runtime.dispatchFetch(
        "https://api.fidyapp.com/connections/bancolombia/sandbox/callback?" +
          new URLSearchParams(result).toString(),
        { headers: { cookie: "__Host-fidy_session=" + subject.bearer }, redirect: "manual" }
      )
    ).pipe(Effect.map((reply) => reply.status));

  const authorize = Effect.fn(function* (result: CallbackResult) {
    const { state } = yield* prepare;

    return { state, status: yield* callback(alice, { ...result, state }) };
  });

  return { request, start, attempt, prepare, callback, authorize };
};

export const synchronize = ({
  store,
  jobId,
}: Readonly<{ store: Target; jobId: string }>): Effect.Effect<number> =>
  native(() =>
    store.fetch("https://user.invalid/work/connection-synchronization", {
      method: "POST",
      body: JSON.stringify(workOf(jobId)),
    })
  ).pipe(Effect.map((reply) => reply.status));
