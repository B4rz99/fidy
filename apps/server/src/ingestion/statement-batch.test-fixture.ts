const batchCallIdDigits = 12;

export const batchCallId = (suffix: number): string =>
  `20000000-0000-4000-8000-${String(suffix).padStart(batchCallIdDigits, "0")}`;
