import { RegistryContext } from "@effect/atom-react";
import { it } from "@effect/vitest";
import { type Cause, Data, DateTime, Effect, Option, type Schema } from "effect";
import { AtomRegistry } from "effect/reactivity";
import { type ReactElement, StrictMode, act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, onTestFinished, vi } from "vitest";
import { SubscriptionCancellationManagement } from "@/features/subscription/cancellation";
import {
  type CancellationManagement,
  cancellationManagementAtom,
  subscriptionStatusQuery,
} from "@/features/subscription/cancellation-command";
import { SubscriptionOffersFeature, SubscriptionOffersView } from "@/features/subscription/feature";
import { PaymentFlowView } from "@/features/subscription/interaction";
import { PaymentDetails } from "@/features/subscription/payment-details";
import { presentSubscriptionOffer } from "@/features/subscription/presentation";
import { StandingViewState } from "@/features/subscription/view-state";
import { authenticationEndedEvent } from "@/session/authentication-channel";
import { makeFidyClient } from "@/transport/client";
import {
  type Endpoint,
  apiOrigin,
  cardFields,
  controlTime,
  endpoint,
  enrollmentId,
  hold,
  httpLayer,
  lost,
  now,
  offers,
  openWorld,
  payer,
  prepared,
  reply,
  settle,
  submission,
  unavailable,
  wait,
  weekly,
} from "./checkout-world";

beforeEach(controlTime);

type Source = "detached" | "voided";

const cancellationWire = (sourceCancellation: Source): Schema.Json => ({
  cancelledAt: "2026-11-12T15:00:00.000Z",
  paidThrough: "2026-11-26T03:00:00.000Z",
  sourceCancellation,
});

const cancelled = (source: Source): Schema.Json => ({ data: cancellationWire(source), next: [] });

const status = (cancellation: Schema.Json = null): Schema.Json => ({
  data: {
    accessTier: "pro",
    hasProGrant: false,
    trialPeriod: { startedAt: "2026-01-01T00:00:00.000Z", endsAt: "2026-01-08T00:00:00.000Z" },
    paidSubscription: {
      priceId: weekly.id,
      money: { amount: "9900", currency: "COP" },
      billingPeriod: "weekly",
      serviceMarket: "CO",
      taxTreatment: "not-taxable",
      startsAt: "2026-11-19T03:00:00.000Z",
      endsAt: "2026-11-26T03:00:00.000Z",
      renewalAnchor: "2026-11-19T03:00:00.000Z",
    },
    cancellation,
    recentAttempts: [],
  },
  next: [],
});

type Management = Readonly<{
  registry: AtomRegistry.AtomRegistry;
  command: ReturnType<typeof cancellationManagementAtom>;
  refreshStatus: () => void;
  statusReads: Endpoint;
  cancellations: Endpoint;
}>;

const openManagement = (): Management => {
  const statusReads = endpoint().mockImplementation(() => reply(status()));
  const cancellations = endpoint();

  const client = makeFidyClient({
    apiOrigin,
    httpClient: httpLayer((path) =>
      path === "/subscription/cancellation" ? cancellations : statusReads
    ),
  });

  const registry = AtomRegistry.make();
  onTestFinished(() => registry.dispose());

  return {
    registry,
    command: cancellationManagementAtom(client),
    refreshStatus: () => registry.refresh(subscriptionStatusQuery(client)),
    statusReads,
    cancellations,
  };
};

const showCancellation = Effect.fnUntraced(function* (management: Management) {
  const { registry, command } = management;
  registry.mount(command);
  const view = (): CancellationManagement => registry.get(command);

  const mount = (): (() => void) => {
    const unmount = view().mount();
    onTestFinished(unmount);

    return unmount;
  };

  const unmount = mount();
  yield* settle;

  return { ...management, view, mount, unmount };
});

const openCancellation = Effect.suspend(() => showCancellation(openManagement()));

type OpenCancellation = Effect.Success<typeof openCancellation>;

const evidence = ({ view }: OpenCancellation): Option.Option<string> =>
  view().cancellation.pipe(Option.map((value) => value.sourceCancellation));

const check = Effect.fnUntraced(function* ({ view }: OpenCancellation) {
  view().refresh();
  yield* settle;
});

const requestCancellation = Effect.fnUntraced(function* ({ view }: OpenCancellation) {
  view().review();
  view().confirm();
  yield* settle;
});

describe("cancelling renewals", () => {
  it.effect(
    "sends one cancellation for a current review and rereads the status once",
    Effect.fnUntraced(function* () {
      const open = yield* openCancellation;
      const { view, cancellations, statusReads } = open;
      cancellations.mockImplementation(() => reply(cancelled("detached")));
      view().review();
      expect(view().reviewing).toBe(true);
      const abandoned = view().confirm;
      view().back();
      abandoned();
      view().review();
      abandoned();
      yield* settle;
      expect(cancellations).not.toHaveBeenCalled();
      const { confirm } = view();
      confirm();
      confirm();
      view().confirm();
      yield* settle;
      expect(cancellations).toHaveBeenCalledTimes(1);
      expect(evidence(open)).toEqual(Option.some("detached"));
      expect(view()).toMatchObject({ uncertain: false, busy: false, reviewing: false });
      expect(statusReads).toHaveBeenCalledTimes(2);
    })
  );

  it.effect(
    "keeps a failed cancellation uncertain until an explicit check succeeds",
    Effect.fnUntraced(function* () {
      const open = yield* openCancellation;
      const { view, cancellations, statusReads, refreshStatus } = open;
      cancellations.mockImplementationOnce(unavailable);
      yield* requestCancellation(open);
      expect(view()).toMatchObject({ uncertain: true, cancelling: false });
      refreshStatus();
      yield* settle;
      expect(statusReads).toHaveBeenCalledTimes(2);
      expect(view().uncertain).toBe(true);
      statusReads.mockImplementationOnce(unavailable);
      yield* check(open);
      expect(view().uncertain).toBe(true);
      yield* requestCancellation(open);
      expect(view()).toMatchObject({ uncertain: true, reviewing: false });
      expect(cancellations).toHaveBeenCalledTimes(1);
      yield* check(open);
      expect(view().uncertain).toBe(false);
      cancellations.mockImplementationOnce(() => reply(cancelled("detached")));
      yield* requestCancellation(open);
      expect(cancellations).toHaveBeenCalledTimes(2);
      expect(evidence(open)).toEqual(Option.some("detached"));
    })
  );

  it.effect(
    "keeps acknowledged evidence over an older status and shows newer evidence later",
    Effect.fnUntraced(function* () {
      const open = yield* openCancellation;
      const { view, cancellations, statusReads } = open;
      cancellations.mockImplementation(() => reply(cancelled("detached")));
      const older = hold(statusReads);
      yield* requestCancellation(open);
      older(status());
      yield* settle;
      expect(evidence(open)).toEqual(Option.some("detached"));
      yield* check(open);
      expect(evidence(open)).toEqual(Option.some("detached"));
      statusReads.mockImplementation(() => reply(status(cancellationWire("voided"))));
      yield* check(open);
      expect(evidence(open)).toEqual(Option.some("voided"));
      yield* requestCancellation(open);
      expect(view().reviewing).toBe(false);
      expect(cancellations).toHaveBeenCalledTimes(1);
    })
  );

  it.effect(
    "does not show a late result after the view was replaced while cancelling",
    Effect.fnUntraced(function* () {
      const open = yield* openCancellation;
      const { view, mount, unmount, cancellations, statusReads } = open;
      const late = hold(cancellations);
      yield* requestCancellation(open);
      const old = view();
      expect(old.cancelling).toBe(true);
      unmount();
      mount();
      late(cancelled("detached"));
      old.back();
      old.confirm();
      old.refresh();
      yield* settle;
      expect(view()).toMatchObject({ uncertain: true, cancelling: false, busy: false });
      expect(evidence(open)).toEqual(Option.none());
      expect(cancellations).toHaveBeenCalledTimes(1);
      expect(statusReads).toHaveBeenCalledTimes(1);
    })
  );

  it.effect(
    "shows the retained cancellation on a fresh load after a lost answer",
    Effect.fnUntraced(function* () {
      const earlier = yield* openCancellation;
      earlier.cancellations.mockImplementationOnce(lost);
      yield* requestCancellation(earlier);
      expect(earlier.view().uncertain).toBe(true);
      expect(earlier.cancellations).toHaveBeenCalledTimes(1);
      const fresh = openManagement();
      fresh.statusReads.mockImplementation(() => reply(status(cancellationWire("detached"))));
      const loaded = yield* showCancellation(fresh);
      expect(evidence(loaded)).toEqual(Option.some("detached"));
      yield* requestCancellation(loaded);
      expect(fresh.cancellations).not.toHaveBeenCalled();
    })
  );

  it.effect(
    "publishes a pending cancellation in no session once the authentication ended",
    Effect.fnUntraced(function* () {
      const old = yield* openCancellation;
      const late = hold(old.cancellations);
      yield* requestCancellation(old);
      const { confirm, refresh } = old.view();
      window.dispatchEvent(new Event(authenticationEndedEvent));
      const next = yield* openCancellation;
      late(cancelled("detached"));
      confirm();
      refresh();
      yield* requestCancellation(old);
      yield* check(old);
      expect([evidence(old), evidence(next)]).toEqual([Option.none(), Option.none()]);
      expect(next.view()).toMatchObject({ uncertain: false, cancelling: false });
      expect(old.cancellations).toHaveBeenCalledTimes(1);
      expect(old.statusReads).toHaveBeenCalledTimes(1);
      expect(next.cancellations).not.toHaveBeenCalled();
    })
  );
});

const perform = (work: () => void): Effect.Effect<void, Cause.UnknownError> =>
  Effect.tryPromise(() =>
    Promise.resolve(
      act(() => {
        work();

        return Effect.runPromise(settle);
      })
    )
  );

type Rendering = Readonly<{ element: ReactElement; registry: AtomRegistry.AtomRegistry }>;

const render = Effect.fnUntraced(function* ({ element, registry }: Rendering) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const unmount = perform(() => root.unmount());

  const close = Effect.andThen(
    unmount,
    Effect.sync(() => {
      registry.dispose();
      container.remove();
    })
  );

  const context = yield* Effect.context<never>();
  onTestFinished(() => Effect.runPromiseWith(context)(close));
  yield* perform(() =>
    root.render(createElement(RegistryContext.Provider, { value: registry }, element))
  );

  return { unmount };
});

const buttons = (label: string): ReadonlyArray<HTMLButtonElement> =>
  Array.from(document.querySelectorAll("button")).filter(
    (candidate) => candidate.textContent.trim() === label
  );

const button = (label: string): HTMLButtonElement => {
  const [found] = buttons(label);

  if (found === undefined) throw new Error(`Missing button ${label}`);

  return found;
};

const click = (label: string): Effect.Effect<void, Cause.UnknownError> =>
  perform(() => button(label).click());

const field = (label: string): HTMLInputElement => {
  const id = Array.from(document.querySelectorAll("label")).find((candidate) =>
    candidate.textContent.startsWith(label)
  )?.htmlFor;

  const found = document.querySelector<HTMLInputElement>(`input[id="${id}"]`);

  if (found === null) throw new Error(`Missing field ${label}`);

  return found;
};

const fill = (label: string, value: string): Effect.Effect<void, Cause.UnknownError> =>
  perform(() => {
    const input = field(label);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });

const focused = (): string => document.activeElement?.textContent ?? "";

const pageText = (): string => document.body.textContent;

describe("cancellation view", () => {
  const cancel = "Cancelar renovaciones futuras";

  const openView = Effect.fnUntraced(function* () {
    const management = openManagement();

    yield* render({
      registry: management.registry,
      element: createElement(
        StrictMode,
        null,
        createElement(SubscriptionCancellationManagement, { command: management.command })
      ),
    });

    return management;
  });

  it.effect(
    "closes a review and its confirmation while the status is refreshed",
    Effect.fnUntraced(function* () {
      const { registry, command, refreshStatus, statusReads, cancellations } = yield* openView();
      yield* click(cancel);
      const { confirm } = registry.get(command);
      const refreshed = hold(statusReads);
      yield* perform(refreshStatus);
      expect(buttons("Confirmar cancelación")).toEqual([]);
      expect(button(cancel).disabled).toBe(true);
      expect(document.querySelector("output[aria-live]")?.textContent).toBe("Actualizando estado…");
      yield* perform(() => {
        confirm();
        refreshed(status());
      });
      yield* perform(confirm);
      expect(button(cancel).disabled).toBe(false);
      expect(document.activeElement).toBe(button(cancel));
      expect(pageText()).not.toContain("Actualizando estado…");
      expect(cancellations).not.toHaveBeenCalled();
    })
  );

  it.effect(
    "moves the focus through the review, the cancellation and its result",
    Effect.fnUntraced(function* () {
      const { cancellations } = yield* openView();
      const answer = hold(cancellations);
      expect(document.activeElement).toBe(document.body);
      yield* click(cancel);
      expect(focused()).toBe("¿Cancelar renovaciones futuras?");
      yield* click("Conservar renovaciones");
      expect(document.activeElement).toBe(button(cancel));
      yield* click(cancel);
      yield* click("Confirmar cancelación");
      expect(focused()).toBe("Cancelando renovaciones…");
      expect(pageText()).toContain("25 de noviembre de 2026");
      expect(button("Conservar renovaciones").disabled).toBe(true);
      expect(button("Confirmar cancelación").disabled).toBe(true);
      yield* perform(() => answer(cancelled("detached")));
      expect(pageText()).toContain("Renovaciones canceladas");
      expect(pageText()).toContain("25 de noviembre de 2026");
      expect(cancellations).toHaveBeenCalledTimes(1);
    })
  );
});

describe("payment details", () => {
  const openDetails = Effect.fnUntraced(function* (
    overrides: Partial<Parameters<typeof PaymentDetails>[0]> = {}
  ) {
    const authorizations: Array<AbortSignal> = [];

    const submit = vi.fn<Parameters<typeof PaymentDetails>[0]["submit"]>((_email, fields) => {
      if (fields === undefined || "method" in fields) return;
      authorizations.push(...Option.toArray(fields.signal));
    });

    const refresh = vi.fn();

    const { unmount } = yield* render({
      registry: AtomRegistry.make(),
      element: createElement(PaymentDetails, {
        enrollment: Option.some(PaymentFlowView.Enrollment({ value: prepared() })),
        offer: presentSubscriptionOffer(offers[0]),
        gateway: Option.none(),
        method: "card",
        busy: false,
        failed: false,
        needsRecovery: false,
        awaitingObservation: false,
        prepare: vi.fn(),
        submit,
        refresh,
        onDaviplataSubmitted: vi.fn(),
        onDaviplataUncertain: vi.fn(),
        ...overrides,
      }),
    });

    return { submit, refresh, unmount, authorizations };
  });

  const alerts = (): ReadonlyArray<string> =>
    Array.from(document.querySelectorAll('[role="alert"]'), (alert) => alert.textContent);

  it.effect(
    "submits the card once after the billing email is corrected",
    Effect.fnUntraced(function* () {
      const { submit, unmount, authorizations } = yield* openDetails();
      const email = "Correo de facturación";
      yield* fill("Número de tarjeta", "4242424242424242");
      yield* fill("Vencimiento", "12/2030");
      yield* fill("CVC", "123");
      yield* fill("Nombre en la tarjeta", "Ana Prueba");
      yield* perform(() =>
        document
          .querySelectorAll<HTMLElement>('[role="checkbox"]')
          .forEach((checkbox) => checkbox.click())
      );
      yield* fill(email, "payer@localhost");
      yield* click("Activar Pro");
      expect(submit).not.toHaveBeenCalled();
      expect(field(email).getAttribute("aria-invalid")).toBe("true");
      const description = field(email).getAttribute("aria-describedby") ?? "";
      expect(document.getElementById(description)?.textContent).toContain("nombre@dominio.com");
      expect([field("Número de tarjeta").value, field("CVC").value]).toEqual([
        "4242424242424242",
        "123",
      ]);
      yield* fill(email, payer);
      expect(field(email).getAttribute("aria-invalid")).toBe("false");
      expect(field(email).hasAttribute("aria-describedby")).toBe(false);
      yield* perform(() => {
        button("Activar Pro").click();
        button("Activar Pro").click();
      });
      expect([field("Número de tarjeta").value, field("CVC").value]).toEqual(["", ""]);
      expect(submit.mock.calls).toEqual([
        [payer, { ...cardFields, signal: Option.fromUndefinedOr(authorizations[0]) }],
      ]);
      expect(authorizations.map((signal) => signal.aborted)).toEqual([false]);
      yield* unmount;
      expect(authorizations.map((signal) => signal.aborted)).toEqual([true]);
    })
  );

  it.effect(
    "offers a status check only when the result is uncertain",
    Effect.fnUntraced(function* () {
      const preparing = yield* openDetails({ enrollment: Option.none(), failed: true });
      expect(alerts()).toEqual(["No pudimos preparar el formulario. Intenta de nuevo."]);
      expect(buttons("Consultar estado")).toEqual([]);
      yield* preparing.unmount;
      const uncertain = yield* openDetails({ failed: true, needsRecovery: true });
      expect(alerts()).toEqual([
        expect.stringMatching(/^No pudimos confirmar el resultado\. Consulta el estado/u),
      ]);
      yield* click("Consultar estado");
      expect(uncertain.refresh).toHaveBeenCalledTimes(1);
    })
  );

  it.effect(
    "links to the current conditions when the conditions of the Price changed",
    Effect.fnUntraced(function* () {
      yield* openDetails({
        enrollment: Option.some(
          PaymentFlowView.PaymentSubmission({
            value: submission({ status: "refused", enrollmentId, reason: "terms-changed" }),
            canReplaceCard: true,
          })
        ),
      });
      const link = document.querySelector('a[href="/upgrade"]');
      expect(link?.getAttribute("aria-label")).toBe("Revisar las condiciones actuales");
      expect(link?.textContent).toBe("Revisar las condiciones actuales");
    })
  );
});

it.effect(
  "moves the focus to the billing period only when the User changes the selection",
  Effect.fnUntraced(function* () {
    const { gateway } = yield* openWorld;
    yield* wait(SubscriptionOffersFeature.preloadInteractions());

    type State = Parameters<typeof SubscriptionOffersView>[0]["state"];

    yield* render({
      registry: AtomRegistry.make(),
      element: createElement(SubscriptionOffersView, {
        gateway: Option.some(gateway),
        state: Data.taggedEnum<State>().Ready({ offers }),
        standing: {
          state: StandingViewState.Ready({
            standing: {
              accessTier: "free",
              hasProGrant: false,
              trialPeriod: {
                startedAt: DateTime.makeUnsafe(now),
                endsAt: DateTime.makeUnsafe(now),
              },
              paidSubscription: Option.none(),
              cancellation: Option.none(),
              recentAttempts: [],
            },
          }),
          refresh: vi.fn(),
          management: createElement("div"),
        },
      }),
    });
    const title = "subscription-period-title";
    expect(document.getElementById(title)?.textContent).toBe("Elige tu período");
    expect(document.activeElement).toBe(document.body);
    yield* perform(() =>
      document.querySelector<HTMLElement>('[aria-label="Ofertas de suscripción"] button')?.click()
    );
    yield* click("Continuar con tarjeta");
    expect(document.getElementById(title)).toBeNull();
    yield* click("Cambiar selección");
    expect(document.activeElement).toBe(document.getElementById(title));
  })
);
