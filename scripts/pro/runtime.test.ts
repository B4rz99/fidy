import { layer } from "@effect/vitest";
import { Effect, Result, Schema } from "effect";
import { SecureRandom } from "effect/crypto";
import { expect } from "vitest";
import {
  ProCommand,
  ProGrantFailure,
  type ProOperatorCommand,
  type ProPage,
  maximumProGrants,
} from "../../apps/server/src/pro-grants/declarations";
import { runProCommand } from "./runtime";

type Request = typeof ProOperatorCommand.Type;

type Grant = Readonly<{ userId: string; action: "grant" }>;

type Reply = Effect.Effect<unknown, ProGrantFailure>;

const userId = (index: number): string =>
  `00000000-0000-4000-8000-${String(index).padStart("000000000000".length, "0")}`;

const granted = (index: number): Grant => ({
  userId: userId(index),
  action: "grant",
});

const failure = (reason: ProGrantFailure["reason"]): ProGrantFailure =>
  new ProGrantFailure({ reason });

const run = Effect.fnUntraced(function* (command: ProCommand, replies: ReadonlyArray<Reply>) {
  const requests: Array<Request> = [];

  const result = yield* Effect.result(
    runProCommand(command, (request) => {
      const reply = replies[requests.length] ?? Effect.fail(failure("conflict"));
      requests.push(request);

      return reply;
    })
  );

  return { result, requests };
});

const list: ProCommand = { action: "list" };

const page = (users: ReadonlyArray<number>, next: (typeof ProPage.Type)["next"]): Reply =>
  Effect.succeed({ entries: users.map(granted), next });

const usersUpTo = (count: number): ReadonlyArray<number> =>
  Array.from({ length: count }, (_, index) => index);

const grantByEmail = Schema.decodeSync(ProCommand)({
  action: "grant",
  selector: { email: " Ana@Example.COM " },
});

const anyUuid: unknown = expect.stringMatching(/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/u);

layer(SecureRandom.layerWebCrypto)((it) => {
  it.effect(
    "resolves a mailbox once and repeats the same grant when the server is unavailable",
    () =>
      Effect.gen(function* () {
        const { result, requests } = yield* run(grantByEmail, [
          Effect.succeed({ userId: userId(1), revision: 3 }),
          Effect.fail(failure("unavailable")),
          Effect.succeed(granted(1)),
        ]);

        expect(result).toStrictEqual(Result.succeed([granted(1)]));
        expect(requests).toEqual([
          { action: "resolve", email: "ana@example.com" },
          {
            action: "grant",
            userId: userId(1),
            mailbox: { email: "ana@example.com", revision: 3 },
            requestId: anyUuid,
          },
          requests[1],
        ]);
      })
  );

  it.effect("lists every page sorted by User ID", () =>
    Effect.gen(function* () {
      const { result, requests } = yield* run(list, [
        page([3], { after: 1, through: 3 }),
        page([1], { after: 2, through: 3 }),
        page([2], null),
      ]);

      expect(result).toStrictEqual(Result.succeed([granted(1), granted(2), granted(3)]));
      expect(requests).toEqual([
        { action: "list" },
        { action: "list", cursor: { after: 1, through: 3 } },
        { action: "list", cursor: { after: 2, through: 3 } },
      ]);
    })
  );

  it.effect("accepts a list at its limit", () =>
    Effect.gen(function* () {
      const { result } = yield* run(list, [page(usersUpTo(maximumProGrants), null)]);

      expect(result).toStrictEqual(Result.succeed(usersUpTo(maximumProGrants).map(granted)));
    })
  );

  it.effect.each<
    Readonly<{ name: string; replies: ReadonlyArray<Reply>; failed: ProGrantFailure }>
  >([
    {
      name: "a page that does not advance",
      replies: [
        page([1], { after: 1, through: 3 }),
        page([2], { after: 1, through: 3 }),
        page([3], null),
      ],
      failed: failure("unavailable"),
    },
    {
      name: "a list over its limit",
      replies: [page(usersUpTo(maximumProGrants + 1), null)],
      failed: failure("unavailable"),
    },
    {
      name: "a later page that fails",
      replies: [page([1], { after: 1, through: 3 }), Effect.fail(failure("denied"))],
      failed: failure("denied"),
    },
  ])("fails for $name", ({ replies, failed }) =>
    Effect.gen(function* () {
      expect((yield* run(list, replies)).result).toStrictEqual(Result.fail(failed));
    })
  );
});
