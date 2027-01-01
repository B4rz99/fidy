import { Option } from "effect";
import { TranscriptText } from "~/agent/model.pure";

const captureVerb =
  /(?:^|[.!]\s+)(?:(?:por favor|fidy)[,:]?\s+)?(?:gast[eé]|pagu[eé]|compr[eé]|recib[ií]|cobr[eé]|registra|registrar|anota|anotar|guarda|guardar)(?=\s|$)/iu;

const compactCapture = /^(?:COP\s*|\$\s*)?\d[\d.,]*(?:\s*(?:mil|k|COP))?\s+\p{L}/iu;

const onlyQuestions = /^(?:\s*Claro[,.:])?(?:\s*¿[^¿?]+\?)+\s*$/u;

const claimsRecord =
  /(?<!\p{L})(?:(?:registr|anot|guard|agregu|añad)[éí]|(?:registr|anot|guard|agreg|añad)[ai]d[oa]s?|qued[óo]|ayud[oe]|algo más)(?!\p{L})/iu;

const asksTheUser = (answer: string): boolean =>
  onlyQuestions.test(answer) && !claimsRecord.test(answer);

export const asksToRecord = (request: string): boolean =>
  captureVerb.test(request) || compactCapture.test(request);

export const unrecordedReply = ({
  request,
  answer,
}: Readonly<{ request: string; answer: string }>): Option.Option<TranscriptText> =>
  asksToRecord(request) && !asksTheUser(answer)
    ? Option.some(
        TranscriptText.make(
          "No pude confirmar el registro de esa transacción. Revisa tus movimientos antes de intentarlo de nuevo; si no aparece, vuelve a enviar el importe, la moneda y la fecha."
        )
      )
    : Option.none();
