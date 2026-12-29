import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const css = readFileSync(new URL("../design/tokens.css", import.meta.url), "utf8");

const tokens = new Map(
  Array.from(css.matchAll(/--fidy-([\w-]+):\s*([^;]+);/gu), ([, name = "", value = ""]) => [
    name,
    value,
  ])
);

const colorOf = (theme = "", name = "") => {
  const themed = (tokens.get(name) ?? "").replace(
    /^light-dark\((.+), (.+)\)$/u,
    theme === "light" ? "$1" : "$2"
  );

  const color = themed.replace(
    /^var\(--fidy-(.+)\)$/u,
    (_, reference = "") => tokens.get(String(reference)) ?? ""
  );

  assert.match(color, /^#[\da-f]{6}$/u, `${name} has no ${theme} color`);

  return color;
};

const luminance = (color = "") => {
  const [red = 0, green = 0, blue = 0] = [1, 3, 5].map((start) => {
    const channel = Number.parseInt(color.slice(start, start + 2), 16) / 255;

    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });

  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
};

const contrast = (first = "", second = "") => {
  const [darker = 0, lighter = 0] = [luminance(first), luminance(second)].sort(
    (left, right) => left - right
  );

  return (lighter + 0.05) / (darker + 0.05);
};

const backgrounds = ["background-canvas", "background-surface", "background-raised"];

const textPairs = [
  ...["primary-default", "primary-hover", "primary-pressed", "disabled"].map((state) => [
    `button-${state}-foreground`,
    `button-${state}-background`,
  ]),
  ...["success", "warning", "error", "info"].flatMap((meaning) =>
    [`semantic-${meaning}-subtle-background`, ...backgrounds].map((background) => [
      `semantic-${meaning}-foreground`,
      background,
    ])
  ),
];

const edgePairs = ["border-control", "focus-ring-color", "button-primary-default-border"].flatMap(
  (edge) => backgrounds.map((background) => [edge, background])
);

const belowContrast = (theme = "", pairs = [[""]], minimum = 0) =>
  pairs.flatMap(([foreground, background]) => {
    const ratio = contrast(colorOf(theme, foreground), colorOf(theme, background));

    return ratio >= minimum ? [] : [`${foreground} on ${background}: ${ratio.toFixed(2)}`];
  });

await Promise.all(
  ["light", "dark"].map((theme) =>
    test(`the ${theme} theme keeps the brand lime and readable contrast`, () => {
      assert.equal(colorOf(theme, "button-primary-default-background"), "#88cc20");
      assert.deepEqual(belowContrast(theme, textPairs, 4.5), []);
      assert.deepEqual(belowContrast(theme, edgePairs, 3), []);
    })
  )
);
