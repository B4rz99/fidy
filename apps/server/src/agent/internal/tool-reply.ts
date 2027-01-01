import { type Data, Option, Predicate, Schema } from "effect";
import { type CanonicalToolOutcome, TranscriptText } from "~/agent/model.pure";
import type { CanonicalOperationId } from "~/canonical-operations/model.pure";
import { ConnectInstitutionResult } from "~/connections/model.pure";
import { type OperationId, operationCatalog } from "~/api";
import type {
  HostedContinuationEvent,
  HostedConversationChannel,
} from "~/hosted-inference/declarations";
import { forwardingAddressPromise } from "~/agent/agent-contract";

type HostedToolEvent = Data.TaggedEnum.Value<HostedContinuationEvent, "ToolResult">;

export type HostedToolAction = Readonly<{ event: HostedToolEvent }>;

export const markNoticesSeenOperation: OperationId = "notices.markNoticesSeen";

export const isChange = (operation: string): boolean =>
  operation !== markNoticesSeenOperation &&
  operationCatalog.byId.get(operation)?.policy.kind === "mutation";

const queryAbsence = Schema.Struct({ error: Schema.Struct({ code: Schema.Literal("not_found") }) });

export const confirmedQueryResult = (outcome: CanonicalToolOutcome): boolean =>
  Predicate.isTagged(outcome, "Succeeded") ||
  (Predicate.isTagged(outcome, "CanonicalOperationFailed") &&
    Schema.is(queryAbsence)(outcome.failure));

export const failedQueryReply = (
  actions: ReadonlyArray<HostedToolAction>
): Option.Option<TranscriptText> =>
  actions.some(
    (action) =>
      operationCatalog.byId.get(action.event.operation)?.policy.kind === "query" &&
      !confirmedQueryResult(action.event.outcome)
  )
    ? Option.some(
        TranscriptText.make(
          "No pude completar la consulta solicitada. No puedo confirmar sus resultados. Inténtalo de nuevo."
        )
      )
    : Option.none();

const ForwardingRead = Schema.Struct({
  data: Schema.Struct({ address: Schema.Struct({ address: Schema.String }) }),
});

const manualForwardInstruction =
  "Desde tu correo, reenvíale el correo de una compra reciente de tu banco y te aviso cuando la registre.";

const addressText = (address: string): TranscriptText =>
  TranscriptText.make(`Tu dirección de reenvío es ${address}. ${manualForwardInstruction}`);

const manualForwardRequest = TranscriptText.make(
  forwardingAddressPromise + " " + manualForwardInstruction
);

export const forwardingReadReply = (output: unknown): Option.Option<TranscriptText> =>
  Option.map(Schema.decodeUnknownOption(ForwardingRead)(output), ({ data }) =>
    addressText(data.address.address)
  );

const EnabledForwarding = Schema.Struct({ data: Schema.Struct({ address: Schema.String }) });

const enabledForwardingReply = (
  output: unknown,
  channel: HostedConversationChannel
): Option.Option<TranscriptText> =>
  channel === "whatsapp"
    ? Option.some(manualForwardRequest)
    : Option.map(Schema.decodeUnknownOption(EnabledForwarding)(output), ({ data }) =>
        addressText(data.address)
      );

const Continuation = Schema.Struct({ data: ConnectInstitutionResult });

export const connectionLink = ({ event }: HostedToolAction): Option.Option<TranscriptText> =>
  event.operation === "connections.connectInstitution" &&
  Predicate.isTagged(event.outcome, "Succeeded")
    ? Option.flatMap(Schema.decodeUnknownOption(Continuation)(event.outcome.output), ({ data }) =>
        data.type === "continue_in_browser"
          ? Option.some(
              TranscriptText.make("Para autorizar la conexión, abre " + data.continuation.url)
            )
          : Option.none()
      )
    : Option.none();

export const nextStepReply = ({
  action,
  channel,
}: Readonly<{
  action: HostedToolAction;
  channel: HostedConversationChannel;
}>): Option.Option<TranscriptText> =>
  action.event.operation === "ingestion.enableEmailForwarding" &&
  Predicate.isTagged(action.event.outcome, "Succeeded")
    ? enabledForwardingReply(action.event.outcome.output, channel)
    : connectionLink(action);

const uncommittedOutcomes: ReadonlyArray<string> = [
  "CanonicalOperationFailed",
  "ToolInputRejected",
] satisfies ReadonlyArray<CanonicalToolOutcome["_tag"]>;

type SettledCall = Readonly<{ operation: CanonicalOperationId; outcome: string }>;

export const mayHaveChanged = ({ operation, outcome }: SettledCall): boolean =>
  isChange(operation) && !uncommittedOutcomes.includes(outcome);

export const unfinishedAnswer = ({
  calls,
  documentInProgress,
}: Readonly<{
  calls: ReadonlyArray<SettledCall>;
  documentInProgress: boolean;
}>): TranscriptText => {
  if (calls.some(mayHaveChanged)) {
    return TranscriptText.make(
      "Una operación se completó; el estado de las demás no está confirmado."
    );
  }

  return TranscriptText.make(
    documentInProgress
      ? "Sigo procesando el archivo. Las Transacciones aparecerán en Fidy cuando termine."
      : "No pude completar tu solicitud en este momento. Inténtalo más tarde."
  );
};
