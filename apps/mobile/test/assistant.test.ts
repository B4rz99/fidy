import { describe, expect, it, vi } from "@effect/vitest";
import {
  HostedAgentSessionId,
  type HostedCard,
  RecurringPlanId,
  type Transaction,
  TranscriptText,
  categoryIds,
} from "@fidy/server/client";
import { BigDecimal, DateTime, Effect, Fiber, Option } from "effect";
import { Login, Logout, State } from "@/commands/catalog";
import {
  AnswerChange,
  AskToForget,
  type AssistantState,
  type AssistantView,
  type CardLink,
  DraftMessage,
  FollowLink,
  ForgetConversation,
  HideCopyFailure,
  HideForgetFailure,
  ListConversations,
  OpenCard,
  OpenConversation,
  type OpenedConversation,
  RetryForget,
  RetryMessage,
  SendMessage,
  type ShownTurn,
  TransactionLink,
  type TurnView,
} from "@/features/assistant/contract";
import { MoreTransactions, RefreshDashboard } from "@/features/dashboard/contract";
import { LeaveCorrection } from "@/features/transactions/contract";
import {
  Asistente,
  Correccion,
  Inicio,
  Movimientos,
  Presupuestos,
  Recurrentes,
} from "@/navigation/routes";
import { idOf, now, usualMovements } from "./fixtures";
import type { Observed } from "./local-app";
import { goTo } from "./moves";
import { answering, lostAnswer, noConnection, unavailable } from "./network";
import { type Opening, openApp } from "./open-app";
import { beginTurn, endUnfinished, saying, turnIdOf } from "./served-conversations";

const hosted = "POST /web/hosted-turns";

const progress = `${hosted}/progress`;

const delivery = `${hosted}/delivery`;

const reading = `${hosted}/conversation`;

const listing = `${hosted}/conversations`;

const forgetting = `${hosted}/conversation/forget`;

const refusedAsInvalid = answering(() =>
  Response.json({ status: "validation_failed" }, { status: 400 })
);

const command = `CONFIRMAR ${"b".repeat(64)}`;

const review: HostedCard = {
  kind: "review",
  change: "delete-transaction",
  facts: [{ fact: "counterparty", before: Option.none(), after: Option.some("Cabify") }],
};

type Shown = Readonly<{ assistant: AssistantState }>;

const viewOf = ({
  assistantView,
}: Readonly<{ assistantView: Option.Option<AssistantView> }>): AssistantView =>
  Option.getOrThrow(assistantView);

const chatOf = ({ assistant }: Shown): OpenedConversation => Option.getOrThrow(assistant.open);

const turnsOf = ({ assistant }: Shown): ReadonlyArray<ShownTurn> =>
  Option.match(assistant.open, { onNone: () => [], onSome: ({ turns }) => turns });

const statusesOf = (state: Shown): ReadonlyArray<ShownTurn["status"]> =>
  turnsOf(state).map(({ status }) => status);

const changesOf = (state: Shown): ReadonlyArray<Option.Option.Value<ShownTurn["change"]>> =>
  turnsOf(state).flatMap(({ change }) => Option.toArray(change));

const reaches =
  (...statuses: ReadonlyArray<ShownTurn["status"]>) =>
  (state: Shown): boolean =>
    statusesOf(state).join() === statuses.join();

const lists =
  (wanted: string) =>
  (state: Parameters<typeof viewOf>[0]): boolean =>
    viewOf(state).recent.some(({ detail }) => Option.contains(detail, wanted));

const titles = (conversations: ReadonlyArray<Readonly<{ title: string }>>): ReadonlyArray<string> =>
  conversations.map(({ title }) => title);

const titlesOf = ({ assistant }: Shown): ReadonlyArray<string> => titles(assistant.conversations);

const conversationNumbered = (index: number): HostedAgentSessionId =>
  HostedAgentSessionId.make(`70000000-0000-4000-8000-${String(index).padStart(12, "0")}`);

const complete = (agent: Parameters<typeof beginTurn>[0]["agent"]): void => {
  agent.turns = agent.turns.map((turn) => ({ ...turn, status: "completed" }));
};

const openAsistente = Effect.fnUntraced(function* (opening: Partial<Opening> = {}) {
  const app = yield* openApp({ longestWait: "5 seconds", ...opening });
  const { agent } = app.accounts.alice;

  yield* app.run(goTo("asistente"));

  return {
    ...app,
    agent,
    say: (text: string): ReturnType<typeof app.run> =>
      Effect.andThen(app.run(DraftMessage.make({ text })), app.run(SendMessage.make({}))),
    earlier: (texts: ReadonlyArray<string>, conversation: (index: number) => number): void =>
      texts.forEach((text, index) => {
        beginTurn({ agent, text, conversation: conversationNumbered(conversation(index)), at: 0 });
        complete(agent);
      }),
  };
});

const openedFromEarlier = Effect.fnUntraced(function* ({
  agent,
  run,
}: Pick<Effect.Success<ReturnType<typeof openAsistente>>, "agent" | "run">) {
  const id = conversationNumbered(1);

  agent.isSpent = false;
  beginTurn({ agent, text: "Otra", conversation: id, at: 0 });
  complete(agent);
  yield* run(RefreshDashboard.make({}));
  agent.isSpent = true;
  yield* run(OpenConversation.make({ id: Option.some(id) }));

  return { id };
});

describe("talking with Fidy", () => {
  it.effect("shows a message at once, waits for its answer and keeps the conversation", () =>
    Effect.gen(function* () {
      const { agent, say, until, network } = yield* openAsistente();
      const { release } = yield* network.hold(progress);
      const waiting = yield* say("  ¿Cómo voy?  ");

      expect(turnsOf(waiting)).toMatchObject([
        { text: Option.some("¿Cómo voy?"), status: "Waiting", answer: Option.none() },
      ]);
      expect(waiting.assistant.draft).toBe("");
      expect(chatOf(waiting).title).toBe("¿Cómo voy?");

      yield* release;

      const answered = yield* until(reaches("Answered"));

      expect(turnsOf(answered)[0]?.answer).toEqual(Option.some("Listo."));

      yield* say("¿Y ayer?");

      const continued = yield* until(
        (state) => reaches("Answered", "Answered")(state) && titlesOf(state).length === 1
      );

      expect(titlesOf(continued)).toEqual(["¿Cómo voy?"]);
      expect(new Set(agent.turns.map(({ conversation }) => conversation)).size).toBe(1);
      expect(agent.turns.map(({ status }) => status)).toEqual(["completed", "completed"]);
    })
  );

  it.effect("never sends a message twice when only its receipt was lost", () =>
    Effect.gen(function* () {
      const { agent, say, until, network } = yield* openAsistente();

      network.answerNext(hosted, lostAnswer);
      yield* say("Gasté 45.000 en almuerzo");
      yield* until(reaches("Answered"));

      expect(agent.turns).toHaveLength(1);
      expect(network.sent(hosted)).toBe(1);
    })
  );

  it.effect("shows an answer at once when its receipt is refused", () =>
    Effect.gen(function* () {
      const { say, until, network } = yield* openAsistente();

      network.answerAll(delivery, refusedAsInvalid);
      yield* say("¿Cómo voy?");
      yield* until(reaches("Answered"));

      expect(network.sent(delivery)).toBe(1);
    })
  );

  it.effect("looks for the lost message before sending it again", () =>
    Effect.gen(function* () {
      const { agent, say, run, until, network } = yield* openAsistente();

      network.answerNext(hosted, lostAnswer);
      network.answerNext(reading, noConnection);
      yield* say("Gasté 45.000 en almuerzo");
      yield* until(reaches("Failed"));
      yield* run(RetryMessage.make({}));
      yield* until(reaches("Answered"));

      expect(agent.turns).toHaveLength(1);
      expect(network.sent(hosted)).toBe(1);
    })
  );

  it.effect("sends an equal message again after the earlier one was answered", () =>
    Effect.gen(function* () {
      const { agent, say, run, until, network } = yield* openAsistente();

      yield* say("Gasté 45.000 en almuerzo");
      yield* until(reaches("Answered"));
      network.answerNext(hosted, noConnection);
      yield* say("Gasté 45.000 en almuerzo");
      yield* until(reaches("Answered", "Failed"));
      yield* run(RetryMessage.make({}));
      yield* until(reaches("Answered", "Answered"));

      expect(agent.turns).toHaveLength(2);
    })
  );

  it.effect("tells a Turn that failed from one that may have made a change", () =>
    Effect.gen(function* () {
      const { agent, say, run, until } = yield* openAsistente();

      agent.answer = (): Option.Option<never> => {
        endUnfinished({ agent, status: "failed" });

        return Option.none();
      };

      yield* say("¿Cómo voy?");
      yield* until(reaches("Failed"));

      agent.answer = (): ReturnType<typeof saying> => saying({ text: "Vas bien." });
      yield* run(RetryMessage.make({}));
      yield* until(reaches("Answered"));

      expect(agent.turns.map(({ status }) => status)).toEqual(["failed", "completed"]);

      agent.answer = (): Option.Option<never> => {
        endUnfinished({ agent, status: "unsure" });

        return Option.none();
      };

      yield* say("Gasté 45.000 en almuerzo");

      const unsure = yield* until(reaches("Answered", "Unsure"));

      expect(viewOf(unsure).canRetry).toBe(false);
      expect(agent.turns).toHaveLength(3);
    })
  );

  it.effect("stops waiting when Fidy never answers, and can ask again", () =>
    Effect.gen(function* () {
      const { agent, say, run, until } = yield* openAsistente();

      agent.answer = Option.none;
      yield* say("Gasté 45.000 en almuerzo");

      expect(viewOf(yield* until(reaches("Overdue"))).canRetry).toBe(true);

      agent.answer = (): ReturnType<typeof saying> => saying({ text: "Lo registré." });
      yield* run(RetryMessage.make({}));
      yield* until(reaches("Answered"));

      expect(agent.turns).toHaveLength(1);
    })
  );

  it.effect("gives the message back when the day's limit is spent", () =>
    Effect.gen(function* () {
      const { agent, say, until } = yield* openAsistente();

      agent.isSpent = true;
      yield* say("¿Cómo voy?");

      const { assistant } = yield* until((state) =>
        Option.contains(state.assistant.limited, "Message")
      );

      expect(assistant).toMatchObject({ draft: "¿Cómo voy?", open: Option.none() });

      agent.isSpent = false;

      const again = yield* say("¿Cómo voy?");

      expect(again.assistant.limited).toEqual(Option.none());
    })
  );

  it.effect("keeps a message the limit gave back when the User leaves, until the next day", () =>
    Effect.gen(function* () {
      const { agent, say, run, until } = yield* openAsistente();

      agent.isSpent = true;
      yield* say("Gasté 45.000 en almuerzo");
      yield* until((state) => Option.contains(state.assistant.limited, "Message"));

      yield* say("¿Cómo voy?");
      yield* until((state) => Option.contains(state.assistant.limited, "Message"));

      const { id } = yield* openedFromEarlier({ agent, run });
      const left = yield* run(OpenConversation.make({ id: Option.none() }));

      expect(left.assistant).toMatchObject({ draft: "", limited: Option.none() });
      expect(viewOf(left).recent).toMatchObject([
        { title: "¿Cómo voy?", detail: Option.some("Sin enviar") },
        { id },
      ]);

      const [unsent] = viewOf(left).recent;

      const back = yield* run(
        OpenConversation.make({ id: Option.map(Option.fromUndefinedOr(unsent), (row) => row.id) })
      );

      expect(back.assistant).toMatchObject({
        draft: "¿Cómo voy?",
        limited: Option.some("Message"),
        open: Option.none(),
      });

      vi.setSystemTime(now.pipe(DateTime.add({ days: 1 }), DateTime.toEpochMillis));

      const nextDay = yield* until((state) => Option.isNone(state.assistant.limited));

      expect(nextDay.assistant.draft).toBe("¿Cómo voy?");
    })
  );

  it.effect("keeps both the message the limit gives back and what was written since", () =>
    Effect.gen(function* () {
      const { agent, say, run, until, network } = yield* openAsistente();
      const { asked, release } = yield* network.hold(hosted);

      agent.isSpent = true;
      yield* say("Gasté 45.000 en almuerzo");
      yield* asked;
      yield* run(DraftMessage.make({ text: "Y otra cosa" }));
      yield* release;

      const { assistant } = yield* until((state) =>
        Option.contains(state.assistant.limited, "Message")
      );

      expect(assistant.draft).toBe("Gasté 45.000 en almuerzo\nY otra cosa");
    })
  );

  it.effect("never puts a message the limit gives back in another conversation", () =>
    Effect.gen(function* () {
      const { agent, say, run, until, network } = yield* openAsistente();

      yield* say("Primera");

      const { id } = chatOf(
        yield* until((state) => reaches("Answered")(state) && titlesOf(state).length === 1)
      );

      const { asked, release } = yield* network.hold(hosted);

      agent.isSpent = true;
      yield* say("Gasté 45.000 en almuerzo");
      yield* asked;
      yield* run(OpenConversation.make({ id: Option.none() }));
      yield* say("Otra");
      yield* release;

      const limited = yield* until((state) => Option.contains(state.assistant.limited, "Message"));

      expect(limited.assistant.draft).toBe("Otra");

      const back = yield* run(OpenConversation.make({ id: Option.some(id) }));

      expect(statusesOf(back)).toEqual(["Answered"]);
      expect(back.assistant).toMatchObject({
        draft: "Gasté 45.000 en almuerzo",
        limited: Option.some("Message"),
      });
    })
  );

  it.effect("keeps an unsent message after a later one is answered, and can send it again", () =>
    Effect.gen(function* () {
      const { agent, say, run, until, network } = yield* openAsistente();

      network.answerNext(hosted, noConnection);
      network.answerNext(reading, noConnection);
      yield* say("Gasté 45.000");
      yield* until(reaches("Failed"));
      yield* say("¿Cómo voy?");

      const { id } = chatOf(yield* until(reaches("Answered", "Failed")));
      const left = yield* run(OpenConversation.make({ id: Option.none() }));

      expect(viewOf(left).recent).toMatchObject([{ id, detail: Option.some("Sin enviar") }]);

      yield* run(OpenConversation.make({ id: Option.some(id) }));
      yield* run(RetryMessage.make({}));
      yield* until(reaches("Answered", "Answered"));

      expect(agent.turns.map(({ said }) => said)).toEqual(["¿Cómo voy?", "Gasté 45.000"]);
    })
  );

  it.effect("stops when Fidy says that a new conversation ended too", () =>
    Effect.gen(function* () {
      const { say, until, network } = yield* openAsistente();

      network.answerAll(
        hosted,
        answering(() => Response.json({ status: "conversation_ended" }, { status: 409 }))
      );
      yield* say("Hola");
      yield* until(reaches("Failed"));

      expect(network.sent(hosted)).toBe(2);
    })
  );

  it.effect("does not confirm an earlier answer with the WebSession that follows", () =>
    Effect.gen(function* () {
      const { say, run, until, network } = yield* openAsistente();
      const { asked, release } = yield* network.holdAnswer(progress);

      yield* say("Primera");
      yield* asked;
      yield* run(Logout.make({}));
      yield* run(Login.make({ as: "alice" }));
      yield* release;
      yield* run(goTo("asistente"));
      yield* until(({ assistant }) => assistant.loading === "Ready");

      expect(network.sent("POST /web/hosted-turns/delivery")).toBe(0);
    })
  );

  it.effect("does not make the next User wait for the earlier User's answer", () =>
    Effect.gen(function* () {
      const { say, run, until, network } = yield* openAsistente();
      const { asked } = yield* network.hold(progress);

      yield* say("Primera");
      yield* asked;
      yield* run(Logout.make({}));
      yield* run(Login.make({ as: "bob" }));
      yield* run(goTo("asistente"));
      yield* say("¿Cómo voy?");

      expect(titlesOf(yield* until(reaches("Answered")))).not.toContain("Primera");
    })
  );

  it.effect("keeps only the 4000 letters that one message can have", () =>
    Effect.gen(function* () {
      const { run } = yield* openAsistente();
      const { assistant } = yield* run(DraftMessage.make({ text: `${"a".repeat(4000)}b` }));

      expect(assistant.draft).toBe("a".repeat(4000));
    })
  );

  it.effect("continues in a new conversation when Consent ended the earlier one", () =>
    Effect.gen(function* () {
      const { agent, say, until } = yield* openAsistente();

      yield* say("Primera");

      const first = chatOf(yield* until(reaches("Answered"))).id;

      agent.ended.add(first);
      yield* say("Segunda");

      const moved = chatOf(yield* until((state) => chatOf(state).title === "Segunda"));

      yield* until(reaches("Answered"));

      expect(moved.id).not.toBe(first);
      expect(agent.turns.map(({ conversation }) => conversation)).toEqual([first, moved.id]);
    })
  );

  it.effect("sends the message of another conversation once the first one is answered", () =>
    Effect.gen(function* () {
      const { agent, say, run, until, network } = yield* openAsistente();
      const { asked, release } = yield* network.hold(progress);
      const first = chatOf(yield* say("Primera")).id;

      yield* asked;
      yield* run(OpenConversation.make({ id: Option.none() }));

      const second = chatOf(yield* say("Segunda")).id;

      expect(agent.turns.map(({ said }) => said)).toEqual(["Primera"]);

      yield* release;
      yield* until((state) => reaches("Answered")(state) && titlesOf(state).length === 2);

      expect(agent.turns).toMatchObject([
        { said: "Primera", conversation: first, status: "completed" },
        { said: "Segunda", conversation: second, status: "completed" },
      ]);

      const reopened = yield* run(OpenConversation.make({ id: Option.some(first) }));

      expect(turnsOf(reopened)).toMatchObject([
        { text: Option.some("Primera"), answer: Option.some("Listo.") },
      ]);
    })
  );

  it.effect("looks for a message that was not known to arrive when the same words are sent", () =>
    Effect.gen(function* () {
      const { agent, say, run, until, network } = yield* openAsistente();

      network.answerNext(hosted, lostAnswer);
      network.answerNext(reading, noConnection);

      const { id } = chatOf(yield* say("Gasté 45.000 en almuerzo"));

      yield* until(reaches("Failed"));
      network.answerNext(listing, noConnection);
      yield* run(OpenConversation.make({ id: Option.none() }));
      yield* say("Gasté 45.000 en almuerzo");

      const answered = yield* until(reaches("Answered"));

      expect(chatOf(answered).id).toBe(id);
      expect(agent.turns).toHaveLength(1);
    })
  );
});

describe("a message whose arrival was not known", () => {
  it.effect("is answered once the list shows that Fidy received it", () =>
    Effect.gen(function* () {
      const { agent, say, run, until, network } = yield* openAsistente();

      network.answerNext(hosted, lostAnswer);
      network.answerNext(reading, noConnection);

      const { id } = chatOf(yield* say("Gasté 45.000 en almuerzo"));

      yield* until(reaches("Failed"));
      yield* run(OpenConversation.make({ id: Option.none() }));

      const { recent } = viewOf(yield* until((state) => !lists("Sin enviar")(state)));

      expect(recent).toMatchObject([{ id, title: "Gasté 45.000 en almuerzo" }]);

      yield* run(OpenConversation.make({ id: Option.some(id) }));
      yield* until(reaches("Answered"));
      expect(agent.turns).toHaveLength(1);
    })
  );

  it.effect("is shown once when Fidy failed it and answered it later", () =>
    Effect.gen(function* () {
      const { agent, say, run, until } = yield* openAsistente();
      const { answer } = agent;

      agent.answer = (): Option.Option<never> => {
        agent.turns = agent.turns.map((turn) => ({ ...turn, status: "failed" }));

        return Option.none();
      };

      yield* say("Hola");

      const { id } = chatOf(yield* until(reaches("Failed")));

      agent.answer = answer;
      yield* run(RetryMessage.make({}));
      yield* until(reaches("Answered"));
      yield* run(OpenConversation.make({ id: Option.none() }));
      yield* run(OpenConversation.make({ id: Option.some(id) }));
      yield* until(reaches("Answered"));

      expect(agent.turns).toHaveLength(2);
    })
  );
});

describe("a change that waits for the User", () => {
  const openReview = Effect.fnUntraced(function* () {
    const app = yield* openAsistente();

    app.agent.answer = (text): ReturnType<typeof saying> =>
      text === command
        ? saying({ text: "Lo eliminé.", cards: [{ kind: "confirmed" }] })
        : saying({ text: "¿Lo elimino?", cards: [review], command: Option.some(command) });
    yield* app.say("Elimina el gasto de Cabify");

    const asked = yield* app.until(reaches("Answered"));

    expect(changesOf(asked)).toEqual(["Pending"]);

    return app;
  });

  it.effect("is made once it is accepted", () =>
    Effect.gen(function* () {
      const { agent, run, until } = yield* openReview();
      const sent = yield* run(AnswerChange.make({ accepted: true }));

      expect(changesOf(sent)).toEqual(["Confirming"]);

      const confirmed = yield* until((state) => changesOf(state).includes("Confirmed"));

      expect(turnsOf(confirmed)).toHaveLength(1);
      expect(agent.turns.map(({ said }) => said)).toEqual(["Elimina el gasto de Cabify", command]);
    })
  );

  it.effect("leaves the message that was not sent last, to retry it, once it is declined", () =>
    Effect.gen(function* () {
      const { agent, say, run, until, network } = yield* openAsistente();

      network.answerNext(hosted, noConnection);
      yield* say("¿Cómo voy?");
      yield* until(reaches("Failed"));
      agent.answer = (): ReturnType<typeof saying> =>
        saying({ text: "¿Lo elimino?", cards: [review], command: Option.some(command) });
      yield* say("Elimina el gasto de Cabify");
      yield* until((state) => changesOf(state).includes("Pending"));

      const declined = yield* run(AnswerChange.make({ accepted: false }));

      expect(statusesOf(declined)).toEqual(["Answered", "Failed"]);
      expect(viewOf(declined).canRetry).toBe(true);
    })
  );

  it.effect("is dropped when it is declined or another message is sent", () =>
    Effect.gen(function* () {
      const declined = yield* openReview();
      const dropped = yield* declined.run(AnswerChange.make({ accepted: false }));

      expect(changesOf(dropped)).toEqual(["Dropped"]);
      yield* declined.run(AnswerChange.make({ accepted: true }));
      expect(declined.agent.turns).toHaveLength(1);

      const { say } = yield* openReview();
      const moved = yield* say("Mejor no");

      expect(changesOf(moved)).toEqual(["Dropped"]);
    })
  );

  it.effect("still waits after opening the conversation again", () =>
    Effect.gen(function* () {
      const { run, until } = yield* openReview();
      const { id } = chatOf(yield* until((state) => titlesOf(state).length === 1));

      yield* run(OpenConversation.make({ id: Option.none() }));

      const reopened = yield* run(OpenConversation.make({ id: Option.some(id) }));

      expect(changesOf(reopened)).toEqual(["Pending"]);
      yield* run(AnswerChange.make({ accepted: true }));
      yield* until((state) => changesOf(state).includes("Confirmed"));
    })
  );

  it.effect("still waits after another conversation asked for its own change", () =>
    Effect.gen(function* () {
      const { say, run, until } = yield* openReview();
      const { id } = chatOf(yield* until((state) => titlesOf(state).length === 1));

      yield* run(OpenConversation.make({ id: Option.none() }));
      yield* say("Elimina el de Uber");
      yield* until((state) => reaches("Answered")(state) && titlesOf(state).length === 2);

      const reopened = yield* run(OpenConversation.make({ id: Option.some(id) }));

      expect(changesOf(reopened)).toEqual(["Pending"]);
      yield* run(AnswerChange.make({ accepted: true }));
      yield* until((state) => changesOf(state).includes("Confirmed"));
    })
  );

  it.effect("tells in the list what became of it", () =>
    Effect.gen(function* () {
      const declined = yield* openReview();
      yield* declined.until(lists("Falta tu confirmación"));
      yield* declined.run(AnswerChange.make({ accepted: false }));
      yield* declined.until(lists("No se hizo ningún cambio"));

      const accepted = yield* openReview();
      yield* accepted.run(AnswerChange.make({ accepted: true }));
      yield* accepted.until(lists("Movimiento eliminado"));
    })
  );

  it.effect("tells in the list what was done before it, once it is declined", () =>
    Effect.gen(function* () {
      const { agent, say, run, until } = yield* openAsistente();
      const text = "Registré un gasto de COP 5.000,00 en Restaurantes.";

      agent.answer = (): ReturnType<typeof saying> =>
        saying({
          text: `${text}\n\n¿Lo elimino?`,
          cards: [{ kind: "earlier", text }, review],
          command: Option.some(command),
        });
      yield* say("Gasté 5.000 y elimina el de Cabify");
      yield* until(lists("Falta tu confirmación"));
      yield* run(AnswerChange.make({ accepted: false }));
      yield* until(lists(text));
    })
  );

  it.effect("can be accepted after its receipt failed once", () =>
    Effect.gen(function* () {
      const { agent, say, until, network } = yield* openAsistente();

      agent.answer = (): ReturnType<typeof saying> =>
        saying({ text: "¿Lo elimino?", cards: [review], command: Option.some(command) });
      network.answerNext(delivery, unavailable);
      yield* say("Elimina el gasto de Cabify");

      expect(changesOf(yield* until(reaches("Answered")))).toEqual(["Pending"]);
    })
  );

  it.effect("cannot be accepted when Fidy does not know its answer arrived", () =>
    Effect.gen(function* () {
      const { agent, say, until, network } = yield* openAsistente();

      agent.answer = (): ReturnType<typeof saying> =>
        saying({ text: "¿Lo elimino?", cards: [review], command: Option.some(command) });
      network.answerAll(delivery, unavailable);
      yield* say("Elimina el gasto de Cabify");

      expect(changesOf(yield* until(reaches("Answered")))).toEqual(["Dropped"]);
    })
  );

  it.effect("is dropped when the day's limit is spent on accepting it", () =>
    Effect.gen(function* () {
      const { agent, run, until } = yield* openReview();

      agent.isSpent = true;
      yield* run(AnswerChange.make({ accepted: true }));

      const limited = yield* until((state) => Option.contains(state.assistant.limited, "Change"));

      expect(changesOf(limited)).toEqual(["Dropped"]);
      expect(limited.assistant.draft).toBe("");
    })
  );

  it.effect("tells the limit on coming back when the User left while accepting it", () =>
    Effect.gen(function* () {
      const { agent, run, until, network } = yield* openReview();
      const { id } = chatOf(yield* run(State.make({})));

      agent.isSpent = true;

      const { asked, release } = yield* network.hold(hosted);

      yield* run(AnswerChange.make({ accepted: true }));
      yield* asked;

      const left = yield* run(OpenConversation.make({ id: Option.none() }));

      expect(left.assistant.limited).toEqual(Option.none());

      yield* release;

      const listed = yield* until(lists("No se hizo ningún cambio"));

      expect(viewOf(listed).recent).toMatchObject([{ id, tone: "Quiet" }]);

      const back = yield* run(OpenConversation.make({ id: Option.some(id) }));

      expect(changesOf(back)).toEqual(["Dropped"]);
      expect(back.assistant.limited).toEqual(Option.some("Change"));
    })
  );

  it.effect("is made when accepting it is sent again after a failure", () =>
    Effect.gen(function* () {
      const { agent, run, until, network } = yield* openReview();

      network.answerNext(hosted, noConnection);
      yield* run(AnswerChange.make({ accepted: true }));

      const failed = yield* until(reaches("Answered", "Failed"));

      expect(changesOf(failed)).toEqual([]);
      expect(viewOf(failed).canRetry).toBe(true);
      expect(agent.turns).toHaveLength(1);

      yield* run(RetryMessage.make({}));
      yield* until((state) => changesOf(state).includes("Confirmed"));

      expect(agent.turns.map(({ said }) => said)).toEqual(["Elimina el gasto de Cabify", command]);
    })
  );
});

describe("the conversations", () => {
  it.effect("show the answer of a Turn asked elsewhere, without leaving the list", () =>
    Effect.gen(function* () {
      const { agent, run, until } = yield* openAsistente();

      beginTurn({ agent, text: "Desde la web", conversation: conversationNumbered(1), at: 0 });
      yield* run(RefreshDashboard.make({}));
      yield* until(lists("Fidy está pensando…"));
      agent.turns = agent.turns.map((turn) => ({
        ...turn,
        status: "completed",
        answer: Option.some(TranscriptText.make("Vas bien.")),
      }));
      yield* until(lists("Vas bien."));
    })
  );

  it.effect("go back to the start once the last one is deleted", () =>
    Effect.gen(function* () {
      const { run, earlier, network } = yield* openAsistente();

      earlier(["Única"], () => 1);
      yield* run(RefreshDashboard.make({}));
      yield* run(ListConversations.make({ all: true }));
      const { release } = yield* network.hold(forgetting);

      yield* run(AskToForget.make({ id: Option.some(conversationNumbered(1)) }));
      const deleting = yield* run(ForgetConversation.make({}));

      expect(deleting.assistant.listsAll).toBe(false);
      yield* release;
    })
  );

  it.effect("say what became of a latest message that has no answer", () =>
    Effect.gen(function* () {
      const { agent, say, run, until, earlier, network } = yield* openAsistente();

      earlier(["Falló", "Dudosa"], (index) => index + 1);
      agent.turns = agent.turns.map((turn, index) => ({
        ...turn,
        status: index === 0 ? "failed" : "unsure",
      }));

      const { asked, release } = yield* network.hold(progress);

      yield* say("Primera");
      yield* asked;
      yield* run(OpenConversation.make({ id: Option.none() }));
      yield* say("Segunda");

      const waiting = yield* run(OpenConversation.make({ id: Option.none() }));
      const rows = viewOf(waiting).days.flatMap(({ conversations }) => conversations);

      expect(new Map(rows.map(({ title, tone, detail }) => [title, [tone, detail]]))).toEqual(
        new Map([
          ["Primera", ["Quiet", Option.some("Fidy está pensando…")]],
          ["Segunda", ["Quiet", Option.some("Fidy está pensando…")]],
          ["Falló", ["Error", Option.some("Fidy no pudo responder")]],
          ["Dudosa", ["Warning", Option.some("No sabemos si el cambio se hizo")]],
        ])
      );

      yield* release;
      yield* until((state) => !lists("Fidy está pensando…")(state));
    })
  );

  it.effect("are deleted also while Fidy answers, and come back if that fails", () =>
    Effect.gen(function* () {
      const { agent, say, run, until, network } = yield* openAsistente();
      const { asked, release } = yield* network.hold(progress);
      const { id } = chatOf(yield* say("Gasté 45.000 en almuerzo"));

      yield* asked;
      yield* run(OpenConversation.make({ id: Option.none() }));
      network.answerNext(forgetting, noConnection);
      yield* run(AskToForget.make({ id: Option.some(id) }));

      const gone = yield* run(ForgetConversation.make({}));

      expect(viewOf(gone).recent).toEqual([]);

      yield* release;
      yield* until((state) => state.assistant.notForgotten.length === 1);
      yield* run(OpenConversation.make({ id: Option.some(id) }));
      yield* run(RetryMessage.make({}));
      yield* until(reaches("Answered"));

      expect(agent.turns).toHaveLength(1);

      yield* run(OpenConversation.make({ id: Option.none() }));

      const { assistant } = yield* run(RetryForget.make({}));

      expect(assistant.notForgotten).toEqual([]);
      yield* until(() => agent.turns.length === 0);
    })
  );

  it.effect("list first the one whose message was not sent, and keep it if deleting it fails", () =>
    Effect.gen(function* () {
      const { say, run, until, earlier, network } = yield* openAsistente();

      earlier(["Primera", "Segunda"], (index) => index + 1);
      yield* run(goTo("asistente"));
      yield* run(OpenConversation.make({ id: Option.some(conversationNumbered(1)) }));
      network.answerNext(hosted, noConnection);
      yield* say("Gasté 45.000 en almuerzo");
      yield* until(reaches("Answered", "Failed"));

      const left = viewOf(yield* run(OpenConversation.make({ id: Option.none() }))).recent;

      expect(left).toMatchObject([
        { title: "Primera", tone: "Error", detail: Option.some("Sin enviar") },
        { title: "Segunda", tone: "Quiet" },
      ]);

      network.answerNext(forgetting, noConnection);
      yield* run(AskToForget.make({ id: Option.some(conversationNumbered(1)) }));
      yield* run(ForgetConversation.make({}));

      const kept = yield* until((state) => state.assistant.notForgotten.length === 1);

      expect(viewOf(kept).recent).toEqual(left);

      yield* run(OpenConversation.make({ id: Option.some(conversationNumbered(1)) }));
      yield* run(RetryMessage.make({}));
      yield* until(reaches("Answered", "Answered"));
    })
  );

  it.effect("say so when Fidy opens without a connection, and are read on refresh", () =>
    Effect.gen(function* () {
      const { run, network, accounts } = yield* openApp();
      const { agent } = accounts.alice;

      beginTurn({ agent, text: "Primera", conversation: conversationNumbered(1), at: 0 });
      network.answerAll("GET /user", noConnection);

      const offline = yield* run(goTo("asistente"));

      expect(offline.assistant.loading).toBe("Failed");
      expect(offline.assistantView).toEqual(Option.none());

      network.answerNormally();

      expect(titlesOf(yield* run(RefreshDashboard.make({})))).toEqual(["Primera"]);
    })
  );

  it.effect("stay with a notice when they could not be refreshed", () =>
    Effect.gen(function* () {
      const { run, earlier, network } = yield* openAsistente();

      earlier(["Primera"], () => 1);
      yield* run(goTo("asistente"));
      network.answerNext(listing, noConnection);

      const stale = yield* run(RefreshDashboard.make({}));

      expect(stale.assistant).toMatchObject({ loading: "Ready", refreshFailed: true });
      expect(titlesOf(stale)).toEqual(["Primera"]);
      expect((yield* run(RefreshDashboard.make({}))).assistant.refreshFailed).toBe(false);
    })
  );

  it.effect("show at once that one that was not read is being read again", () =>
    Effect.gen(function* () {
      const { run, earlier, network, until } = yield* openAsistente();

      earlier(["Primera"], () => 1);
      yield* run(goTo("asistente"));
      network.answerNext(reading, unavailable);
      yield* run(OpenConversation.make({ id: Option.some(conversationNumbered(1)) }));
      const held = yield* network.hold(listing);
      const again = yield* network.hold(reading);
      const retrying = yield* Effect.forkChild(run(RefreshDashboard.make({})));

      yield* again.asked;
      expect(chatOf(yield* until(() => true)).loading).toBe("Loading");

      yield* again.release;
      yield* held.release;
      expect(chatOf(yield* Fiber.join(retrying)).loading).toBe("Ready");
    })
  );

  it.effect("offer to send again only what the app still holds", () =>
    Effect.gen(function* () {
      const { agent, run } = yield* openAsistente();
      const conversation = conversationNumbered(1);

      const opened = Effect.andThen(
        run(OpenConversation.make({ id: Option.none() })),
        run(OpenConversation.make({ id: Option.some(conversation) }))
      );

      beginTurn({ agent, text: "¿Cómo voy?", conversation, at: 0 });
      endUnfinished({ agent, status: "failed" });

      expect(viewOf(yield* opened).canRetry).toBe(true);

      beginTurn({ agent, text: command, conversation, at: 0 });
      endUnfinished({ agent, status: "failed" });

      const lost = yield* opened;

      expect(statusesOf(lost)).toEqual(["Failed", "Failed"]);
      expect(viewOf(lost).canRetry).toBe(false);
    })
  );

  it.effect("open at their latest messages and read the earlier ones in order", () =>
    Effect.gen(function* () {
      const { earlier, run, until } = yield* openAsistente();
      const texts = Array.from({ length: 25 }, (_, index) => `Mensaje ${index + 1}`);

      earlier(texts, () => 1);

      yield* run(goTo("asistente"));

      const opened = yield* run(
        OpenConversation.make({ id: Option.some(conversationNumbered(1)) })
      );

      expect(chatOf(opened)).toMatchObject({ earlier: true, title: "Mensaje 1" });
      expect(turnsOf(opened)[0]?.text).toEqual(Option.some("Mensaje 6"));

      const whole = yield* run(MoreTransactions.make({}));

      expect(turnsOf(whole).map(({ text }) => Option.getOrThrow(text))).toEqual(texts);
      expect(chatOf(whole).earlier).toBe(false);
    })
  );

  it.effect("keep waiting for an answer asked before opening them again", () =>
    Effect.gen(function* () {
      const { agent, say, run, until } = yield* openAsistente();

      agent.answer = Option.none;

      const { id } = chatOf(yield* say("¿Cómo voy?"));

      yield* run(OpenConversation.make({ id: Option.none() }));
      yield* run(goTo("asistente"));
      agent.answer = (): ReturnType<typeof saying> => saying({ text: "Vas bien." });
      yield* run(OpenConversation.make({ id: Option.some(id) }));

      const answered = yield* until(reaches("Answered"));

      expect(turnsOf(answered)[0]).toMatchObject({
        id: Option.some(turnIdOf(1)),
        answer: Option.some("Vas bien."),
      });
    })
  );

  it.effect("disappear when deleted, and come back with a notice when that fails", () =>
    Effect.gen(function* () {
      const { agent, earlier, run, until, network } = yield* openAsistente();
      const id = Option.some(conversationNumbered(1));

      earlier(["Primera", "Segunda"], (index) => index + 1);
      yield* run(goTo("asistente"));
      network.answerNext(forgetting, unavailable);

      const { release } = yield* network.hold(forgetting);

      yield* run(AskToForget.make({ id }));
      yield* run(ForgetConversation.make({}));

      const refused = yield* until((state) => state.assistant.notForgotten.length === 1);

      expect(titlesOf(refused)).toEqual(["Segunda", "Primera"]);

      const retried = yield* run(RetryForget.make({}));

      expect(retried.assistant.notForgotten).toEqual([]);
      expect(titlesOf(retried)).toEqual(["Segunda"]);

      yield* release;
      yield* until(() => agent.turns.length === 1);
    })
  );

  it.effect("are all deleted when several are deleted at once, or each can be retried", () =>
    Effect.gen(function* () {
      const { agent, earlier, run, until, network } = yield* openAsistente();

      const forget = Effect.fnUntraced(function* (index: number) {
        yield* run(AskToForget.make({ id: Option.some(conversationNumbered(index)) }));

        return yield* run(ForgetConversation.make({}));
      });

      earlier(["Primera", "Segunda", "Tercera"], (index) => index + 1);
      yield* run(goTo("asistente"));
      network.answerNext(forgetting, unavailable, unavailable);
      yield* forget(1);
      yield* forget(2);

      const refused = yield* until((state) => state.assistant.notForgotten.length === 2);

      expect(titlesOf(refused)).toEqual(["Tercera", "Segunda", "Primera"]);

      const { release } = yield* network.hold(forgetting);

      yield* run(HideForgetFailure.make({}));

      const { assistant } = yield* run(RetryForget.make({}));

      expect(assistant.notForgotten).toEqual([]);
      expect(titles(assistant.conversations)).toEqual(["Tercera", "Segunda"]);

      yield* forget(2);

      const emptied = yield* forget(3);

      expect(emptied.assistant.notForgotten).toEqual([]);
      expect(titlesOf(emptied)).toEqual([]);

      yield* release;
      yield* until(() => agent.turns.length === 0);
    })
  );

  it.effect("say when older ones or earlier messages could not be read, and read them again", () =>
    Effect.gen(function* () {
      const { earlier, run, until, network } = yield* openAsistente();
      const texts = Array.from({ length: 80 }, (_, index) => `Mensaje ${index + 1}`);

      earlier(texts, (index) => Math.max(0, index - 24));
      yield* run(goTo("asistente"));
      network.answerNext(listing, unavailable);

      const notListed = yield* run(MoreTransactions.make({}));

      expect(notListed.assistant).toMatchObject({ moreFailed: true, more: true });
      expect(titlesOf(notListed)).toHaveLength(50);

      const again = yield* network.hold(listing);
      const askingMore = yield* Effect.forkChild(run(MoreTransactions.make({})));

      yield* again.asked;
      yield* until((state) => !state.assistant.moreFailed);
      yield* again.release;

      const listed = yield* Fiber.join(askingMore);

      expect(listed.assistant).toMatchObject({ moreFailed: false, more: false });
      expect(new Set(titlesOf(listed)).size).toBe(56);

      yield* run(OpenConversation.make({ id: Option.some(conversationNumbered(0)) }));
      network.answerNext(reading, unavailable);

      const notRead = yield* run(MoreTransactions.make({}));

      expect(chatOf(notRead)).toMatchObject({ earlierFailed: true, earlier: true });
      expect(turnsOf(notRead)).toHaveLength(20);

      const read = yield* run(MoreTransactions.make({}));

      expect(chatOf(read)).toMatchObject({ earlierFailed: false, earlier: false });
      expect(turnsOf(read)).toHaveLength(25);
    })
  );

  it.effect("close when the one that is open is deleted", () =>
    Effect.gen(function* () {
      const { say, run, until } = yield* openAsistente();

      yield* say("Primera");

      const { id } = chatOf(yield* until((state) => titlesOf(state).length === 1));

      yield* run(AskToForget.make({ id: Option.some(id) }));

      const forgotten = yield* run(ForgetConversation.make({}));

      expect(forgotten.assistant).toMatchObject({ open: Option.none(), conversations: [] });
    })
  );

  it.effect("send nothing more once deleted, even a message about to be sent again", () =>
    Effect.gen(function* () {
      const { agent, say, run, until, network } = yield* openAsistente();

      yield* say("Primera");

      const { id } = chatOf(
        yield* until((state) => reaches("Answered")(state) && titlesOf(state).length === 1)
      );

      network.answerNext(hosted, noConnection);
      yield* say("Gasté 45.000 en almuerzo");
      yield* until(reaches("Answered", "Failed"));
      yield* run(OpenConversation.make({ id: Option.none() }));

      const { asked, release } = yield* network.hold(progress);

      yield* say("Otra");
      yield* asked;
      yield* run(OpenConversation.make({ id: Option.some(id) }));
      yield* run(RetryMessage.make({}));
      yield* run(AskToForget.make({ id: Option.some(id) }));
      yield* run(ForgetConversation.make({}));
      yield* release;
      yield* until(() => agent.turns.length === 1);
      yield* say("Última");
      yield* until((state) => reaches("Answered")(state) && titlesOf(state).length === 2);

      expect(agent.turns.map(({ said }) => said)).toEqual(["Otra", "Última"]);
    })
  );

  it.effect("stay deleted when a list asked for earlier arrives later", () =>
    Effect.gen(function* () {
      const { agent, earlier, run, until, network } = yield* openAsistente();
      const id = Option.some(conversationNumbered(1));

      earlier(["Primera", "Segunda"], (index) => index + 1);
      yield* run(goTo("asistente"));

      const { asked, release } = yield* network.holdAnswer(listing);
      const reading = yield* Effect.forkChild(run(goTo("asistente")));

      yield* asked;
      const asking = yield* Effect.forkChild(run(AskToForget.make({ id })));

      yield* until((state) => Option.isSome(state.assistant.toForget));

      const deleting = yield* Effect.forkChild(run(ForgetConversation.make({})));

      yield* until(() => agent.turns.length === 1);
      yield* release;
      yield* Fiber.join(reading);
      yield* Fiber.join(asking);
      yield* Fiber.join(deleting);

      expect(titlesOf(yield* run(State.make({})))).toEqual(["Segunda"]);
    })
  );

  it.effect("show what was written elsewhere when coming back to Asistente", () =>
    Effect.gen(function* () {
      const { agent, say, run, until } = yield* openAsistente();

      yield* say("Primera");

      const { id } = chatOf(
        yield* until((state) => reaches("Answered")(state) && titlesOf(state).length === 1)
      );

      beginTurn({ agent, text: "Desde la web", conversation: id, at: 0 });
      complete(agent);
      yield* run(goTo("inicio"));
      yield* run(goTo("asistente"));

      const caughtUp = yield* until((state) => turnsOf(state).length === 2);

      expect(turnsOf(caughtUp).map(({ text }) => Option.getOrThrow(text))).toEqual([
        "Primera",
        "Desde la web",
      ]);
    })
  );

  it.effect("stay as they were when one that does not exist is opened", () =>
    Effect.gen(function* () {
      const { say, run, until } = yield* openAsistente();

      yield* say("Primera");

      const { id } = chatOf(yield* until(reaches("Answered")));

      const same = yield* run(OpenConversation.make({ id: Option.some(conversationNumbered(9)) }));

      expect(chatOf(same).id).toBe(id);
    })
  );

  it.effect("say that they could not be read, are read on refresh and leave with the User", () =>
    Effect.gen(function* () {
      const { run, network, accounts } = yield* openApp();
      const { agent } = accounts.alice;

      beginTurn({ agent, text: "Primera", conversation: conversationNumbered(1), at: 0 });
      network.answerAll(listing, unavailable);

      const failed = yield* run(goTo("asistente"));

      expect(failed.assistant.loading).toBe("Failed");

      network.answerNormally();

      expect(titlesOf(yield* run(RefreshDashboard.make({})))).toEqual(["Primera"]);

      const left = yield* run(Logout.make({}));

      expect(left.assistant).toMatchObject({ loading: "Idle", conversations: [] });
    })
  );
});

const cop = (amount: bigint): Transaction["money"] => ({
  amount: BigDecimal.make(amount, 0),
  currency: "COP",
});

describe("what an answer shows", () => {
  const answeredWith = Effect.fnUntraced(function* (
    cards: ReadonlyArray<HostedCard>,
    opening: Partial<Opening> = {}
  ) {
    const app = yield* openAsistente(opening);

    app.agent.answer = (): ReturnType<typeof saying> =>
      saying({ text: "Esto encontré.", cards, command: Option.some(command) });
    yield* app.say("¿Cómo voy?");

    const [turn] = viewOf(yield* app.until(reaches("Answered"))).turns;

    return { ...app, turn: Option.getOrThrow(Option.fromUndefinedOr(turn)) };
  });

  const linkOf = ({ cards }: TurnView): CardLink =>
    Option.fromUndefinedOr(cards[0]).pipe(
      Option.flatMap(({ open }) => open),
      Option.map(({ link }) => link),
      Option.getOrThrow
    );

  it.effect("the month's spending, with a way to Inicio on that month", () =>
    Effect.gen(function* () {
      const { turn, run } = yield* answeredWith([
        {
          kind: "spending",
          month: "2026-02",
          total: cop(2184500n),
          rows: [{ categoryId: categoryIds.vivienda, spent: cop(1650000n) }],
        },
      ]);

      const [card] = turn.cards;

      expect(card).toMatchObject({
        heading: Option.some({ label: "Gastos de febrero", amount: "COP 2.184.500,00" }),
        lines: [{ name: "vivienda", amount: Option.some("COP 1.650.000,00") }],
        open: Option.some({ label: "Ver en Inicio" }),
      });

      const opened = yield* run(OpenCard.make({ link: linkOf(turn) }));

      expect(opened.route).toEqual(Inicio.make({}));
      expect(opened.dashboard).toMatchObject({ period: "last-month" });
    })
  );

  it.effect("the spending of a month that Inicio no longer shows, without a way there", () =>
    Effect.gen(function* () {
      const { turn } = yield* answeredWith([
        {
          kind: "spending",
          month: "2026-01",
          total: cop(1650000n),
          rows: [{ categoryId: categoryIds.vivienda, spent: cop(1650000n) }],
        },
      ]);

      expect(turn.cards).toMatchObject([
        { heading: Option.some({ label: "Gastos de enero" }), open: Option.none() },
      ]);
    })
  );

  it.effect("an approximate amount in a change, and whether the change takes something away", () =>
    Effect.gen(function* () {
      const facts = [
        {
          fact: "money" as const,
          before: Option.none(),
          after: Option.some(cop(95000n)),
          approximate: true,
        },
      ];

      const created = yield* answeredWith([{ kind: "review", change: "create-recurring", facts }]);

      expect(created.turn.review).toMatchObject(
        Option.some({ destructive: false, rows: [{ after: Option.some("COP 95.000,00 aprox.") }] })
      );

      const deleted = yield* answeredWith([{ kind: "review", change: "delete-budget", facts }]);

      expect(deleted.turn.review).toMatchObject(Option.some({ destructive: true }));

      const stopped = yield* answeredWith([{ kind: "review", change: "stop-recurring", facts }]);

      expect(stopped.turn.review).toMatchObject(Option.some({ destructive: true }));
    })
  );

  it.effect("each Budget with what is left or exceeded", () =>
    Effect.gen(function* () {
      const { turn, run } = yield* answeredWith([
        {
          kind: "budgets",
          month: "2026-05",
          rows: [
            { categoryId: categoryIds.mercado, cap: cop(280000n), spent: cop(236400n) },
            { categoryId: categoryIds.transporte, cap: cop(100000n), spent: cop(120000n) },
          ],
        },
      ]);

      expect(turn.cards[0]?.lines).toMatchObject([
        {
          name: "mercado",
          amount: Option.some("COP 43.600,00"),
          figure: Option.some({
            spent: "COP 236.400,00 de 280.000,00",
            rate: 84,
            standing: "near",
          }),
        },
        {
          name: "transporte",
          amount: Option.some("COP 20.000,00"),
          figure: Option.some({ rate: 120, standing: "over" }),
        },
      ]);

      const opened = yield* run(OpenCard.make({ link: linkOf(turn) }));

      expect(opened.route).toEqual(Presupuestos.make({}));
      expect(opened.budgets).toMatchObject({ month: "2026-05" });
    })
  );

  it.effect("the payments of a month, without a year that is obvious", () =>
    Effect.gen(function* () {
      const row = {
        planId: RecurringPlanId.make("60000001-0000-4000-8000-000000000001"),
        name: "Enel",
        categoryId: Option.some(categoryIds.servicios),
        remaining: Option.some(cop(95000n)),
      };

      const { turn, run } = yield* answeredWith([
        {
          kind: "recurring",
          month: "2027-01",
          total: cop(95000n),
          rows: [{ ...row, date: "2027-01-11", approximate: true }],
        },
        {
          kind: "recurring",
          month: "2027-03",
          total: cop(95000n),
          rows: [{ ...row, date: "2027-03-11", approximate: false, remaining: Option.none() }],
        },
      ]);

      expect(turn.cards).toMatchObject([
        {
          heading: Option.some({ label: "Por pagar en enero" }),
          lines: [
            { amount: Option.some("COP 95.000,00"), detail: Option.some("11 de ene. Aprox.") },
          ],
        },
        {
          heading: Option.some({ label: "Por pagar en marzo de 2027" }),
          lines: [{ amount: Option.none(), detail: Option.some("11 de mar. de 2027") }],
        },
      ]);

      const opened = yield* run(OpenCard.make({ link: linkOf(turn) }));

      expect(opened.route).toEqual(Recurrentes.make({}));
      expect(opened.recurring).toMatchObject({ month: "2027-01" });
    })
  );

  it.effect("a Transaction, which opens and comes back to the conversation", () =>
    Effect.gen(function* () {
      const [recorded] = usualMovements.slice(1);
      const transaction = Option.getOrThrow(Option.fromUndefinedOr(recorded));

      const { turn, run } = yield* answeredWith([{ kind: "transaction", transaction }], {
        transactions: usualMovements,
      });

      expect(turn.cards[0]?.lines).toMatchObject([
        {
          name: "El Corral",
          amount: Option.some("−COP 48.500,00"),
          detail: Option.some("restaurantes. Hoy. Almuerzo con Laura"),
        },
      ]);

      const opened = yield* run(OpenCard.make({ link: linkOf(turn) }));

      expect(opened.route).toEqual(Correccion.make({}));
      expect(Option.map(opened.corrections.open, (open) => open.transaction.id)).toEqual(
        Option.some(transaction.id)
      );

      expect((yield* run(LeaveCorrection.make({}))).route).toEqual(Asistente.make({}));
    })
  );

  it.effect("Movimientos when the Transaction no longer exists", () =>
    Effect.gen(function* () {
      const { run } = yield* answeredWith([]);
      const link = TransactionLink.make({ id: idOf(9) });
      const opened = yield* run(OpenCard.make({ link }));

      expect(opened.route).toEqual(Movimientos.make({}));
      expect(opened.corrections.open).toEqual(Option.none());
    })
  );

  it.effect("what the message already changed, before the change that waits", () =>
    Effect.gen(function* () {
      const text = "Registré un gasto de COP 5.000,00 en Restaurantes.";
      const { turn } = yield* answeredWith([{ kind: "earlier", text }, review]);

      expect(turn).toMatchObject({
        earlier: Option.some(text),
        answer: Option.some("¿Elimino este movimiento? No se puede recuperar."),
        cards: [],
      });
    })
  );

  it.effect("what the message already changed, before a change without facts", () =>
    Effect.gen(function* () {
      const text = "Creé un presupuesto de COP 300.000,00 para Restaurantes en marzo.";
      const question = "Olvidar el recuerdo «Me pagan los viernes».";
      const { agent, say, until } = yield* openAsistente();

      agent.answer = (): ReturnType<typeof saying> =>
        saying({
          text: `${text}\n\n${question}`,
          cards: [
            { kind: "earlier", text },
            { kind: "review", change: "other", facts: [] },
          ],
          command: Option.some(command),
        });
      yield* say("Haz los dos");

      expect(viewOf(yield* until(reaches("Answered"))).turns).toMatchObject([
        { earlier: Option.some(text), answer: Option.some(question) },
      ]);
    })
  );

  it.effect("a change with its earlier and new facts, in the User's words", () =>
    Effect.gen(function* () {
      const { turn } = yield* answeredWith([
        {
          kind: "review",
          change: "correct-transaction",
          facts: [
            { fact: "counterparty", before: Option.none(), after: Option.some("Cabify") },
            {
              fact: "money",
              before: Option.some(cop(28700n)),
              after: Option.some(cop(32500n)),
              approximate: false,
            },
            {
              fact: "category",
              before: Option.some(categoryIds.transporte),
              after: Option.some(categoryIds.restaurantes),
            },
            { fact: "date", before: Option.none(), after: Option.some("2026-03-17") },
            { fact: "notes", before: Option.some("Aeropuerto"), after: Option.none() },
          ],
        },
      ]);

      expect(turn.answer).toEqual(Option.some("¿Corrijo este movimiento?"));
      expect(turn.review).toEqual(
        Option.some({
          accept: "Corregir",
          destructive: false,
          done: "Movimiento corregido",
          rows: [
            { label: "Contraparte", before: Option.none(), after: Option.some("Cabify") },
            {
              label: "Monto",
              before: Option.some("COP 28.700,00"),
              after: Option.some("COP 32.500,00"),
            },
            {
              label: "Categoría",
              before: Option.some("🚌 transporte"),
              after: Option.some("🍽️ restaurantes"),
            },
            { label: "Fecha", before: Option.none(), after: Option.some("Ayer") },
            { label: "Notas", before: Option.some("Aeropuerto"), after: Option.none() },
          ],
        })
      );
    })
  );

  it.effect("coral for a change without facts that deletes something", () =>
    Effect.gen(function* () {
      const { turn } = yield* answeredWith([
        { kind: "review", change: "other-deletion", facts: [] },
      ]);

      expect(turn).toMatchObject({
        answer: Option.some("Esto encontré."),
        review: Option.some({ rows: [], accept: "Confirmar", destructive: true }),
      });
    })
  );

  const answering = Effect.fnUntraced(function* (text: string) {
    const app = yield* openAsistente();

    app.agent.answer = (): ReturnType<typeof saying> => saying({ text });
    yield* app.say("Ayúdame");

    const [turn] = viewOf(yield* app.until(reaches("Answered"))).turns;

    return { ...app, links: turn?.links ?? [] };
  });

  it.effect("a forwarding address that is copied, and says so when it was not", () =>
    Effect.gen(function* () {
      const address = `${"a1".repeat(24)}@fidymail.com`;

      const { links, run, clipboard } = yield* answering(
        `Tu dirección de reenvío es ${address}. Desde tu correo, reenvíale una compra.`
      );

      expect(links).toEqual([address]);

      const follow = FollowLink.make({ link: address });

      clipboard.isBroken = true;
      expect((yield* run(follow)).assistant).toMatchObject({
        addressCopies: 0,
        addressNotCopied: true,
      });

      clipboard.isBroken = false;
      expect((yield* run(follow)).assistant).toMatchObject({
        addressCopies: 1,
        addressNotCopied: false,
      });
      expect(clipboard.copied).toEqual([address]);

      clipboard.isBroken = true;
      yield* run(follow);
      expect((yield* run(HideCopyFailure.make({}))).assistant.addressNotCopied).toBe(false);
    })
  );

  it.effect("the page that connects an institution, and no other address or page", () =>
    Effect.gen(function* () {
      const page = "https://app.fidyapp.com/connections/continue?attempt=7f3e-a_1";

      const { links, run, clipboard } = yield* answering(
        `Abre ${page}. No https://app.fidyapp.com.evil.co/connections/continue?attempt=1 ni a@gmail.com`
      );

      expect(links).toEqual([page]);
      expect((yield* run(FollowLink.make({ link: page }))).openedPage).toEqual(Option.some(page));
      expect(clipboard.copied).toEqual([]);
    })
  );

  it.effect("Fidy's own sentence for a change without facts", () =>
    Effect.gen(function* () {
      const { turn } = yield* answeredWith([{ kind: "review", change: "other", facts: [] }]);

      expect(turn).toMatchObject({
        answer: Option.some("Esto encontré."),
        review: Option.some({ rows: [], accept: "Confirmar", done: "Cambio hecho" }),
      });
    })
  );

  it.effect("Fidy's own sentence when a Category in the change is not known", () =>
    Effect.gen(function* () {
      const { turn } = yield* answeredWith([
        {
          kind: "review",
          change: "correct-transaction",
          facts: [
            {
              fact: "category",
              before: Option.some(categoryIds.transporte),
              after: Option.some("10000000-0000-4000-8000-0000000000ff"),
            },
          ],
        },
      ]);

      expect(turn).toMatchObject({
        answer: Option.some("Esto encontré."),
        review: Option.some({ rows: [], accept: "Corregir" }),
      });
    })
  );

  it.effect("the three latest conversations first, and all of them by day", () =>
    Effect.gen(function* () {
      const { agent, run } = yield* openAsistente();
      const at = ["2026-03-16", "2026-03-17", "2026-03-18", "2026-03-18"];

      at.forEach((day, index) => {
        beginTurn({
          agent,
          text: `Mensaje ${index + 1}`,
          conversation: conversationNumbered(index + 1),
          at: Date.parse(`${day}T14:00:00Z`),
        });
        complete(agent);
      });

      const { recent, days, hasMoreThanRecent, nextMonth } = viewOf(yield* run(goTo("asistente")));

      expect(nextMonth).toBe("abril");

      expect((yield* run(ListConversations.make({ all: true }))).assistant.listsAll).toBe(true);
      expect((yield* run(ListConversations.make({ all: false }))).assistant.listsAll).toBe(false);

      expect(titles(recent)).toEqual(["Mensaje 4", "Mensaje 3", "Mensaje 2"]);
      expect(hasMoreThanRecent).toBe(true);
      expect(days.map(({ label, conversations }) => [label, ...titles(conversations)])).toEqual([
        ["Hoy", "Mensaje 4", "Mensaje 3"],
        ["Ayer", "Mensaje 2"],
        ["16 de marzo", "Mensaje 1"],
      ]);
    })
  );
});
