import { Option } from "effect";
import { readModelSafeText, toModelSafeText, withoutRedactions } from "~/ingestion/model.pure";
import { formatWhatsAppCounterparty } from "~/whatsapp/operations";

export const echoedCounterparty = (counterparty: Option.Option<string>): string =>
  counterparty.pipe(
    Option.flatMap((name) =>
      formatWhatsAppCounterparty(withoutRedactions(readModelSafeText(toModelSafeText(name))))
    ),
    Option.match({ onNone: () => "", onSome: (name) => ` en ${name}` })
  );
