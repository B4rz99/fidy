import { NodeFileSystem } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { afterAll, expect } from "vitest";
import {
  category,
  closeSharedNativeRuntimes,
  receivedStatus,
  transaction,
} from "~/test-support/financial-user-store.test-fixture";
import { native } from "~/test-support/user-store.test-fixture";
import {
  type JsonFields,
  connect,
  connectedJourney,
  listTools,
  tool,
} from "./connection.test-fixture";
import { oauthResource } from "./declarations";
import { discoveryCases, readDiscovery, readMutationDiscovery } from "./discovery.test-fixture";

afterAll(closeSharedNativeRuntimes);

const Listing = Schema.Struct({
  result: Schema.StructWithRest(
    Schema.Struct({
      tools: Schema.Array(
        Schema.Struct({
          name: Schema.String,
          title: Schema.NonEmptyString,
          annotations: Schema.Struct({
            readOnlyHint: Schema.Boolean,
            destructiveHint: Schema.Boolean,
            openWorldHint: Schema.Boolean,
          }),
          inputSchema: Schema.Unknown,
          outputSchema: Schema.optionalKey(Schema.Unknown),
        })
      ),
    }),
    [Schema.Record(Schema.String, Schema.Unknown)]
  ),
});

const listing = Schema.decodeUnknownEffect(Listing);

const isQuery = (name: string): boolean =>
  readDiscovery.includes(name) && !readMutationDiscovery.includes(name);

const hinted = (names: ReadonlyArray<string>): ReadonlyArray<object> =>
  names.toSorted().map((name) => ({
    name,
    annotations: {
      readOnlyHint: isQuery(name),
      destructiveHint: !isQuery(name),
      openWorldHint: false,
    },
  }));

const operationName = /"([A-Za-z]+\.[A-Za-z]+)"/gu;

type Journey = Effect.Success<ReturnType<typeof connectedJourney>>;

const named = (tools: ReadonlyArray<object>): ReadonlySet<string> =>
  new Set(Array.from(JSON.stringify(tools).matchAll(operationName), ([, name]) => name ?? ""));

const discover = Effect.fn(function* (
  db: Journey,
  { scopes, tools, additionalDeclarations }: (typeof discoveryCases)[number]
) {
  const { access } = yield* connect(db, db.holder.user, scopes);
  const reply = yield* db.request(access, listTools);
  const { result } = yield* listing(yield* native(() => reply.json()));

  expect(result).toMatchObject({ ttlMs: 0, cacheScope: "private" });
  expect(result.tools.map(({ name, annotations }) => ({ name, annotations }))).toEqual(
    hinted(tools)
  );
  expect(named(result.tools)).toEqual(new Set([...tools, ...additionalDeclarations]));
});

const browserHistory = ({ browser }: Journey): Effect.Effect<unknown> =>
  native(() => browser(0).then((reply) => reply.json()));

const sessionRequest =
  ({ runtime, access }: Journey) =>
  (
    message: JsonFields,
    session: Readonly<Record<string, string>> = {}
  ): ReturnType<Journey["request"]> =>
    native(() =>
      runtime.dispatchFetch(oauthResource, {
        method: "POST",
        headers: {
          "cf-connecting-ip": "192.0.2.75",
          authorization: "Bearer " + access,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2025-11-25",
          ...session,
        },
        body: JSON.stringify({ jsonrpc: "2.0", ...message }),
      })
    );

it.layer(NodeFileSystem.layer, { excludeTestServices: true })((test) => {
  test.effect("lists and names exactly the operations that each scope set allows", () =>
    Effect.gen(function* () {
      const db = yield* connectedJourney(["read"]);

      yield* Effect.forEach(discoveryCases, (scoped) => discover(db, scoped), { discard: true });
    })
  );

  test.effect("keeps a 2025-11-25 session and reads what the browser reads", () =>
    Effect.gen(function* () {
      const db = yield* connectedJourney(["read"]);
      yield* native(() =>
        db.exec(
          "INSERT INTO transactions(id,user_id,amount,currency,direction,category_id,occurred_at_ms,created_at_ms) VALUES (?,?,'9007199254740993.15','USD','outflow',?,1,1)",
          transaction,
          db.holder.user,
          category
        )
      );

      const history = yield* browserHistory(db);

      expect(history).toMatchObject({ data: [{ id: transaction }] });

      const { isError, structuredContent } = yield* db.call(
        tool("transactions.listTransactions", { query: {} })
      );

      expect(isError).toBe(false);
      expect(structuredContent).toEqual(history);
      yield* native(() =>
        db.exec(
          "INSERT INTO source_attestations(id,user_id,transaction_id,kind,service_market,locale,time_zone,interpretation_revision,created_at_ms,statement_record_number,source_format,content_sha256,interpretation_json) VALUES(?,?,?,'statement-line','CO','es-CO','America/Bogota','statement-v1',1000,17,'csv','private-hash','private-text')",
          transaction,
          db.holder.user,
          transaction
        )
      );

      const sources = yield* db.call(
        tool("transactions.listSourceAttestations", { params: { id: transaction } })
      );

      expect(sources.isError).toBe(false);
      expect(sources.structuredContent).toStrictEqual({
        data: [
          {
            id: transaction,
            transactionId: transaction,
            kind: "statement-line",
            serviceMarket: "CO",
            locale: "es-CO",
            timeZone: "America/Bogota",
            interpretationRevision: "statement-v1",
            createdAt: "1970-01-01T00:00:01.000Z",
            statementRecordNumber: 17,
            sourceFormat: "csv",
          },
        ],
        next: [],
      });

      yield* native(() =>
        db.exec(
          "UPDATE web_sessions SET revoked_at_ms=created_at_ms WHERE user_id=?",
          db.holder.user
        )
      );
      yield* native(() =>
        db.runtime.unsafeEvictDurableObject("core", "UserStore", { name: db.holder.user })
      );
      expect((yield* native(() => db.browser(0))).status).toBe(401);
      expect(yield* db.call(tool("transactions.listTransactions", { query: {} }))).toMatchObject({
        isError: false,
        structuredContent: history,
      });

      const legacy = sessionRequest(db);

      const opened = yield* legacy({
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "legacy", version: "1" },
        },
      });

      expect(opened.status).toBe(200);
      const session = { "mcp-session-id": opened.headers.get("mcp-session-id") ?? "" };
      expect(session["mcp-session-id"]).not.toBe("");

      yield* native(() => opened.text());

      expect(yield* receivedStatus(legacy({ method: "notifications/initialized" }, session))).toBe(
        202
      );
      const listed = yield* legacy({ id: 2, method: "tools/list" }, session);
      const { result } = yield* listing(yield* native(() => listed.json()));

      const batch = "operations.executeAtomicBatch";
      expect(result.tools.map(({ name }) => name)).toEqual([...readDiscovery, batch].toSorted());
      expect(
        result.tools.flatMap((tool) => (tool.annotations.readOnlyHint ? [] : [tool.name]))
      ).toEqual([...readMutationDiscovery, batch]);
    })
  );
});
