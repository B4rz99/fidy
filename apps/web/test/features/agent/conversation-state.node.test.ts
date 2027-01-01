import { it } from "@effect/vitest";
import { type Cause, Clock, Duration, Effect, Layer, Option, Predicate } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { AtomRegistry } from "effect/reactivity";
import { afterEach, beforeEach, expect, vi } from "vitest";
import {
  type Conversation,
  type HostedConversation,
  type SetConversation,
  conversationCommands,
  initialConversation,
  presentHostedConversation,
} from "@/features/agent/conversation-state";
import { makeHostedTurnClient } from "@/transport/hosted-turn-client";

type Answer = Readonly<{ respond: () => Response; afterSeconds: number }>;

type Script = Readonly<Record<"hosted-turns" | "progress" | "delivery", ReadonlyArray<Answer>>>;

type Harness = Readonly<{
  view: () => HostedConversation;
  conversation: () => Conversation;
  retire: () => void;
  sent: ReadonlyArray<string>;
  readsAt: ReadonlyArray<number>;
}>;

const turnId = "f1d1a000-0000-4000-8001-000000000001";

const command = `CONFIRMAR ${"b".repeat(64)}`;

const question = "Registra 20.000 en café";

const answer = (body: unknown, status = 202, afterSeconds = 0): Answer => ({
  respond: () => Response.json(body, { status }),
  afterSeconds,
});

const processing = (afterSeconds = 0): Answer =>
  answer({ status: "processing", turnId }, 202, afterSeconds);

const unavailable = (afterSeconds = 0): Answer =>
  answer({ status: "unavailable" }, 503, afterSeconds);

const interrupted = answer({ status: "interrupted" }, 503);

const unreadable: Answer = {
  respond: () => new Response("<html>Bad gateway</html>", { status: 502 }),
  afterSeconds: 0,
};

const plainReply = answer({ text: "Hola", turnId, receipt: "a".repeat(64), cards: [] });

const changeReply = answer({
  text: "¿Registro el café?",
  turnId,
  receipt: "a".repeat(64),
  cards: [],
  confirmation: { command },
});

const delivered = answer({ status: "completed" }, 200, 1);

const registries: Array<AtomRegistry.AtomRegistry> = [];

const advance = (seconds: number): Effect.Effect<void, Cause.UnknownError> =>
  Effect.asVoid(Effect.tryPromise(() => vi.advanceTimersByTimeAsync(seconds * 1000)));

const converse = (script: Partial<Script>): Harness => {
  const answers: Script = {
    "hosted-turns": [processing()],
    progress: [processing()],
    delivery: [delivered],
    ...script,
  };

  const served = { "hosted-turns": 0, progress: 0, delivery: 0 };
  const sent: Array<string> = [];
  const readsAt: Array<number> = [];

  const transport = HttpClient.make((request) => {
    const route = (["progress", "delivery"] as const).find((path) => request.url.endsWith(path));
    const path = route ?? "hosted-turns";
    const next = answers[path][Math.min(served[path]++, answers[path].length - 1)] ?? unavailable();

    sent.push(
      Predicate.isTagged(request.body, "Uint8Array")
        ? `${path} ${new TextDecoder().decode(request.body.body)}`
        : path
    );

    return Effect.gen(function* () {
      if (path === "progress") readsAt.push((yield* Clock.currentTimeMillis) / 1000);

      if (next.afterSeconds > 0) yield* Effect.sleep(Duration.seconds(next.afterSeconds));

      return HttpClientResponse.fromWeb(request, next.respond());
    });
  });

  let conversation = initialConversation;
  let active = true;

  const setConversation: SetConversation = (update) => {
    if (active) conversation = Predicate.isFunction(update) ? update(conversation) : update;
  };

  const commands = conversationCommands({
    client: makeHostedTurnClient({
      apiOrigin: "https://api.test.fidyapp.com",
      httpClient: Layer.succeed(HttpClient.HttpClient, transport),
    }),
    capture: () => ({
      active: (): boolean => active,
      setConversation,
      clearDraft: (): void => undefined,
    }),
  });

  const registry = AtomRegistry.make();
  registries.push(registry);
  Object.values(commands).forEach((atom) => registry.mount(atom));

  return {
    view: () =>
      presentHostedConversation({
        conversation,
        setConversation,
        propose: (submission) => registry.set(commands.propose, submission),
        progress: (pending) => registry.set(commands.progress, pending),
        acknowledge: (proposal) => registry.set(commands.receipt, proposal),
        current: () => conversation,
        active: () => active,
      }),
    conversation: () => conversation,
    retire: (): void => {
      active = false;
    },
    sent,
    readsAt,
  };
};

const shownReply = (
  view: HostedConversation
): Option.Option.Value<HostedConversation["display"]["reply"]> =>
  Option.getOrThrow(view.display.reply);

const decide = (view: HostedConversation, choice: "confirm" | "discard"): void =>
  Option.getOrThrow(shownReply(view).decision)[choice]();

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: 0 });
  vi.stubGlobal("window", { Uint8Array });
});

afterEach(() => {
  registries.splice(0).forEach((registry) => registry.dispose());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.live(
  "follows a processing Turn past a minute until its reply, which offers no decision without a pending confirmation",
  () =>
    Effect.gen(function* () {
      const chat = converse({
        progress: [processing(25), unavailable(), unreadable, processing(30), plainReply],
      });

      chat.view().submit("Hola, Fidy");
      yield* advance(64);
      expect(chat.readsAt).toStrictEqual([0, 25, 30, 35]);
      expect(chat.conversation().turn.tag).toBe("polling");
      yield* advance(1);
      expect(chat.readsAt).toStrictEqual([0, 25, 30, 35, 65]);
      expect(shownReply(chat.view())).toMatchObject({ text: "Hola", awaitingVisibility: true });
      shownReply(chat.view()).onVisible();
      yield* advance(1);
      expect(chat.conversation().turn.tag).toBe("completed");
      expect(shownReply(chat.view()).decision).toStrictEqual(Option.none());
      expect(chat.view().display.canDiscard).toBe(false);
    })
);

it.live("stops reading a Turn that was refused for good and lets the User check it again", () =>
  Effect.gen(function* () {
    const chat = converse({ progress: [interrupted, plainReply] });
    chat.view().submit(question);
    yield* advance(200);
    expect(chat.readsAt).toStrictEqual([0]);
    expect(chat.conversation().turn.tag).toBe("uncertain");
    expect(chat.view().display.canCheckProgress).toBe(true);
    chat.view().checkProgress();
    yield* advance(0);
    expect(shownReply(chat.view()).text).toBe("Hola");
  })
);

it.live("gives up on a Turn that no read could reach only after its recovery time", () =>
  Effect.gen(function* () {
    const chat = converse({ progress: [unavailable()] });
    chat.view().submit(question);
    yield* advance(130);
    expect(chat.conversation().turn.tag).toBe("polling");
    expect(chat.readsAt.at(-1)).toBe(130);
    yield* advance(10);
    expect(chat.conversation().turn.tag).toBe("uncertain");
    const reads = chat.readsAt.length;
    yield* advance(200);
    expect(chat.readsAt).toHaveLength(reads);
  })
);

it.live("stops reading once the conversation is retired", () =>
  Effect.gen(function* () {
    const chat = converse({});
    chat.view().submit(question);
    yield* advance(7);
    expect(chat.readsAt).toStrictEqual([0, 5]);
    chat.retire();
    yield* advance(200);
    expect(chat.readsAt).toStrictEqual([0, 5]);
  })
);

it.live(
  "discards a proposed change only after its delivery is confirmed, and retires every action captured before",
  () =>
    Effect.gen(function* () {
      const chat = converse({
        progress: [interrupted, changeReply],
        delivery: [answer({ status: "unavailable" }, 503, 1), delivered],
      });

      const refuseDiscard = (tag: string): void => {
        const before = chat.conversation();
        expect(before.turn.tag).toBe(tag);
        expect(chat.view().display.canDiscard).toBe(false);
        decide(chat.view(), "discard");
        expect(chat.conversation()).toBe(before);
      };

      chat.view().submit(question);
      yield* advance(0);
      const uncertain = chat.view();
      uncertain.checkProgress();
      yield* advance(0);
      const proposed = chat.view();
      shownReply(proposed).onVisible();
      yield* advance(0);
      refuseDiscard("confirming");
      yield* advance(1);
      refuseDiscard("unconfirmed");
      const unconfirmed = chat.view();
      expect(unconfirmed.display.canRetryDelivery).toBe(true);
      unconfirmed.retryDelivery();
      yield* advance(0);
      refuseDiscard("confirming");
      yield* advance(1);
      const completed = chat.view();
      expect(completed.display.canDiscard).toBe(true);
      decide(completed, "discard");

      const discarded = chat.conversation();
      expect(discarded.turn).toStrictEqual({ tag: "idle" });
      expect(discarded.history.map(({ from, text }) => [from, text])).toStrictEqual([
        ["user", question],
        ["assistant", "¿Registro el café?"],
        ["assistant", "Cambio descartado. No se aplicó ningún cambio."],
      ]);
      const sent = chat.sent.length;
      decide(completed, "confirm");
      decide(completed, "discard");
      shownReply(proposed).onVisible();
      uncertain.checkProgress();
      unconfirmed.retryDelivery();
      yield* advance(10);
      expect(chat.conversation()).toBe(discarded);
      expect(chat.sent).toHaveLength(sent);

      expect(chat.view().display.canSubmit).toBe(true);
      chat.view().submit("Otra cosa");
      yield* advance(0);
      expect(chat.sent[sent]).toBe('hosted-turns {"text":"Otra cosa"}');
    })
);
