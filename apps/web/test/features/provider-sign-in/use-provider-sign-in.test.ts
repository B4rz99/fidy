import { Option } from "effect";
import { type JSX, StrictMode, createElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { ProviderGate, ProviderPurpose, useProviderSignIn } from "@/features/provider-sign-in/code";
import {
  closePages,
  find,
  makeServer,
  openPage,
  press,
} from "../provider-link/mounted-feature.fixture";

afterEach(closePages);

const SignInProbe = (): JSX.Element => {
  const { mounted, available, choose, state } = useProviderSignIn({
    purpose: Option.some(ProviderPurpose.Account({ intent: "login" })),
    gate: ProviderGate.Open(),
    onSettled: () => undefined,
  });

  return createElement(
    "div",
    { ref: mounted },
    createElement(
      "button",
      { type: "button", disabled: !available, onClick: () => choose("google") },
      "Continuar con Google"
    ),
    createElement("output", null, state._tag)
  );
};

it("starts a sign-in under StrictMode and closes its popup when the owner unmounts", () => {
  const close = vi.fn<() => void>();

  const popup = new Proxy(window, {
    get: (_target, property): boolean | (() => void) => property !== "closed" && close,
  });

  vi.spyOn(window, "open").mockReturnValue(popup);
  openPage({
    feature: createElement(StrictMode, null, createElement(SignInProbe)),
    server: makeServer(),
    values: [],
    content: "",
  });
  press("Continuar con Google");

  expect(find("output").textContent).toBe("Pending");
  expect(close).not.toHaveBeenCalled();
  closePages();
  expect(close).toHaveBeenCalled();
});
