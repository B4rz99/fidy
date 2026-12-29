import { expect, it } from "@effect/vitest";
import { DateTime, Effect, Option } from "effect";
import {
  PATLifetimeDays,
  PATPairingClaimDecision,
  type PATPairingClaimInput,
  PATRecipientLabel,
} from "./model.pure";
import {
  buildPATDisclosure,
  buildPairedPATDisclosure,
  computePATExpiration,
  decidePATPairingClaim,
  patPairingExpiry,
  selectPATPairingPublicCodeSymbols,
} from "./decisions.pure";

const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");

const after = (milliseconds: number): DateTime.Utc => DateTime.add(now, { milliseconds });

const decide = (input: Partial<PATPairingClaimInput>): PATPairingClaimDecision =>
  Effect.runSync(
    decidePATPairingClaim({
      lifecycle: "pending_approval",
      proofMatches: true,
      wrongProofAttempts: 0,
      minimumPollIntervalSeconds: 5,
      lastAcceptedPollAt: Option.none(),
      expiresAt: after(1),
      attemptedAt: now,
      ...input,
    })
  );

const pending = PATPairingClaimDecision.Pending({ acceptedAt: now, minimumPollIntervalSeconds: 5 });

it("lets a right proof claim only an approved pairing and counts a wrong proof", () => {
  expect(decide({})).toEqual(pending);
  expect(decide({ lifecycle: "approved_awaiting_claim" })).toEqual(PATPairingClaimDecision.Claim());
  const lastAcceptedPollAt = Option.some(now);
  expect(decide({ proofMatches: false, wrongProofAttempts: 2, lastAcceptedPollAt })).toEqual(
    PATPairingClaimDecision.WrongProof({ wrongProofAttempts: 3 })
  );
  expect(decide({ proofMatches: false, wrongProofAttempts: 32_767 })).toEqual(
    PATPairingClaimDecision.WrongProof({ wrongProofAttempts: 32_767 })
  );
});

it("slows a poll that comes sooner than the interval", () => {
  const polled = (milliseconds: number): PATPairingClaimDecision =>
    decide({ lastAcceptedPollAt: Option.some(after(-milliseconds)) });

  expect(polled(1500)).toEqual(
    PATPairingClaimDecision.SlowDown({ minimumPollIntervalSeconds: 10, retryAfterSeconds: 9 })
  );
  expect(polled(4999)).toEqual(
    PATPairingClaimDecision.SlowDown({ minimumPollIntervalSeconds: 10, retryAfterSeconds: 6 })
  );
  expect(polled(5000)).toEqual(pending);
});

it("closes a pairing at its expiry and answers nothing for a closed one", () => {
  const expired = { expiresAt: now, proofMatches: false };
  expect(decide(expired)).toEqual(PATPairingClaimDecision.ExpireUnapproved());
  expect(decide({ ...expired, lifecycle: "approved_awaiting_claim" })).toEqual(
    PATPairingClaimDecision.RevokeUnclaimed()
  );
  expect(
    (["claimed", "expired_unapproved", "revoked_unclaimed"] as const).map((lifecycle) =>
      decide({ ...expired, lifecycle })
    )
  ).toEqual(Array.from({ length: 3 }, () => PATPairingClaimDecision.Invalid()));
});

it("ends a pairing after ten minutes and a PAT after its lifetime", () => {
  expect(DateTime.formatIso(patPairingExpiry(now))).toBe("2026-01-01T00:10:00.000Z");
  expect(
    PATLifetimeDays.literals.map((lifetimeDays) =>
      computePATExpiration({ createdAt: now, lifetimeDays }).pipe(
        Effect.runSync,
        DateTime.formatIso
      )
    )
  ).toEqual([
    "2026-01-08T00:00:00.000Z",
    "2026-01-31T00:00:00.000Z",
    "2026-04-01T00:00:00.000Z",
    "2027-01-01T00:00:00.000Z",
  ]);
});

it("maps only unbiased bytes to public code symbols, up to the maximum", () => {
  const bytes = [240, 0, 255, 239, 21, 3];
  expect(selectPATPairingPublicCodeSymbols({ bytes, maximum: 3 })).toBe("BZC");
});

it("discloses recipient, scopes, lifetime, expiry and who receives the PAT in Spanish", () => {
  const terms = `Nombre: “Mi agente”.

Alcances autorizados:
- Lectura: Consultar tus datos financieros en Fidy.
- Escritura: Crear y modificar tus datos financieros en Fidy.
- Tablero: Consultar y modificar tu tablero financiero en Fidy.

Duración fija: 7 días (168 horas). Vencimiento exacto: 2026-01-08T00:00:00.000Z.`;

  const expiresAt = DateTime.makeUnsafe("2026-01-08T00:00:00.000Z");

  const grant = {
    recipientLabel: PATRecipientLabel.make("Mi agente"),
    scopes: ["read", "write", "dashboard"],
    lifetimeDays: 7,
    reviewExpiresAt: expiresAt,
  } as const;

  const manual = buildPATDisclosure({ grant, expiresAt });
  expect(manual.startsWith(terms)).toBe(true);
  expect(manual).toContain("una sola vez en esta respuesta");
  const paired = buildPairedPATDisclosure({ grant, expiresAt });
  expect(paired.startsWith(terms)).toBe(true);
  expect(paired).toContain(
    "directamente al cliente que inició esta vinculación; este navegador no lo recibirá"
  );
});
