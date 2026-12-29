import { expect, it } from "@effect/vitest";
import { type Config, ConfigProvider, Effect } from "effect";
import { type ExternalEndpoints, externalEndpoints } from "./operations";

const endpointsAt = (
  web: Readonly<Record<string, string>>
): Effect.Effect<ExternalEndpoints, Config.ConfigError> =>
  externalEndpoints.parse(
    ConfigProvider.fromUnknown({ PUBLIC_API_ORIGIN: "https://api.example.com", ...web })
  );

it.effect("takes the web origin from the configuration and puts the policy page under it", () =>
  Effect.gen(function* () {
    expect(yield* endpointsAt({ PUBLIC_WEB_ORIGIN: "https://fidy.example.com" })).toMatchObject({
      webOrigin: "https://fidy.example.com",
      policyUrl: "https://fidy.example.com/politica",
    });
  })
);

it.effect.each<readonly [string, Readonly<Record<string, string>>]>([
  ["is missing", {}],
  ["is not a URL", { PUBLIC_WEB_ORIGIN: "fidy.example.com" }],
  ["is not HTTP", { PUBLIC_WEB_ORIGIN: "ftp://fidy.example.com" }],
  ["has a username", { PUBLIC_WEB_ORIGIN: "https://ana@fidy.example.com" }],
  ["has a password", { PUBLIC_WEB_ORIGIN: "https://:secret@fidy.example.com" }],
  ["has a path", { PUBLIC_WEB_ORIGIN: "https://fidy.example.com/app" }],
  ["has a query", { PUBLIC_WEB_ORIGIN: "https://fidy.example.com/?app=1" }],
])("fails when the web origin %s", ([, web]) =>
  Effect.gen(function* () {
    expect(yield* Effect.flip(endpointsAt(web))).toHaveProperty("_tag", "ConfigError");
  })
);
