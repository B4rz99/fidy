import {
  type CanonicalQueryFailure,
  type CanonicalQueryState,
  presentCanonicalQuery,
} from "@/transport/canonical-query";
import {
  CreateManualPATPayload,
  type FidyClient,
  type IssuedPAT,
  makeFidyClient,
  makeSubscriptionEnrollmentClient,
  makeWebAuthClient,
} from "@/transport/client";
import {
  HostedTurnReceipt,
  HostedTurnRequest,
  makeHostedTurnClient,
} from "@/transport/hosted-turn-client";
import { it } from "@effect/vitest";
import { SubmitForExtractionInput } from "@fidy/server/ingestion-contract";
import {
  Cause,
  Data,
  DateTime,
  Deferred,
  Effect,
  Exit,
  Option,
  Predicate,
  Redacted,
  Result,
  Schema,
} from "effect";
import { FetchHttpClient, type HttpClientRequest, UrlParams } from "effect/http";
import { type AsyncResult, type Atom, AtomRegistry } from "effect/reactivity";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { atomReaches } from "../support/transitions";
import {
  apiOrigin,
  nativeBody,
  nativeFetch,
  standInNetwork,
  transportError,
} from "./stand-in-http";

const uuid = (last: number): string => `20000000-0000-4000-8000-00000000000${last}`;

const upgradeUrl = "https://app.fidyapp.com/upgrade";

const upgradeReply = (): Response => Response.json({ data: { url: upgradeUrl }, next: [] });

const validationFailed = {
  error: { code: "validation_failed", message: "Check the period.", fields: [] },
  next: [],
};

const unauthenticated = {
  error: { code: "unauthenticated", message: "Sign in again." },
  next: [],
};

const { Failure, Ready } = Data.taggedEnum<CanonicalQueryState<unknown, unknown>>();

const { BoundaryFailure, DeclaredFailure, Interrupted } =
  Data.taggedEnum<CanonicalQueryFailure<unknown>>();

const declaredFailure = (body: typeof unauthenticated): CanonicalQueryFailure<unknown> => {
  const detail: unknown = expect.objectContaining(body.error);

  return DeclaredFailure({ error: expect.objectContaining({ error: detail }) });
};

const unendedSession = (): AbortSignal => new AbortController().signal;

const jsonOf = (state: unknown): string => JSON.stringify(state);

const statement = {
  idempotencyKey: uuid(1),
  reference: { byteLength: 321, sha256: "ab".repeat(32), stagingId: uuid(2) },
};

const receipt = { turnId: uuid(6), receipt: "0a".repeat(32) };

const stagedStatement = Schema.decodeSync(SubmitForExtractionInput)(statement);

const deliveredTurn = Schema.decodeSync(HostedTurnReceipt)(receipt);

const question = Schema.decodeSync(HostedTurnRequest)({ text: "¿Cuánto gasté?" });

const reviewedPAT = Schema.decodeSync(CreateManualPATPayload)({
  requestId: uuid(5),
  grant: {
    recipientLabel: "Mi agente",
    scopes: ["read"],
    lifetimeDays: 7,
    reviewExpiresAt: "2026-11-12T00:10:00.000Z",
  },
});

class PATReply extends Data.TaggedClass("PAT")<
  Omit<(typeof IssuedPAT.Encoded)["pat"], "_tag"> & Readonly<{ idleExpiresAt: string }>
> {}

const makeRegistry = Effect.acquireRelease(
  Effect.sync(() => AtomRegistry.make()),
  (registry) => Effect.sync(() => registry.dispose())
);

const sentBody = ({ body }: HttpClientRequest.HttpClientRequest): Option.Option<Schema.Json> =>
  Predicate.isTagged(body, "Uint8Array")
    ? Schema.decodeOption(Schema.fromJsonString(Schema.Json))(new TextDecoder().decode(body.body))
    : Option.none();

type Submission<Input, A, E> = Readonly<{
  registry: AtomRegistry.AtomRegistry;
  mutation: Atom.Writable<AsyncResult.AsyncResult<A, E>, Input>;
  input: Input;
}>;

const submit = <Input, A, E>({
  registry,
  mutation,
  input,
}: Submission<Input, A, E>): Effect.Effect<A, E> =>
  Effect.gen(function* () {
    registry.mount(mutation);
    registry.set(mutation, input);

    return yield* AtomRegistry.getResult(registry, mutation, { suspendOnWaiting: true });
  });

const marchTransactions = (
  client: FidyClient
): ReturnType<typeof client.query<"transactions", "listTransactions">> =>
  client.query("transactions", "listTransactions", {
    query: {
      from: DateTime.makeUnsafe("2026-03-01T00:00:00-05:00"),
      to: DateTime.makeUnsafe("2026-04-01T09:30:00.250+09:00"),
    },
  });

const info = vi.fn<(...entries: ReadonlyArray<unknown>) => void>();

const recordedDefects = (): ReadonlyArray<unknown> =>
  info.mock.calls.filter(([name]) => name === "fidy.browser.defect").map(([, record]) => record);

beforeEach(() => {
  vi.spyOn(console, "info").mockImplementation(info);
});

afterEach(() => {
  vi.restoreAllMocks();
});

it.effect("reads the upgrade destination once and keeps it inside its registry", () =>
  Effect.gen(function* () {
    const network = standInNetwork(({ count }) =>
      count === 1 ? Effect.succeed(upgradeReply()) : Effect.never
    );

    const client = makeFidyClient({ apiOrigin, httpClient: network.layer });
    const query = client.query("subscription", "getUpgradeUrl", {});
    const loaded = yield* makeRegistry;
    loaded.mount(query);
    expect(yield* AtomRegistry.getResult(loaded, query)).toStrictEqual({
      data: { url: new URL(upgradeUrl) },
      next: [],
    });
    expect(network.requests.map(({ method, url }) => [method, url])).toStrictEqual([
      ["GET", `${apiOrigin}/subscription/upgrade-url`],
    ]);
    const other = yield* makeRegistry;
    expect(presentCanonicalQuery(other.get(query))._tag).toBe("Initial");
    expect(presentCanonicalQuery(loaded.get(query))._tag).toBe("Ready");
  })
);

it.effect("tells declared, malformed, unreachable and interrupted first reads apart", () =>
  Effect.gen(function* () {
    let answer: ReturnType<Parameters<typeof standInNetwork>[0]> = Effect.never;
    const onAuthenticationExpired = vi.fn();
    const network = standInNetwork(() => answer);

    const client = makeFidyClient({
      apiOrigin,
      httpClient: network.layer,
      observer: { onAuthenticationExpired },
    });

    const query = marchTransactions(client);
    const registry = yield* makeRegistry;

    const read = Effect.fnUntraced(function* (next: typeof answer) {
      answer = next;
      registry.refresh(query);
      registry.mount(query);

      const settled = yield* atomReaches(
        registry,
        query,
        (result) => !result.waiting && !Predicate.isTagged(result, "Initial")
      );

      return presentCanonicalQuery(settled);
    });

    const failed = (
      failure: CanonicalQueryFailure<unknown>
    ): CanonicalQueryState<unknown, unknown> => Failure({ failure, waiting: false });

    const declared = yield* read(Effect.succeed(Response.json(validationFailed, { status: 400 })));
    expect(declared).toStrictEqual(failed(declaredFailure(validationFailed)));
    expect(recordedDefects()).toStrictEqual([]);
    expect(onAuthenticationExpired).not.toHaveBeenCalled();
    const malformed = yield* read(Effect.succeed(Response.json({ data: "secret", next: [] })));
    expect(malformed).toStrictEqual(failed(BoundaryFailure()));
    expect(recordedDefects()).toMatchObject([{ error: "invalid_response" }]);

    const undecoded = yield* AtomRegistry.getResult(registry, query).pipe(
      Effect.sandbox,
      Effect.flip,
      Effect.map((cause) => cause.pipe(Cause.findDefect, Result.getSuccess))
    );

    expect(Option.exists(undecoded, Schema.isSchemaError)).toBe(true);
    const unreachable = yield* read(transportError().pipe(Effect.fail));
    expect(unreachable).toStrictEqual(failed(BoundaryFailure()));
    expect(yield* Effect.exit(AtomRegistry.getResult(registry, query))).toStrictEqual(
      Exit.die(transportError())
    );
    expect(yield* read(Effect.interrupt)).toStrictEqual(failed(Interrupted()));
    expect(recordedDefects()).toHaveLength(1);
    const expired = yield* read(Effect.succeed(Response.json(unauthenticated, { status: 401 })));
    expect(expired).toStrictEqual(failed(declaredFailure(unauthenticated)));
    expect(onAuthenticationExpired).toHaveBeenCalledTimes(1);
  })
);

it.effect("keeps showing the Transactions of a period while refreshes fail and recover", () =>
  Effect.gen(function* () {
    const release = yield* Deferred.make<void>();

    const network = standInNetwork(({ count }) => {
      if (count === 1) return Effect.succeed(Response.json({ data: [], next: [] }));

      return count === 2
        ? Effect.as(Deferred.await(release), Response.json(validationFailed, { status: 400 }))
        : Effect.succeed(Response.json({ data: [], next: [], restarted: true }));
    });

    const query = marchTransactions(makeFidyClient({ apiOrigin, httpClient: network.layer }));
    const registry = yield* makeRegistry;
    registry.mount(query);
    const value = yield* AtomRegistry.getResult(registry, query);
    expect(value).toStrictEqual({ data: [], next: [] });
    const sent = Option.getOrThrow(Option.fromUndefinedOr(network.requests[0]));
    expect(["from", "to"].map((bound) => UrlParams.getFirst(sent.urlParams, bound))).toStrictEqual([
      Option.some("2026-03-01T05:00:00.000Z"),
      Option.some("2026-04-01T00:30:00.250Z"),
    ]);
    registry.refresh(query);
    expect(presentCanonicalQuery(registry.get(query))).toStrictEqual(
      Ready({ value, waiting: true, refreshFailure: Option.none() })
    );
    yield* Deferred.succeed(release, undefined);
    const failed = yield* atomReaches(registry, query, (result) => !result.waiting);
    expect(presentCanonicalQuery(failed)).toStrictEqual(
      Ready({
        value,
        waiting: false,
        refreshFailure: Option.some(declaredFailure(validationFailed)),
      })
    );
    registry.refresh(query);
    const recovered = yield* AtomRegistry.getResult(registry, query, { suspendOnWaiting: true });
    expect(recovered).toStrictEqual({ data: [], next: [], restarted: true });
    expect(network.requests).toHaveLength(3);
  })
);

it.effect("keeps an unavailable processing Consent read failed until a refresh is answered", () =>
  Effect.gen(function* () {
    const granted = { status: "Granted", decisionReference: "decision-1", withdrawal: null };
    const release = yield* Deferred.make<void>();

    const network = standInNetwork(({ count }) =>
      count === 1
        ? Effect.succeed(Response.json({ error: "unavailable" }, { status: 503 }))
        : Effect.as(Deferred.await(release), Response.json(granted))
    );

    const client = makeWebAuthClient({ apiOrigin, httpClient: network.layer });
    const query = client.query("processingConsent", "status", {});
    const registry = yield* makeRegistry;
    registry.mount(query);
    const settled = yield* atomReaches(registry, query, (result) => !result.waiting);
    expect(presentCanonicalQuery(settled)).toStrictEqual(
      Failure({ failure: BoundaryFailure(), waiting: false })
    );
    expect(network.requests).toHaveLength(1);
    registry.refresh(query);
    expect(presentCanonicalQuery(registry.get(query))).toStrictEqual(
      Failure({ failure: BoundaryFailure(), waiting: true })
    );
    yield* Deferred.succeed(release, undefined);
    const answered = yield* AtomRegistry.getResult(registry, query, { suspendOnWaiting: true });
    expect(answered).toStrictEqual(granted);
    expect(network.requests).toHaveLength(2);
  })
);

it.effect("submits a staged statement and redacts the one-time bearer of a manual PAT", () =>
  Effect.gen(function* () {
    const bearer = "fin_abcdefgh_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

    const submission = {
      id: uuid(3),
      sourceFormat: "csv",
      parserRevision: "1",
      submittedAt: "2026-11-12T00:00:00.000Z",
      status: "queued",
    };

    const pat = new PATReply({
      id: uuid(4),
      shortId: "abcdefgh",
      recipientLabel: "Mi agente",
      scopes: ["read"],
      lifetimeDays: 7,
      createdAt: "2026-11-12T00:00:00.000Z",
      expiresAt: "2026-11-19T00:00:00.000Z",
      idleExpiresAt: "2026-11-19T00:00:00.000Z",
      lastUsedAt: null,
      revokedAt: null,
    });

    const network = standInNetwork(({ request }) =>
      Effect.succeed(
        request.url.endsWith("/pats")
          ? Response.json({ data: { pat, bearer }, next: [] })
          : Response.json({ data: submission, next: [] }, { status: 202 })
      )
    );

    const client = makeFidyClient({ apiOrigin, httpClient: network.layer });
    const registry = yield* makeRegistry;

    const queued = yield* submit({
      registry,
      mutation: client.mutation("ingestion", "submitForExtraction"),
      input: { payload: stagedStatement },
    });

    expect(queued.data.status).toBe("queued");
    expect(network.requests.map(({ method, url }) => [method, url])).toStrictEqual([
      ["POST", `${apiOrigin}/ingestion/statements`],
    ]);
    expect(network.requests.map(sentBody)).toStrictEqual([Option.some(statement)]);

    const creation = client.mutation("pats", "createManualPAT");

    const issued = yield* submit({
      registry,
      mutation: creation,
      input: { payload: reviewedPAT },
    });

    expect(Redacted.value(issued.data.bearer)).toBe(bearer);
    const state = jsonOf(registry.get(creation));
    expect(state).toContain("Mi agente");
    expect(state).not.toContain(bearer);
  })
);

it.effect("carries a hosted turn through its channel and rechecks the session on a 401", () =>
  Effect.gen(function* () {
    const processing = { status: "processing", turnId: uuid(6) };

    const replies = [
      Response.json(processing, { status: 202 }),
      Response.json(processing, { status: 202 }),
      Response.json({ status: "completed" }),
    ];

    const network = standInNetwork(({ count }) =>
      Effect.succeed(
        replies[count - 1] ?? Response.json({ status: "unauthenticated" }, { status: 401 })
      )
    );

    const recheck = vi.fn();

    const client = makeHostedTurnClient({
      apiOrigin,
      httpClient: network.layer,
      session: { binding: uuid(7), signal: unendedSession(), recheck },
    });

    const registry = yield* makeRegistry;
    const propose = client.mutation("hostedTurn", "propose");
    const input = { payload: question };
    expect(yield* submit({ registry, mutation: propose, input })).toStrictEqual(processing);
    expect(
      yield* submit({
        registry,
        mutation: client.mutation("hostedTurn", "progress"),
        input: { payload: { turnId: deliveredTurn.turnId } },
      })
    ).toStrictEqual(processing);
    expect(
      yield* submit({
        registry,
        mutation: client.mutation("hostedTurn", "acknowledge"),
        input: { payload: deliveredTurn },
      })
    ).toStrictEqual({ status: "completed" });
    expect(network.requests.map(({ method, url }) => [method, url])).toStrictEqual([
      ["POST", `${apiOrigin}/web/hosted-turns`],
      ["POST", `${apiOrigin}/web/hosted-turns/progress`],
      ["POST", `${apiOrigin}/web/hosted-turns/delivery`],
    ]);
    expect(network.requests.map(sentBody)).toStrictEqual([
      Option.some({ text: "¿Cuánto gasté?" }),
      Option.some({ turnId: uuid(6) }),
      Option.some(receipt),
    ]);
    const bindings = network.requests.map(({ headers }) => headers["fidy-session-binding"]);
    expect(bindings).toStrictEqual([uuid(7), uuid(7), uuid(7)]);
    expect(recheck).not.toHaveBeenCalled();
    const refused = yield* Effect.exit(submit({ registry, mutation: propose, input }));
    expect(refused).toStrictEqual(Exit.fail({ status: "unauthenticated" }));
    expect(recheck).toHaveBeenCalledTimes(1);
  })
);

it.effect("ends Subscription enrollment work once and admits none after disposal", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const interrupted = vi.fn<() => void>();
    const network = standInNetwork(() => Effect.never);
    const client = makeSubscriptionEnrollmentClient({ apiOrigin, httpClient: network.layer });

    const work = client.execute(() =>
      Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Effect.never),
        Effect.onInterrupt(() => Effect.sync(interrupted))
      )
    );

    const settled = Promise.allSettled([work]);
    yield* Deferred.await(started);
    expect(client.signal.aborted).toBe(false);
    yield* Effect.tryPromise(() => Promise.all([client.dispose(), client.dispose()]));
    expect(yield* Effect.tryPromise(() => settled)).toMatchObject([{ status: "rejected" }]);
    expect(interrupted).toHaveBeenCalledTimes(1);
    expect(client.signal.aborted).toBe(true);
    const later = vi.fn(() => Effect.void);
    const refusal = yield* Effect.flip(Effect.tryPromise(() => client.execute(later)));
    expect(Predicate.isTagged(refusal.cause, "EnrollmentClientDisposed")).toBe(true);
    expect(later).not.toHaveBeenCalled();
  })
);

it.effect("logs out on a 204 whose native body never finishes cancelling", () =>
  Effect.gen(function* () {
    const body = nativeBody();

    const reply = Object.defineProperty(new Response(null, { status: 204 }), "body", {
      value: body.response.body,
    });

    const registry = yield* makeRegistry;
    const client = makeWebAuthClient({ apiOrigin });

    const loggedOut = yield* submit({
      registry,
      mutation: client.runtime.fn<void>()(() =>
        client.pipe(
          Effect.flatMap((webAuth) => webAuth.browserLogin.logout()),
          Effect.provideService(
            FetchHttpClient.Fetch,
            nativeFetch(() => Promise.resolve(reply))
          )
        )
      ),
      input: undefined,
    });

    expect(loggedOut).toBeUndefined();
    expect([body.cancellations(), body.response.body?.locked]).toStrictEqual([1, false]);
  })
);
