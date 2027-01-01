import { Option } from "effect";
import { readModelSafeText, toModelSafeText, withoutRedactions } from "~/ingestion/model.pure";
import { formatWhatsAppCounterparty } from "~/whatsapp/operations";

export const safeCounterparty = (counterparty: Option.Option<string>): Option.Option<string> =>
  Option.flatMap(counterparty, (name) =>
    formatWhatsAppCounterparty(withoutRedactions(readModelSafeText(toModelSafeText(name))))
  );

export const echoedCounterparty = (counterparty: Option.Option<string>): string =>
  counterparty.pipe(
    safeCounterparty,
    Option.match({ onNone: () => "", onSome: (name) => ` en ${name}` })
  );
