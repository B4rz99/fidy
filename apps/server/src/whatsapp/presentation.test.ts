import { describe, expect, it } from "@effect/vitest";
import { DateTime, Option, Schema } from "effect";
import { Money } from "~/kernel/money.pure";
import {
  formatWhatsAppCounterparty,
  formatWhatsAppLocalDate,
  formatWhatsAppMoney,
} from "./operations";

describe("WhatsApp presentation", () => {
  it.each([
    ["123456789012345678.25", "USD", "123.456.789.012.345.678,25 USD"],
    ["12500", "COP", "12.500 pesos"],
    ["0", "COP", "0 pesos"],
  ] as const)("shows %s %s Money as %s", (amount, currency, shown) => {
    expect(formatWhatsAppMoney(Schema.decodeSync(Money)({ amount, currency }))).toBe(shown);
  });

  it("shows a date in the User's time zone", () => {
    expect(
      formatWhatsAppLocalDate({
        date: DateTime.makeUnsafe("2026-11-02T02:00:00Z"),
        timeZone: "America/Bogota",
      })
    ).toStrictEqual(Option.some("1 de noviembre de 2026"));
  });

  it.each([
    ["Pago *Tienda* visita evil.example/premio", Option.some("Pago Tienda visita")],
    ["*_~ https://evil.example www.premio.co", Option.none()],
    [
      "Almacenes Éxito Colombia Sucursal Centro Comercial Andino",
      Option.some("Almacenes Éxito Colombia Sucursal Centro"),
    ],
    ["Crepes & Waffles", Option.some("Crepes & Waffles")],
    [`${"a".repeat(39)}🍕 y más`, Option.some(`${"a".repeat(39)}🍕`)],
    ["Ho\u200bgar\n\u202eoculto", Option.some("Ho gar oculto")],
  ])("echoes the Counterparty name %s without links or formatting", (name, shown) => {
    expect(formatWhatsAppCounterparty(name)).toStrictEqual(shown);
  });
});
