import { StartedBrowserLoginPairing, WebAuthApi } from "@fidy/server/client";
import { it as effectIt } from "@effect/vitest";
import { Effect, Exit, Fiber, Layer, Option, Queue, Schema, type Scope } from "effect";
import { FetchHttpClient } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { afterEach, expect, it, vi } from "vitest";
import { settlePairing } from "@/browser/pairing-redemption";
import { pairingProof, whenAdmitted } from "@/browser/provider-popup";
import { readEmailVerificationCode } from "@/features/browser-login/email-code";
import { browserClientLayer } from "@/transport/browser-client-layer";
import {
  type Answer,
  apiOrigin,
  authenticated,
  cutOff,
  elapsedSeconds,
  installLoginServer,
  limited,
  pass,
  pending,
  pendingEvery,
  pollPath,
  refused,
  reply,
  replyWith,
  silent,
  startedPairing,
  unavailable,
  unreachable,
  unreadable,
} from "./login-server.test-fixture";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const code = "ABCD-EFGH-JKLM-NPQR-STUV-WX29";

it.each([
  code,
  "ABCDEFGHJKLMNPQRSTUVWX29",
  "  abcd EFGH jklm\tNPQR STUV WX29\n",
  "AB-CDEF-GHJKLM npqr STUVWX2-9",
])("reads the emailed code written as %j", (written) => {
  expect(readEmailVerificationCode(written)).toStrictEqual(Option.some(code));
});

it.each([
  ...["0", "1", "I", "O", "_"].map((symbol) => code.replace("A", symbol)),
  code.slice(0, -1),
  `${code}2`,
  `${code}-ABCD`,
])("rejects %j as an emailed code", (written) => {
  expect(readEmailVerificationCode(written)).toStrictEqual(Option.none());
});

const webAuthClient = Layer.build(browserClientLayer({ apiOrigin, boundary: "web-auth" })).pipe(
  Effect.flatMap((transport) =>
    HttpApiClient.make(WebAuthApi, { baseUrl: apiOrigin }).pipe(Effect.provideContext(transport))
  )
);

const longerThanAnyPairing = 700;

const decodePairing = Schema.decodeSync(StartedBrowserLoginPairing);

type Attempt = Readonly<{
  polls: ReadonlyArray<Answer>;
  issued: ReadonlyArray<boolean>;
  expiresIn: number;
  approved: Effect.Effect<void>;
}>;

const attempt = { issued: [false], expiresIn: 600, approved: Effect.never };

type Outcome = Readonly<{ ending: string; at: number; polls: ReadonlyArray<number> }>;

const settle = Effect.fnUntraced(function* ({
  polls,
  issued,
  expiresIn,
  approved,
}: Attempt): Effect.fn.Return<Outcome, never, Scope.Scope> {
  const server = installLoginServer({ [pollPath]: polls });
  let checks = 0;

  const settling = yield* Effect.forkChild(
    webAuthClient.pipe(
      Effect.flatMap((client) =>
        settlePairing({
          client,
          pairing: decodePairing(startedPairing(expiresIn)),
          sessionIssued: Effect.sync(() => issued[checks++] ?? false),
          approved,
        })
      ),
      Effect.map((settlement) => ({ ending: settlement._tag, at: elapsedSeconds() })),
      Effect.provideService(FetchHttpClient.Fetch, server.network)
    )
  );

  yield* pass(longerThanAnyPairing);

  return { ...(yield* Fiber.join(settling)), polls: server.requestedAt(pollPath) };
});

effectIt.live("polls every five seconds through lost responses until the pairing is approved", () =>
  Effect.gen(function* () {
    const badGateway = replyWith(502)("Bad gateway");

    expect(
      yield* settle({
        ...attempt,
        polls: [
          pending,
          unreachable,
          unavailable,
          cutOff,
          badGateway,
          silent,
          pending,
          authenticated,
        ],
      })
    ).toEqual({ ending: "Authenticated", at: 45, polls: [0, 5, 10, 15, 20, 25, 40, 45] });
  })
);

effectIt.live.each([
  { response: "unreachable", poll: unreachable, at: 0 },
  { response: "unavailable", poll: unavailable, at: 0 },
  { response: "cut off", poll: cutOff, at: 0 },
  { response: "unanswered", poll: silent, at: 10 },
])("ends login at once when a response is $response but its WebSession arrived", ({ poll, at }) =>
  Effect.gen(function* () {
    expect(yield* settle({ ...attempt, polls: [poll], issued: [true] })).toEqual({
      ending: "Authenticated",
      at,
      polls: [0],
    });
  })
);

effectIt.live.each([
  { issued: [false, true], ending: "Authenticated" },
  { issued: [false, false], ending: "Uncertain" },
])(
  "is $ending when a used pairing is refused after a lost response and the WebSession checks say $issued",
  ({ issued, ending }) =>
    Effect.gen(function* () {
      expect(
        yield* settle({ ...attempt, polls: [unreachable, limited(5), pending, refused], issued })
      ).toEqual({ ending, at: 15, polls: [0, 5, 10, 15] });
    })
);

effectIt.live("is Invalid when the pairing is refused and no response was lost", () =>
  Effect.gen(function* () {
    expect(yield* settle({ ...attempt, polls: [pending, refused], issued: [true] })).toEqual({
      ending: "Invalid",
      at: 5,
      polls: [0, 5],
    });
  })
);

effectIt.live.each([
  { request: "a limit", slower: limited(10) },
  { request: "a pending answer", slower: pendingEvery(10) },
])("keeps the ten-second interval that $request asked for", ({ slower }) =>
  Effect.gen(function* () {
    expect(
      yield* settle({
        ...attempt,
        polls: [slower, pending, unreachable, limited(3), authenticated],
      })
    ).toEqual({ ending: "Authenticated", at: 40, polls: [0, 10, 20, 30, 40] });
  })
);

effectIt.live.each([
  { answer: "an unknown status", poll: unreadable },
  { answer: "an unknown refusal", poll: replyWith(403)({ status: "later" }) },
  { answer: "a redirect", poll: replyWith(302)({ status: "later" }) },
])("stops as Uncertain at $answer", ({ poll }) =>
  Effect.gen(function* () {
    expect(yield* settle({ ...attempt, polls: [pending, poll] })).toEqual({
      ending: "Uncertain",
      at: 5,
      polls: [0, 5],
    });
  })
);

effectIt.live.each([
  { expiresIn: 12, polls: [0, 5, 10] },
  { expiresIn: 0, polls: [] },
])("expires on time after $expiresIn s although every response is lost", ({ expiresIn, polls }) =>
  Effect.gen(function* () {
    expect(
      yield* settle({ ...attempt, polls: [unreachable, unreachable, silent], expiresIn })
    ).toEqual({ ending: "Expired", at: expiresIn, polls });
  })
);

effectIt.live("waits for a stated limit to pass before redeeming an accepted code", () =>
  Effect.gen(function* () {
    const accepted = yield* Queue.sliding<void>(1);
    yield* Queue.offer(accepted, undefined);

    expect(
      yield* settle({
        ...attempt,
        polls: [limited(12), authenticated],
        approved: Queue.take(accepted),
      })
    ).toEqual({ ending: "Authenticated", at: 12, polls: [0, 12] });
  })
);

effectIt.live.each([
  { expiresIn: 15, succeeds: true, requests: [0, 7, 14] },
  { expiresIn: 14, succeeds: false, requests: [0, 7] },
])(
  "repeats a limited provider completion at $requests s when the pairing lasts $expiresIn s",
  ({ expiresIn, succeeds, requests }) =>
    Effect.gen(function* () {
      const path = "/web/providers/google/complete";

      const server = installLoginServer({
        [path]: [limited(7), limited(7), reply({ status: "approved" })],
      });

      const pairing = decodePairing(startedPairing(expiresIn));

      const completing = yield* webAuthClient.pipe(
        Effect.flatMap((client) =>
          client.providerAuthentication
            .complete({ payload: pairingProof(pairing) })
            .pipe(whenAdmitted(pairing))
        ),
        Effect.provideService(FetchHttpClient.Fetch, server.network),
        Effect.forkChild
      );

      yield* pass(longerThanAnyPairing);
      expect(Exit.isSuccess(yield* Fiber.await(completing))).toBe(succeeds);
      expect(server.requestedAt(path)).toEqual(requests);
    })
);
