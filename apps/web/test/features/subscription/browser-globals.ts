import { vi } from "vitest";

const memoryStorage = (): Storage => {
  const items = new Map<string, string>();

  return {
    get length(): number {
      return items.size;
    },
    clear: (): void => items.clear(),
    getItem: (key): ReturnType<Storage["getItem"]> => items.get(key) ?? null,
    key: (index): ReturnType<Storage["key"]> => [...items.keys()][index] ?? null,
    removeItem: (key): void => {
      items.delete(key);
    },
    setItem: (key, value): void => {
      items.set(key, value);
    },
  };
};

const page = Object.assign(new EventTarget(), { visibilityState: "visible" });

export const showPage = (visibilityState: "visible" | "hidden"): void => {
  page.visibilityState = visibilityState;
  page.dispatchEvent(new Event("visibilitychange"));
};

export const stubBrowserGlobals = (): void => {
  page.visibilityState = "visible";
  vi.stubGlobal("sessionStorage", memoryStorage());
  vi.stubGlobal("document", page);
};
