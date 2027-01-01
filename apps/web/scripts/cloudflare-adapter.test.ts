import { it } from "@effect/vitest";
import { Effect } from "effect";
import { expect } from "vitest";

const readSections = Effect.map(
  Effect.tryPromise(() =>
    Bun.file(new URL("../cloudflare/production/_headers", import.meta.url)).text()
  ),
  (text): ReadonlyMap<string, ReadonlyArray<string>> =>
    new Map(
      text
        .trim()
        .split(/\n\s*\n/u)
        .map((section) => {
          const [path = "", ...lines] = section.split("\n");

          return [path, lines.map((line) => line.trim())];
        })
    )
);

const policyOf = (lines: ReadonlyArray<string> = []): ReadonlyArray<string> =>
  lines
    .filter((line) => line.startsWith("Content-Security-Policy: "))
    .flatMap((line) => line.slice("Content-Security-Policy: ".length).split("; "));

it.effect(
  "serves every page closed to other origins and opens only what the application host needs",
  () =>
    Effect.gen(function* () {
      const sections = yield* readSections;
      const everywhere = sections.get("/*") ?? [];
      const application = sections.get("https://app.fidyapp.com/*") ?? [];
      const lines = [...sections.values()].flat();

      expect([...sections.keys()]).toStrictEqual([
        "/*",
        "https://app.fidyapp.com/*",
        "/login",
        "/assets/*",
      ]);
      expect(policyOf(everywhere)).toEqual(
        expect.arrayContaining([
          "connect-src 'none'",
          "frame-ancestors 'none'",
          "worker-src 'none'",
        ])
      );
      expect(application[0]).toBe("! Content-Security-Policy");
      expect(policyOf(application)).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/^connect-src https:\/\/api\.fidyapp\.com(?: |$)/u),
          "frame-ancestors 'none'",
          "worker-src 'none'",
        ])
      );

      const protections = [
        "Strict-Transport-Security: max-age=31536000",
        "Cross-Origin-Opener-Policy: same-origin",
        "Cross-Origin-Resource-Policy: same-origin",
        "Referrer-Policy: no-referrer",
        "X-Content-Type-Options: nosniff",
        "X-Frame-Options: DENY",
      ];

      expect(everywhere).toEqual(expect.arrayContaining(protections));
      expect(lines.filter((line) => protections.includes(line))).toHaveLength(protections.length);
      expect(lines.filter((line) => line.startsWith("X-Robots-Tag"))).toStrictEqual([]);
    })
);

it.effect("allows provider popups from login alone and caches only hashed assets", () =>
  Effect.gen(function* () {
    const sections = yield* readSections;
    const lines = [...sections.values()].flat();

    expect(sections.get("/login")).toStrictEqual([
      "! Cross-Origin-Opener-Policy",
      "Cross-Origin-Opener-Policy: same-origin-allow-popups",
    ]);
    expect(lines.filter((line) => line.endsWith("same-origin-allow-popups"))).toHaveLength(1);
    expect(sections.get("/*")).toContain("Cache-Control: no-cache");
    expect(sections.get("/assets/*")).toStrictEqual([
      "! Cache-Control",
      "Cache-Control: public, max-age=31536000, immutable",
    ]);
    expect(lines.filter((line) => line.includes("Cache-Control"))).toHaveLength(3);
  })
);
