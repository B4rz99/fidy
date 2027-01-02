import { browserLoginPairingLifetime } from "@fidy/server/client";
import { DateTime, Duration } from "effect";

const twoDigits = (value: number): string => String(value).padStart(2, "0");

export const validityLeft = ({
  expiresAt,
  now,
}: Readonly<{ expiresAt: DateTime.Utc; now: DateTime.Utc }>): string => {
  const secondsLeft = Math.min(
    Duration.toSeconds(browserLoginPairingLifetime),
    Math.max(0, Math.ceil(now.pipe(DateTime.distance(expiresAt), Duration.toSeconds)))
  );

  const { minutes, seconds } = Duration.parts(Duration.seconds(secondsLeft));

  return `${twoDigits(minutes)}:${twoDigits(seconds)}`;
};
