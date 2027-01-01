import { expect, it } from "vitest";
import { HttpApi } from "effect/http-api";
import { FidyApi, operationCatalog } from "~/api";
import { CanonicalTelemetry } from "~/public-http/declarations";
import { TelemetryRegistry } from "./declarations";

it("observes every canonical operation in catalog order", () => {
  const observed: Array<string> = [];

  HttpApi.reflect(FidyApi, {
    onGroup: () => {},
    onEndpoint: ({ group, endpoint, middleware }) => {
      if (new Set<unknown>(middleware).has(CanonicalTelemetry)) {
        observed.push(`${group.identifier}.${endpoint.identifier}`);
      }
    },
  });

  expect(observed).toEqual(operationCatalog.operations.map(({ id }) => id));
});

it("lists each telemetry code once", () => {
  const repeating = Object.entries(TelemetryRegistry).filter(
    ([, codes]) => new Set<string>(codes).size !== codes.length
  );

  expect(repeating).toEqual([]);
});
