import { expect, it } from "@effect/vitest";
import { DateTime, Effect, Exit, Option, Schema } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { HttpApiClient, OpenApi } from "effect/http-api";
import { Unavailable } from "~/public-http/declarations";
import {
  PATPairingApi,
  PATPairingPollingRateLimitedApi,
  PATPairingRateLimitedApi,
} from "./declarations";
import { preparePATMetadata } from "./operations";

const sourceLimited = {
  error: {
    code: "rate_limited",
    message: "PAT pairing is temporarily unavailable. Try again later.",
  },
} as const;

it.effect("tells a client limited by source from one that polls too fast", () =>
  Effect.gen(function* () {
    const client = yield* HttpApiClient.makeWith(PATPairingApi, {
      baseUrl: "https://api.fidyapp.com",
      httpClient: HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(request, Response.json(sourceLimited, { status: 429 }))
        )
      ),
    });

    expect(yield* Effect.exit(client.patPairing.claim({ payload: {} }))).toStrictEqual(
      Exit.fail(PATPairingRateLimitedApi.make(sourceLimited))
    );

    const other = { error: { ...sourceLimited.error, message: "Another message." } };
    expect(Schema.decodeUnknownOption(PATPairingRateLimitedApi)(other)).toEqual(Option.none());
    expect(Schema.decodeUnknownOption(PATPairingPollingRateLimitedApi)(sourceLimited)).toEqual(
      Option.none()
    );

    const { components, paths } = OpenApi.fromApi(PATPairingApi);
    const schemas = "#/components/schemas/";
    expect(paths["/pat-pairings/claim"]?.post?.responses[429]).toMatchObject({
      content: {
        "application/json": {
          schema: {
            anyOf: [
              { $ref: `${schemas}PATPairingPollingRateLimitedApiEncoded` },
              { $ref: `${schemas}PATPairingRateLimitedApiEncoded` },
            ],
          },
        },
      },
    });
    expect(components.schemas["PATPairingPollingRateLimitedApiEncoded"]).toMatchObject({
      properties: { error: { required: ["code", "retryAfterSeconds"] } },
    });
  })
);

it.effect("decodes stored PAT metadata and reports an impossible date as unavailable", () =>
  Effect.gen(function* () {
    const { decode } = preparePATMetadata({
      userId: "10000000-0000-4000-8000-000000000001",
      current: 0,
      authority: { table: "web_sessions", predicate: "1", bindings: [] },
    });

    const row = {
      short_id: "ab12cd34",
      recipient_label: "agent",
      scopes_json: '["read"]',
      created_at_ms: 0,
      last_used_at_ms: 1,
      expires_at_ms: 2,
    };

    expect((yield* decode([row])).data.pats).toEqual([
      {
        shortId: "ab12cd34",
        recipientLabel: "agent",
        scopes: ["read"],
        createdAt: DateTime.makeUnsafe(0),
        lastUsedAt: Option.some(DateTime.makeUnsafe(1)),
        expiresAt: DateTime.makeUnsafe(2),
      },
    ]);

    const failures = yield* Effect.forEach(
      ["created_at_ms", "last_used_at_ms", "expires_at_ms"],
      (column) => Effect.exit(decode([{ ...row, [column]: 8_640_000_000_000_001 }]))
    );

    const unavailable = Exit.fail(
      Unavailable.make({
        error: {
          code: "unavailable",
          message: "PAT metadata is temporarily unavailable. Retry later.",
        },
        next: [],
      })
    );

    expect(failures).toStrictEqual([unavailable, unavailable, unavailable]);
  })
);
