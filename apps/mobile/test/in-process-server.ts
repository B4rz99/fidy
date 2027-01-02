import {
  AppLoginApi,
  AuthenticatedAppPairing,
  BrowserLoginPairingInvalidApi,
  type CanonicalInput,
  Category,
  FidyApi,
  HostedTurnApi,
  type ListedNotice,
  type PendingBrowserLoginPairing,
  ProviderRefusal,
  type StartAppProviderAuthentication,
  StartedBrowserLoginPairing,
  type Transaction,
  TransactionId,
  type User,
  appProviderReturn,
  appProviderReturnParameter,
  categoryIds,
  resolveDashboardPeriod,
} from "@fidy/server/client";
import {
  Context,
  DateTime,
  Duration,
  Effect,
  Layer,
  Option,
  Predicate,
  Record,
  Redacted,
  Result,
  Schema,
} from "effect";
import {
  Headers,
  HttpClient,
  type HttpClientRequest,
  HttpRouter,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import { HttpApi, HttpApiBuilder, type HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { type Ledger, changeLedger, corrected, readLedger, totalsIn } from "./served-ledger";
import {
  type ServedAgent,
  acknowledge,
  beginTurn,
  forgetChat,
  listChats,
  progressOf,
  readChat,
  servedAgent,
} from "./served-conversations";
import {
  type ServedConsent,
  acceptedAuthorization,
  authorization,
  status as consentStatus,
  erase,
  isCurrentDecision,
  isRenewalOf,
  renew,
  renewConsent,
  user as sessionUser,
  standingOf,
  withdraw,
  withdrawConsent,
} from "./served-consent";
import { type ServedBudget, createdBudget, readPlan, updatedBudget } from "./served-budgets";
import { type ServedRecurring, editedRecurring, readRecurring } from "./served-recurring";
import { type ServedReview, readWorkspace, resolveReview, reviewNumbered } from "./served-reviews";

const {
  listTransactions,
  searchTransactions,
  summarizeTransactions,
  getTransaction,
  createTransaction,
  updateTransaction,
  deleteTransaction,
} = FidyApi.groups.transactions.endpoints;

const { getReviewWorkspace, getReviewItem, getReviewMaterial, applyReviewEdit } =
  FidyApi.groups.ingestion.endpoints;

const { getBudgetStatus, createBudget, updateBudget, deleteBudget } =
  FidyApi.groups.budgets.endpoints;

const { listNotices, markNoticesSeen } = FidyApi.groups.notices.endpoints;

const { listRecurringSeries } = FidyApi.groups.recurring.endpoints;

const { getRecurringWorkspace, applyRecurringEdit } = FidyApi.groups.recurringPlans.endpoints;

const { disclosure, start, status, complete, startApple, completeApple } =
  AppLoginApi.groups.appProviderAuthentication.endpoints;

const ServedApi = HttpApi.make("fidy")
  .add(
    HttpApiGroup.make("transactions").add(
      searchTransactions,
      summarizeTransactions,
      listTransactions,
      getTransaction,
      createTransaction,
      updateTransaction,
      deleteTransaction
    )
  )
  .add(
    HttpApiGroup.make("account").add(
      FidyApi.groups.identity.endpoints.getCurrentUser,
      FidyApi.groups.categories.endpoints.listCategories
    )
  )
  .add(
    HttpApiGroup.make("ingestion").add(
      getReviewWorkspace,
      getReviewItem,
      getReviewMaterial,
      applyReviewEdit
    )
  )
  .add(HttpApiGroup.make("budgets").add(getBudgetStatus, createBudget, updateBudget, deleteBudget))
  .add(
    HttpApiGroup.make("recurring").add(
      listRecurringSeries,
      getRecurringWorkspace,
      applyRecurringEdit
    )
  )
  .add(HttpApiGroup.make("notices").add(listNotices, markNoticesSeen))
  .add(
    HttpApiGroup.make("consent").add(
      consentStatus,
      authorization,
      sessionUser,
      withdraw,
      renew,
      erase
    )
  )
  .add(HostedTurnApi.groups.hostedTurn)
  .add(AppLoginApi.groups.appLogin)
  .add(
    HttpApiGroup.make("appProviderAuthentication").add(
      disclosure,
      start,
      status,
      complete,
      startApple,
      completeApple
    )
  );

export type Account = {
  user: User;
  readonly ledger: Ledger;
  readonly reviewsPerPage: number;
  reviews: ReadonlyArray<ServedReview>;
  budgets: ReadonlyArray<ServedBudget>;
  recurring: ServedRecurring;
  readonly agent: ServedAgent;
  notices: ReadonlyArray<ListedNotice>;
  readonly consent: ServedConsent;
  hasRecoveryCode: boolean;
};

type Receipt = Readonly<{ input: string; response: HttpServerResponse.HttpServerResponse }>;

type Served = {
  readonly accounts: Readonly<Record<string, Account>>;
  readonly sessions: Map<string, Account>;
  readonly erasedBy: Set<string>;
  readonly startedAt: Map<string, number>;
  readonly receipts: Map<string, Receipt>;
  readonly pairingLifetime: Duration.Input;
  approvedAs: Option.Option<string>;
  isPairingOver: boolean;
  intent: StartAppProviderAuthentication["intent"];
  sheetIdentity: Option.Option<string>;
  pairings: number;
};

const refusals = {
  validation_failed: { status: 400, details: { fields: [] } },
  unauthenticated: { status: 401, details: {} },
  forbidden: { status: 403, details: {} },
  not_found: { status: 404, details: {} },
} as const;

const refused = (code: keyof typeof refusals): HttpServerResponse.HttpServerResponse => {
  const { status, details } = refusals[code];

  return HttpServerResponse.jsonUnsafe(
    { error: { code, message: "The request was refused.", ...details }, next: [] },
    { status }
  );
};

const successOf = <Success extends Schema.Top>(
  endpoint: Readonly<{
    identifier: string;
    success: ReadonlySet<Schema.Top>;
    "~Success": Success;
  }>,
  answer: unknown
): Effect.Effect<Success["Type"]> => {
  const isDeclared = (value: unknown): value is Success["Type"] =>
    [...endpoint.success].some((schema) => Schema.is(schema)(value));

  return isDeclared(answer)
    ? Effect.succeed(answer)
    : Effect.die(`${endpoint.identifier} does not declare this answer`);
};

type Request = HttpServerRequest.HttpServerRequest;

type Response = HttpServerResponse.HttpServerResponse;

const bearerOf = ({ headers }: Request): string =>
  Headers.get(headers, "authorization").pipe(
    Option.map((value) => value.replace("Bearer ", "")),
    Option.getOrElse(() => "")
  );

const isAdmitted = ({ sessions }: Served, bearer: string): boolean =>
  Option.exists(Option.fromUndefinedOr(sessions.get(bearer)), ({ consent }) =>
    Option.isNone(consent.withdrawnAt)
  );

const accountOf = ({ sessions }: Served, request: Request): Effect.Effect<Account> =>
  Option.fromUndefinedOr(sessions.get(bearerOf(request))).pipe(Effect.fromOption, Effect.orDie);

type Admission =
  | HttpApiEndpoint.Middleware<typeof listTransactions>
  | HttpApiEndpoint.MiddlewareServices<typeof listTransactions>;

const admission = (served: Served): Context.Context<Admission> => {
  const admitted = <A>(answered: A): A => answered;

  const agentBearer = <E, R>(
    answered: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
    { credential }: Readonly<{ credential: Redacted.Redacted<string> }>
  ): typeof answered =>
    isAdmitted(served, Redacted.value(credential))
      ? answered
      : Effect.succeed(refused("unauthenticated"));

  const middleware = Object.assign(admitted, { agentBearer, webSession: admitted });

  return Context.makeUnsafe(
    new Map([...listTransactions.middlewares].map(({ key }) => [key, middleware]))
  );
};

const continued = (cursor: Option.Option<string>, tool: string): ReadonlyArray<unknown> =>
  Option.toArray(cursor).map((after) => ({
    tool,
    args: Option.some({ query: { cursor: after } }),
    hint: "Read the next page.",
  }));

const uuidSuffixLength = 12;

const recordedFrom = (
  { categoryId, ...facts }: CanonicalInput<"transactions.createTransaction">["payload"],
  { version }: Ledger,
  now: DateTime.Utc
): Transaction => ({
  ...facts,
  id: TransactionId.make(
    `40000000-0000-4000-8000-${String(version).padStart(uuidSuffixLength, "0")}`
  ),
  categoryId: Option.getOrElse(categoryId, () => categoryIds.otros),
  createdAt: now,
  revision: 0,
});

type Handled<Group extends string> = Layer.Layer<
  HttpApiGroup.Service<"fidy", Group>,
  never,
  Admission
>;

const pageOf = Effect.fnUntraced(function* (
  served: Served,
  { request, query }: HttpApiEndpoint.Request<typeof searchTransactions | typeof listTransactions>,
  tool: string
) {
  const { ledger } = yield* accountOf(served, request);
  const { cursor, restarted, data } = readLedger({ ledger, query });
  const page = { data, next: continued(cursor, tool) };

  return restarted ? { ...page, restarted } : page;
});

const totalsOf = Effect.fnUntraced(function* (
  served: Served,
  { request, query }: HttpApiEndpoint.Request<typeof summarizeTransactions>
) {
  const { ledger, user } = yield* accountOf(served, request);
  const now = yield* DateTime.now;
  const period = resolveDashboardPeriod({ now, period: query.period, timeZone: user.timeZone });

  return { data: { period, currencies: totalsIn({ ledger, period }) }, next: [] };
});

const independent = { kind: "independent" } as const;

const inspected = Effect.fnUntraced(function* (
  served: Served,
  { request, params }: HttpApiEndpoint.Request<typeof getTransaction>
) {
  const { ledger } = yield* accountOf(served, request);
  const found = ledger.transactions.find(({ id }) => id === params.id);

  if (found === undefined) return refused("not_found");

  const data = { ...found, presentation: independent, reconciliation: independent, sources: [] };

  return { data, next: [] };
});

const recorded = Effect.fnUntraced(function* (
  served: Served,
  { request, payload }: HttpApiEndpoint.Request<typeof createTransaction>
) {
  const { ledger } = yield* accountOf(served, request);
  const data = recordedFrom(payload, ledger, yield* DateTime.now);

  changeLedger({ ledger, change: (transactions) => [...transactions, data] });

  return { data, next: [] };
});

const updated = Effect.fnUntraced(function* (
  served: Served,
  { request, params, payload }: HttpApiEndpoint.Request<typeof updateTransaction>
) {
  const { ledger } = yield* accountOf(served, request);
  const found = ledger.transactions.find(({ id }) => id === params.id);

  if (found === undefined) return refused("not_found");

  const saved = corrected({ transaction: found, payload, now: yield* DateTime.now });

  if (Option.isNone(saved)) return refused("validation_failed");

  changeLedger({
    ledger,
    change: (transactions) => transactions.map((each) => (each === found ? saved.value : each)),
  });

  return { data: saved.value, next: [] };
});

const deleted = Effect.fnUntraced(function* (
  served: Served,
  { request, params: { id } }: HttpApiEndpoint.Request<typeof deleteTransaction>
) {
  const { ledger } = yield* accountOf(served, request);

  if (!ledger.transactions.some((each) => each.id === id)) return refused("not_found");

  changeLedger({
    ledger,
    change: (transactions) => transactions.filter((each) => each.id !== id),
  });

  return { data: id, next: [] };
});

const historyHandlers = (served: Served): Handled<"transactions"> =>
  HttpApiBuilder.group(ServedApi, "transactions", (handlers) =>
    handlers
      .handle("listTransactions", (asked) =>
        Effect.flatMap(pageOf(served, asked, "transactions.listTransactions"), (page) =>
          successOf(listTransactions, page)
        )
      )
      .handle("searchTransactions", (asked) =>
        Effect.flatMap(pageOf(served, asked, "transactions.searchTransactions"), (page) =>
          successOf(searchTransactions, page)
        )
      )
      .handle("summarizeTransactions", (asked) => totalsOf(served, asked))
      .handle("getTransaction", (asked) => inspected(served, asked))
      .handle("createTransaction", (asked) => recorded(served, asked))
      .handle("updateTransaction", (asked) => updated(served, asked))
      .handle("deleteTransaction", (asked) => deleted(served, asked))
  );

const categories = Record.keys(categoryIds).map((name) =>
  Schema.decodeSync(Category)({ id: categoryIds[name], label: name })
);

const accountHandlers = (served: Served): Handled<"account"> =>
  HttpApiBuilder.group(ServedApi, "account", (handlers) =>
    handlers
      .handle("getCurrentUser", ({ request }) =>
        Effect.map(accountOf(served, request), ({ user }) => ({
          data: user,
          next: [],
          categories: Option.none(),
        }))
      )
      .handle("listCategories", () => Effect.succeed({ data: categories, next: [] }))
  );

const reviewed = (
  served: Served,
  {
    request,
    params: { id },
  }: Pick<HttpApiEndpoint.Request<typeof getReviewItem>, "request" | "params">
): Effect.Effect<Option.Option<ServedReview>> =>
  Effect.map(accountOf(served, request), ({ reviews }) => reviewNumbered({ reviews, id }));

const resolved = Effect.fnUntraced(function* (
  served: Served,
  { request, payload: edit }: HttpApiEndpoint.Request<typeof applyReviewEdit>
) {
  const account = yield* accountOf(served, request);
  const now = yield* DateTime.now;
  const resolution = resolveReview({ reviews: account.reviews, edit, now });

  if (Option.isNone(resolution)) return refused("validation_failed");

  const { reviews, detail, recorded: created } = resolution.value;

  account.reviews = reviews;
  changeLedger({
    ledger: account.ledger,
    change: (transactions) => [...transactions, ...Option.toArray(created)],
  });

  return { data: [detail], next: [] };
});

const reviewHandlers = (served: Served): Handled<"ingestion"> =>
  HttpApiBuilder.group(ServedApi, "ingestion", (handlers) =>
    handlers
      .handle("getReviewWorkspace", ({ request }) =>
        Effect.map(accountOf(served, request), (account) => ({
          data: readWorkspace(account),
          next: [],
        }))
      )
      .handle("getReviewItem", (asked) =>
        Effect.map(
          reviewed(served, asked),
          Option.match({
            onNone: () => refused("not_found"),
            onSome: ({ detail }) => ({ data: detail, next: [] }),
          })
        )
      )
      .handle("getReviewMaterial", (asked) =>
        Effect.map(
          reviewed(served, asked),
          Option.match({
            onNone: () => refused("not_found"),
            onSome: ({ material }) => ({ data: material, next: [] }),
          })
        )
      )
      .handle("applyReviewEdit", (asked) => resolved(served, asked))
  );

type SavedBudget = ReturnType<typeof createdBudget>;

const savedIn = (
  account: Account,
  result: SavedBudget
):
  | Response
  | Readonly<{
      data: Option.Option.Value<SavedBudget>["saved"];
      next: [];
    }> => {
  if (Option.isNone(result)) return refused("validation_failed");

  account.budgets = result.value.budgets;

  return { data: result.value.saved, next: [] };
};

const monthLength = 7;

const planned = Effect.fnUntraced(function* (
  served: Served,
  { request, query }: HttpApiEndpoint.Request<typeof getBudgetStatus>
) {
  const { budgets, ledger } = yield* accountOf(served, request);
  const now = yield* DateTime.now;
  const { timeZone, month = DateTime.formatIsoDate(now).slice(0, monthLength) } = query;

  return { data: readPlan({ budgets, ledger, month, timeZone }), next: [] };
});

const replanned = Effect.fnUntraced(function* (
  served: Served,
  { request, params: { id }, payload }: HttpApiEndpoint.Request<typeof updateBudget>
) {
  const account = yield* accountOf(served, request);

  return account.budgets.some((each) => each.id === id)
    ? savedIn(account, updatedBudget({ budgets: account.budgets, id, payload }))
    : refused("not_found");
});

const unplanned = Effect.fnUntraced(function* (
  served: Served,
  { request, params: { id } }: HttpApiEndpoint.Request<typeof deleteBudget>
) {
  const account = yield* accountOf(served, request);
  const left = account.budgets.filter((each) => each.id !== id);

  if (left.length === account.budgets.length) return refused("not_found");

  account.budgets = left;

  return { data: id, next: [] };
});

const budgetHandlers = (served: Served): Handled<"budgets"> =>
  HttpApiBuilder.group(ServedApi, "budgets", (handlers) =>
    handlers
      .handle("getBudgetStatus", (asked) => planned(served, asked))
      .handle("createBudget", ({ request, payload }) =>
        Effect.map(accountOf(served, request), (account) =>
          savedIn(account, createdBudget({ budgets: account.budgets, payload }))
        )
      )
      .handle("updateBudget", (asked) => replanned(served, asked))
      .handle("deleteBudget", (asked) => unplanned(served, asked))
  );

const replannedRecurring = Effect.fnUntraced(function* (
  served: Served,
  { request, payload }: HttpApiEndpoint.Request<typeof applyRecurringEdit>
) {
  const account = yield* accountOf(served, request);
  const next = editedRecurring({ recurring: account.recurring, payload });

  if (Option.isNone(next)) return refused("validation_failed");

  account.recurring = next.value;

  return { data: next.value.document, next: [] };
});

const recurringHandlers = (served: Served): Handled<"recurring"> =>
  HttpApiBuilder.group(ServedApi, "recurring", (handlers) =>
    handlers
      .handle("listRecurringSeries", ({ request }) =>
        Effect.flatMap(accountOf(served, request), ({ recurring: { series } }) =>
          successOf(listRecurringSeries, {
            data: { series, evaluation: { kind: "not-evaluated" }, cursor: Option.none() },
            next: [],
          })
        )
      )
      .handle("getRecurringWorkspace", ({ request, query: { month } }) =>
        Effect.zipWith(
          accountOf(served, request),
          DateTime.now,
          ({ recurring, ledger: { transactions }, user: { timeZone } }, now) => ({
            data: readRecurring({ recurring, transactions, month, now, timeZone }),
            next: [],
          })
        )
      )
      .handle("applyRecurringEdit", (asked) => replannedRecurring(served, asked))
  );

const markSeen = (
  notices: ReadonlyArray<ListedNotice>,
  ids: ReadonlyArray<string>,
  seenAt: DateTime.Utc
): ReadonlyArray<ListedNotice> =>
  notices.map((notice) =>
    ids.includes(notice.id) ? { ...notice, seenAt: Option.some(seenAt) } : notice
  );

const noticeHandlers = (served: Served): Handled<"notices"> =>
  HttpApiBuilder.group(ServedApi, "notices", (handlers) =>
    handlers
      .handle("listNotices", ({ request }) =>
        Effect.map(accountOf(served, request), ({ notices }) => ({ data: notices, next: [] }))
      )
      .handle("markNoticesSeen", ({ request, payload: { ids } }) =>
        Effect.zipWith(accountOf(served, request), DateTime.now, (account, now) => {
          account.notices = markSeen(account.notices, ids, now);

          return { data: { marked: ids.length }, next: [] };
        })
      )
  );

const hostedStatuses = {
  unauthenticated: 401,
  validation_failed: 400,
  awaiting_delivery: 409,
  conversation_ended: 409,
  capacity_exceeded: 429,
  interrupted: 503,
} as const;

const hostedRefusal = (status: keyof typeof hostedStatuses): Response =>
  HttpServerResponse.jsonUnsafe({ status }, { status: hostedStatuses[status] });

const agentOf = ({ sessions }: Served, request: Request): ServedAgent =>
  sessions.get(bearerOf(request))?.agent ?? servedAgent();

const hostedHandlers = (served: Served): Handled<"hostedTurn"> =>
  HttpApiBuilder.group(ServedApi, "hostedTurn", (handlers) =>
    handlers
      .handle("propose", ({ request, payload: { text, conversation } }) =>
        Effect.map(DateTime.now, ({ epochMilliseconds: at }) => {
          if (conversation === undefined) return hostedRefusal("validation_failed");

          const agent = agentOf(served, request);

          return Result.match(beginTurn({ agent, text, conversation, at }), {
            onFailure: hostedRefusal,
            onSuccess: (turnId) => ({ status: "processing" as const, turnId }),
          });
        })
      )
      .handle("progress", ({ request, payload: { turnId } }) =>
        Effect.sync(() => {
          const progress = progressOf({ agent: agentOf(served, request), id: turnId });

          if (progress === "processing") return { status: "processing" as const, turnId };

          return progress === "interrupted" || progress === "unauthenticated"
            ? hostedRefusal(progress)
            : progress;
        })
      )
      .handle("acknowledge", ({ request, payload: { turnId } }) =>
        Effect.sync(() =>
          acknowledge({ agent: agentOf(served, request), id: turnId })
            ? { status: "completed" as const }
            : hostedRefusal("unauthenticated")
        )
      )
      .handle("conversations", ({ request, payload: { before } }) =>
        Effect.sync(() =>
          isAdmitted(served, bearerOf(request))
            ? listChats({ agent: agentOf(served, request), before: Option.fromUndefinedOr(before) })
            : hostedRefusal("unauthenticated")
        )
      )
      .handle("conversation", ({ request, payload: { id, before } }) =>
        Effect.sync(() =>
          isAdmitted(served, bearerOf(request))
            ? readChat({
                agent: agentOf(served, request),
                id,
                before: Option.fromUndefinedOr(before),
              })
            : hostedRefusal("unauthenticated")
        )
      )
      .handle("forgetConversation", ({ request, payload: { id } }) =>
        Effect.sync(() =>
          forgetChat({ agent: agentOf(served, request), id })
            ? { status: "forgotten" as const }
            : hostedRefusal("awaiting_delivery")
        )
      )
  );

const freshness = Duration.toMillis("10 minutes");

const sessionFor = (served: Served, request: Request): Option.Option<Account> =>
  Option.fromUndefinedOr(served.sessions.get(bearerOf(request)));

const freshSessionFor = Effect.fnUntraced(function* (served: Served, request: Request) {
  const { epochMilliseconds: now } = yield* DateTime.now;
  const startedAt = Option.fromUndefinedOr(served.startedAt.get(bearerOf(request)));

  return Option.filter(sessionFor(served, request), () =>
    Option.exists(startedAt, (at) => now - at < freshness)
  );
});

const renewed = Effect.fnUntraced(function* (
  served: Served,
  { request, payload }: HttpApiEndpoint.Request<typeof renew>
) {
  const account = yield* freshSessionFor(served, request);

  if (Option.isNone(account)) return refused("unauthenticated");

  const { consent } = account.value;

  if (!isRenewalOf({ consent, payload })) return refused("forbidden");

  renewConsent(consent);

  const { epochMilliseconds: acceptedAtMs } = yield* DateTime.now;

  return yield* successOf(renew, {
    status: "Granted",
    renewal: {
      reference: "70000000-0000-4000-8002-000000000001",
      withdrawalReference: payload.withdrawalReference,
      acceptedAtMs,
    },
  });
});

const erased = Effect.fnUntraced(function* (served: Served, request: Request) {
  const account = yield* freshSessionFor(served, request);
  const bearer = bearerOf(request);

  if (Option.isSome(account)) served.erasedBy.add(bearer);

  if (!served.erasedBy.has(bearer)) return refused("unauthenticated");

  [...served.sessions]
    .filter(([, owner]) => Option.contains(account, owner))
    .forEach(([held]) => served.sessions.delete(held));

  return yield* successOf(erase, {
    reference: "70000000-0000-4000-8003-000000000001",
    state: "Draining",
    next: "admitted-work",
  });
});

const consentHandlers = (served: Served): Handled<"consent"> => {
  const whenHeld = <A>(
    request: Request,
    answer: (account: Account) => Effect.Effect<A>
  ): Effect.Effect<A | Response> =>
    Option.match(sessionFor(served, request), {
      onNone: (): Effect.Effect<A | Response> => Effect.succeed(refused("unauthenticated")),
      onSome: answer,
    });

  return HttpApiBuilder.group(ServedApi, "consent", (handlers) =>
    handlers
      .handle("status", ({ request }) =>
        whenHeld(request, ({ consent }) => successOf(consentStatus, standingOf(consent)))
      )
      .handle("authorization", ({ request }) =>
        whenHeld(request, () => successOf(authorization, { authorization: acceptedAuthorization }))
      )
      .handle("user", ({ request }) =>
        whenHeld(request, ({ user, consent }) =>
          successOf(sessionUser, {
            id: user.id,
            createdAt: user.createdAt,
            trialEndsAt: user.trialPeriod.endsAt,
            logins: consent.logins,
          })
        )
      )
      .handle("withdraw", ({ request, payload }) =>
        whenHeld(
          request,
          Effect.fnUntraced(function* ({ consent }: Account) {
            const { epochMilliseconds: at } = yield* DateTime.now;

            if (!isCurrentDecision({ consent, reference: payload.decisionReference })) {
              return refused("forbidden");
            }

            withdrawConsent({ consent, at });

            return yield* successOf(withdraw, standingOf(consent));
          })
        )
      )
      .handle("renew", (asked) => renewed(served, asked))
      .handle("erase", ({ request }) => erased(served, request))
  );
};

const bearerLength = 43;

const pollingIntervalSeconds = 5;

const invalidPairing = BrowserLoginPairingInvalidApi.make({
  error: { code: "pairing_invalid", message: "Esta vinculación ya no es válida. Inicia de nuevo." },
});

type Redeemed = AuthenticatedAppPairing | PendingBrowserLoginPairing;

const redeemed = (served: Served): Effect.Effect<Redeemed, BrowserLoginPairingInvalidApi> =>
  Effect.suspend((): Effect.Effect<Redeemed, BrowserLoginPairingInvalidApi> => {
    const account = Option.flatMapNullishOr(served.approvedAs, (name) => served.accounts[name]);

    if (served.isPairingOver) return Effect.fail(invalidPairing);

    if (Option.isNone(account)) {
      return Effect.map(DateTime.now, (now) => ({
        status: "pending_approval",
        expiresAt: DateTime.addDuration(now, served.pairingLifetime),
        pollingIntervalSeconds,
      }));
    }

    const session = `session-${served.pairings}`.padEnd(bearerLength, "_");

    served.isPairingOver = true;

    served.sessions.set(session, account.value);

    return Effect.flatMap(DateTime.now, ({ epochMilliseconds }) => {
      served.startedAt.set(session, epochMilliseconds);

      return Effect.orDie(
        Schema.decodeEffect(AuthenticatedAppPairing)({ status: "authenticated", session })
      );
    });
  });

const appLoginHandlers = (served: Served): Handled<"appLogin"> =>
  HttpApiBuilder.group(ServedApi, "appLogin", (handlers) =>
    handlers
      .handle("startPairing", () =>
        Effect.map(DateTime.now, (now) => {
          served.pairings += 1;
          served.approvedAs = Option.none();
          served.isPairingOver = false;

          return Schema.decodeSync(StartedBrowserLoginPairing)({
            pairingId: "50000000-0000-4000-8000-000000000001",
            privateVerifier: "v".repeat(bearerLength),
            publicCode: "BCDF-GHJK",
            confirmationNumber: 42,
            expiresAt: now.pipe(DateTime.addDuration(served.pairingLifetime), DateTime.formatIso),
            pollingIntervalSeconds,
          });
        })
      )
      .handle("redeemPairing", () => redeemed(served))
      .handle("logout", ({ request }) =>
        Effect.sync(() =>
          served.sessions.delete(bearerOf(request))
            ? HttpServerResponse.empty()
            : refused("unauthenticated")
        )
      )
  );

const recoveryCode = Redacted.make("ABCDE-FGHJK-LMNPQ-RSTUV-WXYZ2");

const isKnown = ({ accounts }: Served, name: string): boolean => accounts[name] !== undefined;

const refusedByProvider = HttpServerResponse.jsonUnsafe(
  Schema.encodeSync(ProviderRefusal)({ status: "invalid" }),
  { status: 400 }
);

const completedAs = (
  served: Served,
  identity: Option.Option<string>
): Effect.Effect<Response | (typeof complete)["~Success"]["Type"]> => {
  const account = Option.flatMap(identity, (name) => Option.fromUndefinedOr(served.accounts[name]));

  served.approvedAs = Option.filter(identity, (name) => isKnown(served, name));

  if (Option.isNone(account)) return Effect.succeed(refusedByProvider);

  if (served.intent === "signup") {
    return successOf(complete, { status: "created", backupRecoveryCode: recoveryCode });
  }

  if (served.intent === "reauthenticate" || account.value.hasRecoveryCode) {
    return successOf(complete, { status: "approved" });
  }

  account.value.hasRecoveryCode = true;

  return successOf(complete, { status: "disclosed", backupRecoveryCode: recoveryCode });
};

const deniedIdentity = "deny";

const providerHandlers = (served: Served): Handled<"appProviderAuthentication"> =>
  HttpApiBuilder.group(ServedApi, "appProviderAuthentication", (handlers) =>
    handlers
      .handle("disclosure", () =>
        successOf(disclosure, {
          revision: "consent-1",
          text: "Fidy guarda tus movimientos.",
          policy: { publicUrl: "https://fidyapp.com/privacidad" },
        })
      )
      .handle("start", ({ payload: { intent } }) => {
        served.intent = intent;
        served.sheetIdentity = Option.none();

        return successOf(start, { ticket: Redacted.make("t".repeat(bearerLength)) });
      })
      .handle("status", () =>
        successOf(status, {
          status: Option.match(served.sheetIdentity, {
            onNone: () => "pending",
            onSome: (name) => (name === deniedIdentity ? "rejected" : "verified"),
          }),
        })
      )
      .handle("complete", () => completedAs(served, served.sheetIdentity))
      .handle("startApple", ({ payload: { intent } }) => {
        served.intent = intent;

        return successOf(startApple, { nonce: "n".repeat(bearerLength) });
      })
      .handle("completeApple", ({ payload: { identityToken } }) =>
        completedAs(served, Option.fromUndefinedOr(Redacted.value(identityToken).split(".")[1]))
      )
  );

export const origins = { api: "http://api.test", fixtures: "http://fixtures.test" } as const;

const Approval = Schema.fromJsonString(
  Schema.Struct({ as: Schema.String, answer: Schema.optionalKey(Schema.Literal("other")) })
);

const approved = (served: Served, request: Request): Effect.Effect<Response> =>
  request.text.pipe(
    Effect.flatMap(Schema.decodeEffect(Approval)),
    Effect.map(({ as, answer }) => {
      if (!isKnown(served, as)) return refused("validation_failed");

      served.approvedAs = Option.some(as);
      served.isPairingOver ||= answer === "other";

      return HttpServerResponse.empty();
    }),
    Effect.orDie
  );

const signedByApple = (url: URL): Response =>
  HttpServerResponse.empty({
    headers: { location: `fidy://apple?identity_token=apple.${url.searchParams.get("as")}.signed` },
  });

const redirectedTo = (location: string): Response =>
  HttpServerResponse.empty({ headers: { location } });

const providerPage = `${origins.fixtures}/providers/sheet`;

const providerCallback = `${origins.fixtures}/providers/callback`;

const returnedToApp = `${appProviderReturn}?${appProviderReturnParameter}=${"p".repeat(bearerLength)}`;

const answeredByFixtures = (
  served: Served,
  request: Request,
  url: URL
): Effect.Effect<Response> => {
  if (url.pathname === "/approve") return approved(served, request);

  if (url.href === providerCallback) return Effect.succeed(redirectedTo(returnedToApp));

  if (url.pathname === "/providers/sheet/approve") {
    served.sheetIdentity = Option.fromNullOr(url.searchParams.get("as"));

    return Effect.succeed(redirectedTo(providerCallback));
  }

  return Effect.succeed(signedByApple(url));
};

const firstUnansweredStatus = 500;

const unauthorizedStatus = 401;

const inputOf = ({ method, url, body }: HttpClientRequest.HttpClientRequest): string =>
  [
    method,
    url,
    Predicate.isTagged(body, "Uint8Array") ? new TextDecoder().decode(body.body) : "",
  ].join(" ");

const oncePerRetryKey = Effect.fnUntraced(function* <E, R>(
  { receipts }: Served,
  asked: HttpClientRequest.HttpClientRequest,
  answered: Effect.Effect<Response, E, R>
) {
  const input = inputOf(asked);
  const key = Headers.get(asked.headers, "fidy-retry-key");
  const receipt = Option.flatMapNullishOr(key, (known) => receipts.get(known));

  if (Option.isSome(receipt)) {
    return receipt.value.input === input ? receipt.value.response : refused("validation_failed");
  }

  const response = yield* answered;

  const isKept = response.status < firstUnansweredStatus && response.status !== unauthorizedStatus;

  if (Option.isSome(key) && isKept) {
    receipts.set(key.value, { input, response });
  }

  return response;
});

export const inProcessServer = Effect.fn(function* (
  accounts: Readonly<Record<string, Account>>,
  pairingLifetime: Duration.Input
) {
  const served: Served = {
    accounts,
    sessions: new Map(),
    erasedBy: new Set(),
    startedAt: new Map(),
    receipts: new Map(),
    pairingLifetime,
    approvedAs: Option.none(),
    isPairingOver: false,
    intent: "login",
    sheetIdentity: Option.none(),
    pairings: 0,
  };

  const answerApi = yield* HttpRouter.toHttpEffect(
    ServedApi.pipe(
      HttpApiBuilder.layer,
      Layer.provide([
        historyHandlers(served),
        accountHandlers(served),
        reviewHandlers(served),
        budgetHandlers(served),
        recurringHandlers(served),
        noticeHandlers(served),
        hostedHandlers(served),
        consentHandlers(served),
        appLoginHandlers(served),
        providerHandlers(served),
      ]),
      Layer.provide(Layer.succeedContext(admission(served))),
      Layer.provide(HttpServer.layerServices)
    )
  );

  const client = HttpClient.make((asked, url) => {
    const request = HttpServerRequest.fromClientRequest(asked);

    if (url.pathname.endsWith("/authorize")) {
      return Effect.succeed(
        HttpServerResponse.toClientResponse(redirectedTo(providerPage), { request: asked })
      );
    }

    const answered =
      url.origin === origins.fixtures
        ? answeredByFixtures(served, request, url)
        : oncePerRetryKey(served, asked, answerApi).pipe(
            Effect.provideService(HttpServerRequest.HttpServerRequest, request),
            Effect.scoped,
            Effect.tapCause(Effect.logError),
            Effect.orDie
          );

    return Effect.map(answered, (response) =>
      HttpServerResponse.toClientResponse(response, { request: asked })
    );
  });

  return { client, sessions: served.sessions };
});
