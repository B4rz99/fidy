import { type Cause, Effect, Option } from "effect";
import { createElement } from "react";
import { afterEach, beforeEach, expect, it } from "vitest";
import { BackupRecoveryFeature } from "@/features/recovery/feature";
import {
  closePages,
  control,
  holdTime,
  installClipboard,
  leavePage,
  makeServer,
  openPage,
  passTime,
  press,
  shown,
} from "../provider-link/mounted-feature.fixture";

const code = "ABCDE-FGHJK-LMNPQ-RSTUV-WXYZ2";

const discloseCode: Effect.Effect<HTMLElement, Cause.UnknownError> = Effect.gen(function* () {
  const server = makeServer();

  const page = openPage({
    feature: createElement(BackupRecoveryFeature),
    server,
    values: [],
    content: "",
  });

  server.answer("/recovery/backup-code/rotate", {
    data: {
      status: "rotated",
      backupRecoveryCode: code,
      rotatedAt: "2026-06-01T12:00:00.000Z",
    },
    next: [],
  });
  press("Crear un código nuevo");
  press("Confirmar código nuevo");
  yield* shown(() => expect(page.textContent).toContain(code));

  return page;
});

beforeEach(() => holdTime());

afterEach(closePages);

it.each([
  ["clears its copy", code, ""],
  ["keeps unrelated clipboard text", "texto ajeno", "texto ajeno"],
])("leaving the page removes a copied BackupRecoveryCode and %s", (_, copied, left) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const clipboard = installClipboard();
      const page = yield* discloseCode;
      press("Copiar código");
      yield* shown(() => control("Copiado"));
      expect(clipboard.text()).toBe(code);

      clipboard.replace(copied);
      leavePage();
      expect(page.textContent).not.toContain(code);
      yield* passTime(0);
      expect(clipboard.text()).toBe(left);
      expect(page.textContent).not.toContain("Copiado");
    })
  )
);

it("leaving the page undoes a BackupRecoveryCode copy that finishes later", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const clipboard = installClipboard();
      const page = yield* discloseCode;
      clipboard.hold();
      press("Copiar código");
      yield* shown(() => expect(clipboard.writes).toEqual([code]));

      leavePage();
      yield* clipboard.land(Option.none());
      expect(clipboard.writes).toEqual([code, ""]);
      expect(clipboard.text()).toBe("");
      expect(page.textContent).not.toContain(code);
      expect(page.textContent).not.toContain("Copiado");
    })
  ));
