import type { AlchemyContext } from "alchemy/AlchemyContext";
import * as Alchemy from "alchemy";
import { ArtifactStore, createArtifactStore } from "alchemy/Artifacts";
import { AuthProviders } from "alchemy/Auth";
import { evalStack } from "alchemy/EvalStack";
import { evaluate } from "alchemy/Output";
import { layerNonInteractive } from "alchemy/Interaction";
import { type Apply, make as makePlan } from "alchemy/Plan";
import type { CompiledStack, StackEffect } from "alchemy/Stack";
import type { Stage } from "alchemy/Stage";
import { ConfigProvider, Effect, Layer, Schema } from "effect";
import { FetchHttpClient } from "effect/http";

export const release = {
  RELEASE_GIT_SHA: "1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a",
  CONTRACT_DIGEST: "2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b",
} as const;

export const accountId = "00000000000000000000000000000000";

export const oneTimePin = "22222222-2222-4222-8222-222222222222";

const identityProviders = [
  { id: "11111111-1111-4111-8111-111111111111", type: "google", name: "Google" },
  { id: oneTimePin, type: "onetimepin", name: "One-time PIN" },
];

type PlannedResource = Readonly<{
  id: string;
  type: string;
  action: string;
  props: Schema.Json;
  bindings: ReadonlyArray<Schema.Json>;
}>;

export type PlannedStack = Readonly<{
  resources: ReadonlyArray<PlannedResource>;
  requests: ReadonlyArray<string>;
  props: (type: string) => Readonly<Record<string, Schema.Json>>;
}>;

export const stackServices = Layer.mergeAll(
  Layer.sync(ArtifactStore, createArtifactStore),
  Layer.succeed(AuthProviders, {}),
  layerNonInteractive(),
  Alchemy.inMemoryState()
);

const attributes = (id: string): Readonly<Record<string, string>> =>
  Object.fromEntries(
    ["aud", "groupId", "queueId", "queueName", "workerName", "zoneId"].map((name) => [
      name,
      `${id}.${name}`,
    ])
  );

const cloudflareAccount =
  (requests: Array<string>) =>
  (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const { pathname } = new URL(request.url);
    const result = pathname.endsWith("/access/identity_providers") ? identityProviders : [];
    requests.push(`${request.method} ${pathname}`);

    return Promise.resolve(
      Response.json({
        success: true,
        errors: [],
        messages: [],
        result,
        result_info: { page: 1, per_page: 50, count: result.length, total_count: result.length },
      })
    );
  };

const Attached = Schema.Array(
  Schema.Struct({
    data: Schema.Struct({ bindings: Schema.Json.pipe(Schema.Array, Schema.optional) }),
  })
);

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const decodeProps = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json));

const decodeAttached = Schema.decodeUnknownEffect(Schema.fromJsonString(Attached));

const plannedResource = Effect.fnUntraced(function* (
  id: string,
  node: Apply,
  upstream: Readonly<Record<string, Readonly<Record<string, string>>>>
) {
  const props: unknown = yield* evaluate("props" in node ? node.props : {}, upstream);
  const attached = yield* evaluate(node.bindings, upstream);
  const bindings = yield* encodeJson(attached).pipe(Effect.flatMap(decodeAttached));

  return {
    id,
    type: node.resource.Type,
    action: node.action,
    props: yield* encodeJson(props).pipe(Effect.flatMap(decodeProps)),
    bindings: bindings.flatMap(({ data }) => data.bindings ?? []),
  } satisfies PlannedResource;
});

export const planStack = Effect.fnUntraced(function* <Output, Failure>(
  stack: StackEffect<CompiledStack<Output>, Failure, Stage | AlchemyContext>,
  options: Readonly<{ stage: string; environment: Record<string, string> }>
) {
  const requests: Array<string> = [];

  const planResources = Effect.fnUntraced(
    function* (compiled: CompiledStack<Output>) {
      const { resources } = yield* makePlan(compiled);

      const upstream = Object.fromEntries(Object.keys(resources).map((id) => [id, attributes(id)]));

      return yield* Effect.forEach(Object.entries(resources), ([id, node]) =>
        plannedResource(id, node, upstream)
      );
    },
    (planning, compiled) => Effect.provide(planning, compiled.services)
  );

  const resources = yield* evalStack(stack, planResources, { stage: options.stage }).pipe(
    Effect.provideService(
      FetchHttpClient.Fetch,
      Object.assign(cloudflareAccount(requests), { preconnect: (): void => undefined })
    ),
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromEnv({
        env: {
          CLOUDFLARE_ACCOUNT_ID: accountId,
          CLOUDFLARE_API_TOKEN: "planned-stack-token",
          ...options.environment,
        },
      })
    )
  );

  return {
    resources,
    requests,
    props: (type: string): Readonly<Record<string, Schema.Json>> =>
      Object.fromEntries(
        resources
          .filter((resource) => resource.type === type)
          .map((resource) => [resource.id, resource.props])
      ),
  } satisfies PlannedStack;
});
