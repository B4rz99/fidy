import type { HostedConversation, TranscriptTurnId } from "@fidy/server/client";
import { Array as Arr, Equal, Option } from "effect";
import type { ChatTurn, ShownTurn } from "./contract";

export type ServerTurn = (typeof HostedConversation.Type)["turns"][number];

export type Confirmation = Readonly<{ turn: TranscriptTurnId; command: string }>;

const statuses = {
  pending: "Waiting",
  completed: "Answered",
  failed: "Failed",
  unsure: "Unsure",
} as const satisfies Readonly<Record<ServerTurn["status"], ChatTurn["status"]>>;

export const readTurn = ({ id, status, ...turn }: ServerTurn): ChatTurn => ({
  ...turn,
  key: id,
  id: Option.some(id),
  status: statuses[status],
});

export const sentSince = ({
  read,
  known,
  text,
}: Readonly<{
  read: ReadonlyArray<ServerTurn>;
  known: ReadonlyArray<ChatTurn>;
  text: Option.Option<string>;
}>): Option.Option<ServerTurn> => {
  const ids = new Set(known.flatMap(({ id }) => Option.toArray(id)));

  return Arr.findFirst(read, (turn) => !ids.has(turn.id) && Equal.equals(turn.text, text));
};

const hasCard = ({ cards }: ChatTurn, wanted: ChatTurn["cards"][number]["kind"]): boolean =>
  cards.some(({ kind }) => kind === wanted);

const answeredChange = (reply: ChatTurn): ShownTurn["change"] => {
  if (Option.isSome(reply.text)) return Option.some("Dropped");

  if (reply.status === "Waiting") return Option.some("Confirming");

  if (reply.status !== "Answered") return Option.none();

  return Option.some(hasCard(reply, "confirmed") ? "Confirmed" : "Dropped");
};

const wasSentAgain = ({ status, text }: ChatTurn, next: Option.Option<ChatTurn>): boolean =>
  status === "Failed" &&
  Option.isSome(text) &&
  Option.exists(next, (later) => Equal.equals(later.text, text));

export const shownTurns = ({
  turns,
  confirmations,
}: Readonly<{
  turns: ReadonlyArray<ChatTurn>;
  confirmations: ReadonlyArray<Confirmation>;
}>): ReadonlyArray<ShownTurn> =>
  turns.flatMap((turn, index): ReadonlyArray<ShownTurn> => {
    if (hasCard(turn, "confirmed") || wasSentAgain(turn, Arr.get(turns, index + 1))) return [];

    if (!hasCard(turn, "review")) return [{ ...turn, change: Option.none() }];

    const isOpen = confirmations.some((open) => Option.contains(turn.id, open.turn));

    const change = Option.match(Arr.get(turns, index + 1), {
      onNone: () => Option.some(isOpen ? ("Pending" as const) : ("Dropped" as const)),
      onSome: answeredChange,
    });

    return [{ ...turn, change }];
  });
