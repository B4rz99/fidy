const formatter = new Intl.DateTimeFormat("es-CO", {
  dateStyle: "long",
  timeStyle: "short",
  timeZone: "America/Bogota",
});

const erasureDate = new Intl.DateTimeFormat("es-CO", {
  day: "numeric",
  month: "long",
  timeZone: "America/Bogota",
});

export const formatErasureDate = (epochMilliseconds: number): string =>
  erasureDate.format(epochMilliseconds);

export const formatPrivacyTime = (epochMilliseconds: number): string =>
  `${formatter.format(epochMilliseconds)} (hora de Colombia)`;
