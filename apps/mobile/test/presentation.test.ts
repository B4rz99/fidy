import { afterEach, describe, expect, it, vi } from "@effect/vitest";
import type { Currency } from "@fidy/server/client";
import { DateTime, Effect, Option, Schema } from "effect";
import { AtomRegistry } from "effect/reactivity";
import { type AmountKey, pressKey } from "@/features/quick-record/amount";
import { calendarMonth, dayAt, dayLabel, monthFrom, startOfDay } from "@/features/quick-record/day";
import { todayAtom } from "@/features/quick-record/today";
import { feedDays, presentFeedRows } from "@/features/transactions/contract";
import { joinOffset } from "@/native/offset-parts";
import { SignedIn, SignedInUser } from "@/session/contract";
import { sessionAtom } from "@/session/owner";
import {
  type ColorScheme,
  type Palette,
  type TypeStyle,
  control,
  palettes,
  rounded,
  spacing,
  typography,
} from "@/ui/tokens";
import { alice, movement, namesOf } from "./fixtures";

const timeZone = "America/Bogota";

const user = Schema.decodeSync(SignedInUser)({
  id: alice,
  serviceMarket: "CO",
  locale: "es-CO",
  timeZone,
});

const rowsAt = (...moments: ReadonlyArray<string>): ReturnType<typeof presentFeedRows> =>
  presentFeedRows({
    transactions: moments.map((occurredAt, index) =>
      movement({ index, occurredAt, counterparty: `Comercio ${index}` })
    ),
    categories: [],
    user,
  });

describe("the days of the User", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("starts each day at midnight in the User's time zone", () => {
    const dayOf = (instant: string): string =>
      dayAt({ instant: DateTime.makeUnsafe(instant), timeZone });

    expect(dayOf("2026-01-01T04:59:59.999Z")).toBe("2025-12-31");
    expect(dayOf("2026-01-01T05:00:00.000Z")).toBe("2026-01-01");
    expect(DateTime.formatIso(startOfDay({ day: "2025-12-31", timeZone }))).toBe(
      "2025-12-31T05:00:00.000Z"
    );
  });

  it.each([
    [undefined, "2026-12-31", "Hoy"],
    ["2026-12-31", "2026-12-31", "Hoy"],
    ["2026-12-30", "2026-12-31", "Ayer"],
    ["2026-12-31", "2027-01-01", "Ayer"],
    ["2026-12-20", "2026-12-31", "20 de dic."],
    ["2026-12-30", "2027-01-01", "30 de dic. de 2026"],
  ])("reads %s, seen from %s, as %s", (chosen, today, label) => {
    expect(dayLabel({ chosen: Option.fromUndefinedOr(chosen), today })).toBe(label);
  });

  it("groups the rows of a list by day", () => {
    const rows = rowsAt(
      "2026-03-18T14:00:00.000Z",
      "2026-03-18T05:00:00.000Z",
      "2026-03-18T04:59:00.000Z",
      "2026-03-16T12:00:00.000Z"
    );

    const days = feedDays({ rows, today: "2026-03-18" });

    expect(days.map((day) => [day.label, ...namesOf(day.rows)])).toStrictEqual([
      ["Hoy", "Comercio 0", "Comercio 1"],
      ["Ayer", "Comercio 2"],
      ["16 de mar.", "Comercio 3"],
    ]);
    expect(feedDays({ rows: [], today: "2026-03-18" })).toStrictEqual([]);
  });

  it.effect("turns today into yesterday when midnight passes where the User is", () =>
    Effect.gen(function* () {
      vi.useFakeTimers({ now: Date.parse("2026-03-19T04:58:30.000Z") });

      const passMinute = Effect.tryPromise(() => vi.advanceTimersByTimeAsync(60_000));
      const registry = AtomRegistry.make();
      const rows = rowsAt("2026-03-18T14:00:00.000Z");

      const headings = (): ReadonlyArray<string> =>
        feedDays({ rows, today: registry.get(todayAtom) }).map(({ label }) => label);

      registry.set(sessionAtom, SignedIn.make({ user }));
      registry.mount(todayAtom);
      yield* passMinute;

      expect(headings()).toStrictEqual(["Hoy"]);

      yield* passMinute;

      expect(headings()).toStrictEqual(["Ayer"]);

      registry.dispose();
    })
  );

  it.each([
    { shown: "2028-02-29", title: "Febrero de 2028", blanks: 2, last: "2028-02-29", length: 29 },
    { shown: "2026-03-18", title: "Marzo de 2026", blanks: 0, last: "2026-03-31", length: 31 },
  ])("lays out the calendar of $title", ({ shown, title, blanks, last, length }) => {
    const month = calendarMonth(shown);

    expect([month.title, month.blanks, month.days.length]).toStrictEqual([title, blanks, length]);
    expect(month.days[0]).toStrictEqual({ day: `${shown.slice(0, 7)}-01`, number: 1 });
    expect(month.days.at(-1)).toStrictEqual({ day: last, number: length });
  });

  it("moves between months from their first day, also across a year", () => {
    expect(monthFrom({ day: "2028-03-31", months: -1 })).toBe("2028-02-01");
    expect(monthFrom({ day: "2026-12-31", months: 1 })).toBe("2027-01-01");
  });

  const split = [
    { type: "day", value: "18" },
    { type: "literal", value: ", " },
    { type: "timeZoneName", value: "GMT" },
    { type: "literal", value: "-" },
    { type: "hour", value: "05" },
    { type: "literal", value: ":" },
    { type: "minute", value: "00" },
  ] as const;

  it("joins a time zone offset that iOS splits, and changes no other date", () => {
    const [day, comma, zone] = split;
    const joined = [day, comma, { type: "timeZoneName", value: "GMT-05:00" }];
    const named = [zone, comma, day];
    const withoutZone = [day, comma];

    expect(joinOffset(split)).toStrictEqual(joined);
    expect(joinOffset(named)).toStrictEqual(named);
    expect(joinOffset(withoutZone)).toStrictEqual(withoutZone);
  });
});

const isAmountKey = (key: string): key is AmountKey => /^[\d,]$/u.test(key);

const typed = (keys: string, currency: Currency): string =>
  keys
    .split("")
    .reduce(
      (amount, key) => pressKey({ amount, currency, key: isAmountKey(key) ? key : "backspace" }),
      ""
    );

describe("the keypad", () => {
  it.each<Readonly<{ keys: string; currency: Currency; amount: string }>>([
    { keys: "999", currency: "COP", amount: "999" },
    { keys: "1234567", currency: "COP", amount: "1.234.567" },
    { keys: "1234<", currency: "COP", amount: "123" },
    { keys: "1,5<<", currency: "COP", amount: "1" },
    { keys: "<", currency: "COP", amount: "" },
    { keys: "05", currency: "COP", amount: "5" },
    { keys: "00", currency: "COP", amount: "0" },
    { keys: ",", currency: "COP", amount: "0," },
    { keys: "1,2,3", currency: "COP", amount: "1,23" },
    { keys: "1234567890123", currency: "COP", amount: "123.456.789.012" },
    { keys: "1234567890123,456", currency: "COP", amount: "123.456.789.012,45" },
    { keys: "1,2345", currency: "KWD", amount: "1,234" },
    { keys: "1,2", currency: "JPY", amount: "12" },
  ])("reads $keys in $currency as $amount", ({ keys, currency, amount }) => {
    expect(typed(keys, currency)).toBe(amount);
  });
});

const css = new Map(
  [
    ...(await Bun.file(new URL("../../../design/tokens.css", import.meta.url)).text()).matchAll(
      /--fidy-([\w-]+):\s*([^;]+);/gu
    ),
  ].map(([, name = "", value = ""]) => [name, value])
);

const FrontMatter = Schema.Struct({
  colors: Schema.Record(Schema.String, Schema.String),
  rounded: Schema.Record(Schema.String, Schema.String),
  spacing: Schema.Record(Schema.String, Schema.String),
});

const design = Schema.decodeUnknownSync(FrontMatter)(
  Bun.YAML.parse(
    (await Bun.file(new URL("../../../DESIGN.md", import.meta.url)).text()).split("---\n")[1] ?? ""
  )
);

const token = (name: string, scheme: ColorScheme = "light"): string => {
  const value = (css.get(name) ?? `no ${name}`).replaceAll(
    /var\(--fidy-([\w-]+)\)/gu,
    (_, other: string) => token(other, scheme)
  );

  const [, light = value, dark = value] = /^light-dark\((.+), (.+)\)$/u.exec(value) ?? [];

  return (scheme === "light" ? light : dark).toUpperCase();
};

const designColor = (name: string): string => {
  const value = design.colors[name] ?? `no ${name}`;
  const [, other] = /^\{colors\.(.+)\}$/u.exec(value) ?? [];

  return other === undefined ? value : designColor(other);
};

const pixels = (value = "missing"): number => Number(value.toLowerCase().replace("px", ""));

const paletteOf = (scheme: ColorScheme): Palette => ({
  primary: token("button-primary-default-background", scheme),
  onPrimary: token("button-primary-default-foreground", scheme),
  primaryPressed: token("button-primary-pressed-background", scheme),
  primaryBorder: token("button-primary-default-border", scheme),
  primaryPressedBorder: token("button-primary-pressed-border", scheme),
  secondaryPressed: token("button-secondary-pressed-background", scheme),
  selected: token("choice-selected-background", scheme),
  bubble: token("message-user-background", scheme),
  canvas: token("background-canvas", scheme),
  surface: token("background-surface", scheme),
  raised: token("background-raised", scheme),
  text: token("text-primary", scheme),
  textSecondary: token("text-muted", scheme),
  border: token("border-decorative-divider", scheme),
  borderControl: token("border-control", scheme),
  focus: token("focus-ring-color", scheme),
  success: designColor("success"),
  warning: designColor("warning"),
  error: designColor("error"),
  information: designColor("information"),
  pending: designColor("pending"),
  onPastel: designColor("on-pastel"),
  successForeground: token("semantic-success-foreground", scheme),
  successSubtle: token("semantic-success-subtle-background", scheme),
  errorForeground: token("semantic-error-foreground", scheme),
  errorSubtle: token("semantic-error-subtle-background", scheme),
  warningForeground: token("semantic-warning-foreground", scheme),
  warningSubtle: token("semantic-warning-subtle-background", scheme),
  informationForeground: token("semantic-info-foreground", scheme),
  informationSubtle: token("semantic-info-subtle-background", scheme),
  disabledFill: token("button-disabled-background", scheme),
  disabledForeground: token("button-disabled-foreground", scheme),
  disabledBorder: token("button-disabled-border", scheme),
  chart: {
    sage: designColor("chart-sage"),
    sky: designColor("chart-sky"),
    peach: designColor("chart-peach"),
    lavender: designColor("chart-lavender"),
    butter: designColor("chart-butter"),
    rose: designColor("chart-rose"),
  },
});

const styleOf = (name: string): TypeStyle => ({
  fontFamily: token(`type-${name}-weight`) === "600" ? "Poppins_600SemiBold" : "Poppins_400Regular",
  fontSize: pixels(token(`type-${name}-font-size`)),
  lineHeight: pixels(token(`type-${name}-line-height`)),
});

describe("the design of the app", () => {
  it("takes every color of both themes from the design", () => {
    expect(palettes).toStrictEqual({ light: paletteOf("light"), dark: paletteOf("dark") });
    expect(palettes).toMatchObject({
      light: {
        primary: designColor("primary"),
        onPrimary: designColor("on-primary"),
        primaryPressed: designColor("primary-pressed"),
        selected: designColor("secondary"),
        canvas: designColor("neutral"),
        surface: designColor("surface"),
        text: designColor("on-surface"),
        textSecondary: designColor("text-secondary"),
        focus: designColor("focus"),
        border: designColor("border"),
        borderControl: designColor("border-control"),
      },
      dark: {
        canvas: designColor("dark-canvas"),
        surface: designColor("dark-surface"),
        raised: designColor("dark-raised"),
        border: designColor("dark-border"),
        borderControl: designColor("dark-border-control"),
        focus: designColor("dark-focus"),
        text: designColor("dark-text"),
        textSecondary: designColor("dark-text-secondary"),
      },
    });
  });

  it("takes its text styles and measures from the design", () => {
    const { xs, sm, md, lg, xl } = design.spacing;

    expect(typography).toStrictEqual({
      amount: styleOf("amount"),
      screenTitle: styleOf("screen-title"),
      sectionTitle: styleOf("section-title"),
      body: styleOf("body"),
      label: styleOf("label"),
      caption: styleOf("caption"),
    });
    expect(spacing).toStrictEqual({
      xs: pixels(xs),
      sm: pixels(sm),
      md: pixels(md),
      lg: pixels(lg),
      xl: pixels(xl),
    });
    expect(Object.values(spacing)).toStrictEqual(
      [4, 8, 16, 24, 32].map((step) => pixels(token(`space-${step}`)))
    );
    expect(rounded).toStrictEqual({
      label: pixels(token("radius-label")),
      control: pixels(token("radius-control")),
      card: pixels(token("radius-card")),
      full: pixels(design.rounded["full"]),
    });
    expect(control.minimumHeight).toBe(pixels(token("touch-target")));
  });
});
