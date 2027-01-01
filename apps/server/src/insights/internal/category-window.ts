import { DateTime } from "effect";
import { IanaTimeZone } from "~/kernel/context.pure";
import { decideDaytimeDeliveryWindow } from "~/kernel/time.pure";

const dayMs = 86400000;

const zone = IanaTimeZone.make("America/Bogota");

export const disclosureWindowAt = (current: number): number => {
  const now = DateTime.makeUnsafe(current);

  const window = decideDaytimeDeliveryWindow({
    now,
    earliestAt: now,
    expiresAt: DateTime.makeUnsafe(current + dayMs),
    timeZone: zone,
  });

  return window.status === "deferred" ? window.until : current;
};
