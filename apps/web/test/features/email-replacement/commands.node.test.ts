import { it } from "@effect/vitest";
import { Deferred, Effect, Layer, Predicate, type Scope } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { Atom, AtomRegistry } from "effect/reactivity";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { type ReplacementActions, createReplacement } from "@/features/email-replacement/commands";
import { EmailReplacementViewState } from "@/features/email-replacement/view-state";
import { makeFidyClient, makeWebAuthClient } from "@/transport/client";
import { atomReaches } from "../../support/transitions";

const binding = "f1d1a000-0000-4000-8000-000000000001";

const anotherBinding = "f1d1a000-0000-4000-8000-000000000002";

const code = "ABCD-EFGH-JKLM-NPQR-STUV-WXYZ";

const admissionKey = "fidy:email-replacement-admission-v1";

const anotherAdmission = JSON.stringify({ version: 1, binding: anotherBinding });

const stored = new Map<string, string>();

type Harness = Readonly<{
  actions: () => ReplacementActions;
  state: () => EmailReplacementViewState;
  reaches: (tag: EmailReplacementViewState["_tag"]) => Effect.Effect<EmailReplacementViewState>;
  settled: Effect.Effect<unknown>;
  requests: ReadonlyArray<string>;
}>;

const openReplacement = (
  liveBinding: Effect.Effect<string>
): Effect.Effect<Harness, never, Scope.Scope> =>
  Effect.gen(function* () {
    const requests: Array<string> = [];

    const transport = HttpClient.make((request) => {
      const { pathname } = new URL(request.url);
      requests.push(
        Predicate.isTagged(request.body, "Uint8Array")
          ? `${pathname} ${new TextDecoder().decode(request.body.body)}`
          : pathname
      );

      const response =
        request.method === "GET"
          ? Effect.map(liveBinding, (current) => Response.json({ binding: current }))
          : Effect.sync(() =>
              Response.json({
                data: { status: pathname.endsWith("verify") ? "replaced" : "pending" },
                next: [],
              })
            );

      return Effect.map(response, (value) => HttpClientResponse.fromWeb(request, value));
    });

    const options = {
      apiOrigin: "https://api.test.fidyapp.com",
      httpClient: Layer.succeed(HttpClient.HttpClient, transport),
    };

    const registry = yield* Effect.acquireRelease(
      Effect.sync(() => AtomRegistry.make()),
      (owned) => Effect.sync(() => owned.dispose())
    );

    const state = Atom.make<EmailReplacementViewState>(EmailReplacementViewState.Disposed());

    const replacement = createReplacement({
      apiClient: makeFidyClient(options),
      webAuthClient: makeWebAuthClient(options),
      publish: (next) => registry.set(state, next),
      uncertain: false,
      onUncertain: () => undefined,
      binding,
    });

    const dispatch = (input: void | typeof Atom.Interrupt): void =>
      registry.set(replacement.atom, input);

    registry.mount(state);
    registry.mount(replacement.atom);
    yield* Effect.acquireRelease(
      Effect.sync(() => replacement.mount(dispatch)),
      (unmount) => Effect.sync(unmount)
    );

    return {
      actions: () => replacement.actions(dispatch),
      state: () => registry.get(state),
      reaches: (tag) => atomReaches(registry, state, Predicate.isTagged(tag)),
      settled: Effect.exit(
        AtomRegistry.getResult(registry, replacement.atom, { suspendOnWaiting: true })
      ),
      requests,
    };
  });

const requested = (candidateEmail: string): string =>
  `/email/replacement ${JSON.stringify({ candidateEmail })}`;

const verified = (candidateEmail: string): string =>
  `/web/email/replacement/verify ${JSON.stringify({ candidateEmail, combinedCode: code })}`;

beforeEach(() => {
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), {
      Uint8Array,
      sessionStorage: {
        getItem: (key: string) => stored.get(key) ?? null,
        setItem: (key: string, value: string) => stored.set(key, value),
        removeItem: (key: string) => stored.delete(key),
      },
    })
  );
});

afterEach(() => {
  stored.clear();
  vi.unstubAllGlobals();
});

it.live("verifies only the current candidate after a restart retired the earlier actions", () =>
  Effect.gen(function* () {
    const replacement = yield* openReplacement(Effect.succeed(binding));
    const first = replacement.actions();
    first.request("primero@example.com");
    yield* replacement.reaches("AwaitingCode");
    const awaiting = replacement.actions();
    awaiting.restart();

    const expectRetired = (): void => {
      const current = replacement.state();

      for (const actions of [first, awaiting]) {
        actions.request("tercero@example.com");
        actions.repeat();
        actions.complete(code);
        actions.restart();
        expect(replacement.state()).toBe(current);
      }
    };

    expect(replacement.state()._tag).toBe("Editing");
    expectRetired();
    replacement.actions().request("segundo@example.com");
    yield* replacement.reaches("AwaitingCode");
    expectRetired();
    replacement.actions().complete(code);
    yield* replacement.settled;
    expect(replacement.state()._tag).toBe("Replaced");
    expect(replacement.requests).toStrictEqual([
      requested("primero@example.com"),
      requested("segundo@example.com"),
      "/web/session/binding",
      verified("segundo@example.com"),
    ]);
  })
);

it.live.each([
  { title: "when the live binding belongs to another WebSession", restarted: false },
  { title: "when the User restarts before the binding check answers", restarted: true },
])("sends no code and keeps the admission of another WebSession $title", ({ restarted }) =>
  Effect.gen(function* () {
    stored.set(admissionKey, anotherAdmission);
    const answer = yield* Deferred.make<string>();
    const replacement = yield* answer.pipe(Deferred.await, openReplacement);
    replacement.actions().request("nuevo@example.com");
    yield* replacement.reaches("AwaitingCode");
    const awaiting = replacement.actions();
    awaiting.complete(code);

    if (restarted) awaiting.restart();
    yield* Deferred.succeed(answer, restarted ? binding : anotherBinding);
    yield* replacement.settled;
    expect(replacement.state()._tag).toBe(restarted ? "Uncertain" : "PreparationUnavailable");
    expect(replacement.requests).toStrictEqual([
      requested("nuevo@example.com"),
      "/web/session/binding",
    ]);
    expect([...stored]).toStrictEqual([[admissionKey, anotherAdmission]]);
  })
);
