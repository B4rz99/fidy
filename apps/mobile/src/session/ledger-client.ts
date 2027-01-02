import {
  type CanonicalSuccess,
  FidyApi,
  TokenAuthorizationClientAnonymousLive,
  type Transaction,
  TransactionQueryValues,
} from "@fidy/server/client";
import { Clock, Effect, Layer, Option, Random, Schedule, Schema, type Scope } from "effect";
import { SecureRandom } from "effect/crypto";
import { HttpApiClient } from "effect/http-api";
import type { AtomRegistry } from "effect/reactivity";
import { BearerMissing, BearerTransport } from "@/transport/http";
import { retryLimited } from "@/transport/limits";
import type { SessionFailure } from "./contract";
import { ApiOrigin, type WebSessionOwner } from "./owner";

export type LedgerClient = Pick<
  HttpApiClient.ForApi<typeof FidyApi, BearerMissing>,
  | "transactions"
  | "categories"
  | "ingestion"
  | "budgets"
  | "recurring"
  | "recurringPlans"
  | "notices"
>;

export const makeLedgerClient: Effect.Effect<
  LedgerClient,
  never,
  BearerTransport | ApiOrigin | Scope.Scope
> = Effect.gen(function* () {
  const transport = yield* BearerTransport;
  const authorization = yield* Layer.build(TokenAuthorizationClientAnonymousLive);
  const baseUrl = yield* ApiOrigin;
  const options = { httpClient: transport.client, baseUrl } as const;

  return yield* Effect.all({
    transactions: HttpApiClient.group(FidyApi, { ...options, group: "transactions" }),
    categories: HttpApiClient.group(FidyApi, { ...options, group: "categories" }),
    ingestion: HttpApiClient.group(FidyApi, { ...options, group: "ingestion" }),
    budgets: HttpApiClient.group(FidyApi, { ...options, group: "budgets" }),
    recurring: HttpApiClient.group(FidyApi, { ...options, group: "recurring" }),
    recurringPlans: HttpApiClient.group(FidyApi, { ...options, group: "recurringPlans" }),
    notices: HttpApiClient.group(FidyApi, { ...options, group: "notices" }),
  }).pipe(Effect.provideContext(authorization));
});

export type SessionOf = Readonly<{
  owner: WebSessionOwner["Service"];
  registry: AtomRegistry.AtomRegistry;
}>;

export const ifStillCurrent = <A, E>({
  owner,
  registry,
  request,
}: SessionOf & Readonly<{ request: Effect.Effect<A, E> }>): Effect.Effect<A, E | BearerMissing> =>
  Effect.flatMap(owner.registry, (current): Effect.Effect<A, E | BearerMissing> =>
    current === registry ? request : Effect.fail(BearerMissing.make({}))
  );

export const historyPageSize = 50;

const continuation = Schema.decodeUnknownOption(
  Schema.Struct({ query: Schema.Struct({ cursor: TransactionQueryValues.fields.cursor }) })
);

type HistoryPage = CanonicalSuccess<"transactions.listTransactions">;

type HistoryError = Effect.Error<ReturnType<LedgerClient["transactions"]["listTransactions"]>>;

const historyTools: ReadonlyArray<string> = [
  "transactions.listTransactions",
  "transactions.searchTransactions",
];

export const nextCursor = (page: HistoryPage): Option.Option<string> =>
  Option.fromUndefinedOr(
    page.next.find((suggestion) => "tool" in suggestion && historyTools.includes(suggestion.tool))
  ).pipe(
    Option.flatMap((suggestion) => ("args" in suggestion ? suggestion.args : Option.none())),
    Option.flatMap(continuation),
    Option.map(({ query }) => query.cursor)
  );

export type HistorySelection = Readonly<{
  text: Option.Option<string>;
  filter: Partial<
    Pick<
      typeof TransactionQueryValues.Type,
      "from" | "to" | "categoryId" | "direction" | "submissionId"
    >
  >;
}>;

export const allHistory: HistorySelection = { text: Option.none(), filter: {} };

export const readHistoryPage = ({
  client: { transactions },
  session,
  cursor,
  selection: { text, filter },
}: Readonly<{
  client: LedgerClient;
  session: SessionOf;
  cursor: Option.Option<string>;
  selection: HistorySelection;
}>): Effect.Effect<HistoryPage, HistoryError> => {
  const query = {
    limit: historyPageSize,
    ...filter,
    ...Option.match(cursor, { onNone: () => ({}), onSome: (value) => ({ cursor: value }) }),
  };

  return text.pipe(
    Option.match({
      onNone: () => transactions.listTransactions({ query }),
      onSome: (searched) => transactions.searchTransactions({ query: { ...query, q: searched } }),
    }),
    (request) => ifStillCurrent({ ...session, request }),
    retryLimited
  );
};

type Transactions = LedgerClient["transactions"];

type WriteFailure = Effect.Error<
  ReturnType<
    | Transactions["createTransaction"]
    | Transactions["updateTransaction"]
    | Transactions["deleteTransaction"]
  >
>;

const finalFailures: ReadonlyArray<string> = [
  "BearerMissing",
  "ConsentRequired",
  "NotFound",
  "PaywallRequired",
  "QuotaExhausted",
  "ScopeMissing",
  "Unauthenticated",
  "UserActionRequired",
  "ValidationFailed",
] satisfies ReadonlyArray<WriteFailure["_tag"]>;

export const isUnanswered = ({ _tag }: Pick<WriteFailure | SessionFailure, "_tag">): boolean =>
  !finalFailures.includes(_tag);

const unansweredRetries = 3;

export const retryUnanswered = <A, E extends Pick<WriteFailure | SessionFailure, "_tag">, R>(
  request: Effect.Effect<A, E, R>
): Effect.Effect<A, E, R> =>
  Effect.retry(request, {
    while: isUnanswered,
    schedule: Schedule.exponential("1 second"),
    times: unansweredRetries,
  });

export const newRetryKey = Effect.zipWith(
  Clock.currentTimeMillis,
  Random.nextInt,
  (now, random) => `${now}_${random}`
);

const uuidBytes = 16;

const largestByte = 255;

export const newUuid = Random.nextIntBetween(0, largestByte).pipe(
  Effect.replicateEffect(uuidBytes),
  Effect.flatMap((bytes) => SecureRandom.make(() => Uint8Array.from(bytes)).uuidV4())
);

export const withPage = ({
  transactions,
  page,
}: Readonly<{
  transactions: ReadonlyArray<Transaction>;
  page: HistoryPage;
}>): ReadonlyArray<Transaction> => {
  if (page.restarted === true) return page.data;

  const known = new Set(transactions.map(({ id }) => id));

  return [...transactions, ...page.data.filter(({ id }) => !known.has(id))];
};
