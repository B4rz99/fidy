import { Option } from "effect";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  type PATDraft,
  preservePATDraft,
  resumePATDraft,
} from "@/features/pats/reauthentication-draft";
import { PATRecipientLabel } from "@/transport/client";

const userId = "f1d1a000-0000-4000-8000-000000000001";

const anotherUserId = "f1d1a000-0000-4000-8000-000000000002";

const preservedAt = Date.UTC(2026, 9, 15);

const lifetime = 20 * 60_000;

const draft: PATDraft = {
  recipientLabel: PATRecipientLabel.make("Hoja de cálculo"),
  scopes: ["read", "dashboard"],
  lifetimeDays: 30,
};

const stored = new Map<string, string>();

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: preservedAt });
  vi.stubGlobal("window", {
    sessionStorage: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
      removeItem: (key: string) => stored.delete(key),
    },
  });
  expect(preservePATDraft({ userId, draft })).toBe(true);
});

afterEach(() => {
  stored.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("restores the whole draft once for the same User until 20 minutes have passed", () => {
  vi.setSystemTime(preservedAt + lifetime - 1);
  expect(resumePATDraft(userId)).toStrictEqual(Option.some(draft));
  expect(resumePATDraft(userId)).toStrictEqual(Option.none());
});

it("discards the draft after 20 minutes", () => {
  vi.setSystemTime(preservedAt + lifetime);
  expect(resumePATDraft(userId)).toStrictEqual(Option.none());
});

it("discards the draft when another User resumes it", () => {
  expect(resumePATDraft(anotherUserId)).toStrictEqual(Option.none());
  expect(resumePATDraft(userId)).toStrictEqual(Option.none());
});

it.each([
  ["cut off", (text: string): string => text.slice(0, -1)],
  ["of another version", (text: string): string => text.replace('"version":1', '"version":2')],
  ["with an unknown scope", (text: string): string => text.replace('"read"', '"admin"')],
  ["longer than a draft can be", (text: string): string => text.padEnd(2049)],
])("discards stored text that is %s", (_case, damage) => {
  stored.forEach((text, key) => stored.set(key, damage(text)));
  expect(resumePATDraft(userId)).toStrictEqual(Option.none());
  expect(stored.size).toBe(0);
});
