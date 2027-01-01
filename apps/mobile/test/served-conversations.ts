import {
  type HostedAgentSessionId,
  type HostedCard,
  type HostedConversation,
  type HostedConversations,
  type HostedTurnProposal,
  type ReviewOutcome,
  TranscriptText,
  TranscriptTurnId,
} from "@fidy/server/client";
import { Option, Result } from "effect";

type Turn = (typeof HostedConversation.Type)["turns"][number];

export type Answered = Readonly<{
  text: string;
  cards: ReadonlyArray<HostedCard>;
  command: Option.Option<string>;
}>;

export type ServedTurn = Omit<Turn, "status"> &
  Readonly<{
    conversation: HostedAgentSessionId;
    status: Turn["status"] | "proposed";
    said: string;
    reply: Option.Option<Answered>;
  }>;

export type ServedAgent = {
  turns: ReadonlyArray<ServedTurn>;
  answer: (text: string) => Option.Option<Answered>;
  isSpent: boolean;
  begun: number;
  readonly ended: Set<HostedAgentSessionId>;
};

const uuidSuffixLength = 12;

const turnPageSize = 20;

const conversationPageSize = 50;

export const turnIdOf = (index: number): TranscriptTurnId =>
  TranscriptTurnId.make(`60000000-0000-4000-8000-${String(index).padStart(uuidSuffixLength, "0")}`);

export const saying = (
  answered: Pick<Answered, "text"> & Partial<Answered>
): Option.Option<Answered> => Option.some({ cards: [], command: Option.none(), ...answered });

export const servedAgent = (): ServedAgent => ({
  turns: [],
  answer: () => saying({ text: "Listo." }),
  isSpent: false,
  begun: 0,
  ended: new Set(),
});

const isUnsettled = ({ status }: ServedTurn): boolean =>
  status === "pending" || status === "proposed";

const isConfirmation = (text: string): boolean => text.startsWith("CONFIRMAR ");

const receiptLength = 64;

const receipt = "a".repeat(receiptLength);

type NotBegun = "awaiting_delivery" | "capacity_exceeded" | "conversation_ended";

export const beginTurn = ({
  agent,
  text,
  conversation,
  at,
}: Readonly<{
  agent: ServedAgent;
  text: string;
  conversation: HostedAgentSessionId;
  at: number;
}>): Result.Result<TranscriptTurnId, NotBegun> => {
  if (agent.turns.some(isUnsettled)) return Result.fail("awaiting_delivery");

  if (agent.isSpent) return Result.fail("capacity_exceeded");

  if (agent.ended.has(conversation)) return Result.fail("conversation_ended");

  agent.begun += 1;
  const id = turnIdOf(agent.begun);

  agent.turns = [
    ...agent.turns,
    {
      id,
      conversation,
      said: text,
      text: isConfirmation(text) ? Option.none() : Option.some(TranscriptText.make(text)),
      answer: Option.none(),
      cards: [],
      status: "pending",
      reply: Option.none(),
      at,
    },
  ];

  return Result.succeed(id);
};

const changed = (agent: ServedAgent, id: string, change: Partial<ServedTurn>): void => {
  agent.turns = agent.turns.map((turn) => (turn.id === id ? { ...turn, ...change } : turn));
};

const proposalOf = (
  id: TranscriptTurnId,
  { text, cards, command }: Answered
): typeof HostedTurnProposal.Type => {
  const proposal = { turnId: id, text: TranscriptText.make(text), receipt, cards };

  return Option.match(command, {
    onNone: () => proposal,
    onSome: (issued) => ({ ...proposal, confirmation: { command: issued } }),
  });
};

export const progressOf = ({
  agent,
  id,
}: Readonly<{ agent: ServedAgent; id: string }>):
  | typeof HostedTurnProposal.Type
  | "processing"
  | "interrupted"
  | "unauthenticated" => {
  const turn = agent.turns.find((each) => each.id === id);

  if (turn === undefined || turn.status === "completed") return "unauthenticated";

  if (!isUnsettled(turn)) return "interrupted";

  const reply = Option.orElse(turn.reply, () => agent.answer(turn.said));

  if (Option.isNone(reply)) return "processing";

  changed(agent, id, { status: "proposed", reply });

  return proposalOf(turn.id, reply.value);
};

export const acknowledge = ({
  agent,
  id,
}: Readonly<{ agent: ServedAgent; id: string }>): boolean => {
  const reply = Option.flatMap(
    Option.fromUndefinedOr(
      agent.turns.find((turn) => turn.id === id && turn.status === "proposed")
    ),
    (turn) => turn.reply
  );

  if (Option.isNone(reply)) return false;

  const { text, cards } = reply.value;

  changed(agent, id, {
    status: "completed",
    answer: Option.some(TranscriptText.make(text)),
    cards,
  });

  return true;
};

export const endUnfinished = ({
  agent,
  status,
}: Readonly<{ agent: ServedAgent; status: "failed" | "unsure" }>): void => {
  agent.turns = agent.turns.map((turn) => (isUnsettled(turn) ? { ...turn, status } : turn));
};

export const readChat = ({
  agent,
  id,
  before,
}: Readonly<{
  agent: ServedAgent;
  id: string;
  before: Option.Option<string>;
}>): typeof HostedConversation.Type => {
  const turns = agent.turns.filter(({ conversation }) => conversation === id);

  const end = Option.match(before, {
    onNone: () => turns.length,
    onSome: (cursor) => turns.findIndex((turn) => turn.id === cursor),
  });

  const start = Math.max(0, end - turnPageSize);

  return {
    earlier: start > 0,
    turns: turns
      .slice(start, end)
      .map(({ conversation: _conversation, said: _said, reply: _reply, status, ...turn }) => ({
        ...turn,
        status: status === "proposed" ? "pending" : status,
      })),
  };
};

const outcomeOf = (
  latest: ServedTurn,
  previous: Option.Option<ServedTurn>
): Option.Option<ReviewOutcome> => {
  const confirmed = latest.cards.some(({ kind }) => kind === "confirmed");
  const asked = confirmed ? previous : Option.some(latest);

  return Option.flatMap(asked, ({ cards }) => {
    const earlier = Option.fromUndefinedOr(
      cards.flatMap((card) => (card.kind === "earlier" ? [card.text] : []))[0]
    );

    return Option.fromUndefinedOr(
      cards.flatMap((card) =>
        card.kind === "review" ? [{ change: card.change, confirmed, earlier }] : []
      )[0]
    );
  });
};

export const listChats = ({
  agent,
  before,
}: Readonly<{
  agent: ServedAgent;
  before: Option.Option<string>;
}>): typeof HostedConversations.Type => {
  const latestFirst = agent.turns.toReversed();
  const ids = [...new Set(latestFirst.map(({ conversation }) => conversation))];

  const all = ids.flatMap((id) => {
    const latest = latestFirst.find(({ conversation }) => conversation === id);

    const opening = agent.turns.find(
      ({ conversation, text }) => conversation === id && Option.isSome(text)
    );

    return latest === undefined || opening === undefined
      ? []
      : [
          {
            id,
            cursor: latest.id,
            title: opening.said,
            answer: Option.map(latest.answer, String),
            review: outcomeOf(
              latest,
              Option.fromUndefinedOr(
                latestFirst.find((turn) => turn.conversation === id && turn.id !== latest.id)
              )
            ),
            status: latest.status === "proposed" ? "pending" : latest.status,
            at: latest.at,
          },
        ];
  });

  const start = Option.match(before, {
    onNone: () => 0,
    onSome: (cursor) => all.findIndex((each) => each.cursor === cursor) + 1,
  });

  return {
    conversations: all.slice(start, start + conversationPageSize),
    more: all.length > start + conversationPageSize,
  };
};

export const forgetChat = ({
  agent,
  id,
}: Readonly<{ agent: ServedAgent; id: string }>): boolean => {
  if (agent.turns.some((turn) => turn.conversation === id && isUnsettled(turn))) return false;

  agent.turns = agent.turns.filter(({ conversation }) => conversation !== id);

  return true;
};
