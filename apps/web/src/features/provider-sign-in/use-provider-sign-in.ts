import { useAtomSet } from "@effect/atom-react";
import { useRouter } from "@tanstack/react-router";
import { Option } from "effect";
import { Atom } from "effect/reactivity";
import { type RefCallback, useCallback, useState, useSyncExternalStore } from "react";
import { openProviderPopup } from "./popup";
import { useSessionIssuance } from "@/session/current-binding";
import type { AuthenticationProvider } from "@/transport/client";
import {
  ProviderGate,
  type ProviderPurpose,
  type ProviderResult,
  type ProviderSignInCommand,
  type ProviderSignInOwner,
  ProviderSignInState,
  openProviderSignIn,
} from "./sign-in";

type ProviderSignInConsent = Readonly<{
  accepted: boolean;
  accept: (accepted: boolean) => void;
  policyUrl: string;
  disabled: boolean;
}>;

export type ProviderSignIn = Readonly<{
  state: ProviderSignInState;
  available: boolean;
  consent: Option.Option<ProviderSignInConsent>;
  choose: (provider: AuthenticationProvider) => void;
  cancel: () => void;
  acknowledge: () => void;
  reset: () => void;
}>;

type MountedProviderSignIn = ProviderSignIn & Readonly<{ mounted: RefCallback<HTMLElement> }>;

type SignInDispatch = (command: ProviderSignInCommand | Atom.Reset | Atom.Interrupt) => void;

const gateRevision = (gate: ProviderGate): Option.Option<string> => {
  if (!ProviderGate.$is("Consent")(gate)) return Option.none();

  return Option.map(gate.disclosure, (shown) => shown.revision);
};

const gateOpen = (gate: ProviderGate, accepted: Option.Option<string>): boolean => {
  if (ProviderGate.$is("Open")(gate)) return true;

  return Option.exists(gate.disclosure, ({ revision }) => Option.contains(accepted, revision));
};

const consentFor = (
  input: Readonly<{
    gate: ProviderGate;
    accepted: Option.Option<string>;
    accept: (accepted: Option.Option<string>) => void;
    disabled: boolean;
  }>
): Option.Option<ProviderSignInConsent> => {
  if (!ProviderGate.$is("Consent")(input.gate) || Option.isNone(input.gate.disclosure)) {
    return Option.none();
  }

  const { revision, policyUrl } = input.gate.disclosure.value;

  return Option.some({
    accepted: gateOpen(input.gate, input.accepted),
    accept: (accepted) => input.accept(accepted ? Option.some(revision) : Option.none()),
    policyUrl,
    disabled: input.disabled,
  });
};

const chooseProvider = (
  input: Readonly<{
    owner: ProviderSignInOwner;
    purpose: Option.Option<ProviderPurpose>;
    gate: ProviderGate;
    consentAccepted: Option.Option<string>;
    dispatch: SignInDispatch;
    provider: AuthenticationProvider;
  }>
): void => {
  if (Option.isNone(input.purpose)) return;

  if (!ProviderSignInState.$is("Ready")(input.owner.state())) return;

  if (!gateOpen(input.gate, input.consentAccepted)) return;

  const popup = openProviderPopup();

  if (Option.isNone(popup)) {
    input.owner.popupBlocked();

    return;
  }

  const command = input.owner.begin({
    provider: input.provider,
    purpose: input.purpose.value,
    revision: gateRevision(input.gate),
    popup: popup.value,
  });

  if (Option.isSome(command)) input.dispatch(command.value);
};

type OwnerLifetime = Readonly<{ attached: boolean; mounted: RefCallback<HTMLElement> }>;

const useOwnerLifetime = (owner: ProviderSignInOwner, dispatch: SignInDispatch): OwnerLifetime => {
  const [attached, setAttached] = useState(false);

  const mounted = useCallback<RefCallback<HTMLElement>>(
    (node) => {
      if (node === null) return;

      const unmount = owner.mount(() => dispatch(Atom.Interrupt));
      setAttached(true);

      return (): void => {
        unmount();
        setAttached(false);
      };
    },
    [dispatch, owner]
  );

  return { attached, mounted };
};

export const useProviderSignIn = ({
  purpose,
  gate,
  onSettled,
}: Readonly<{
  purpose: Option.Option<ProviderPurpose>;
  gate: ProviderGate;
  onSettled: (result: ProviderResult) => void;
}>): MountedProviderSignIn => {
  const client = useRouter().options.context.webAuthClient;
  const { sessionIssued } = useSessionIssuance();
  const [owner] = useState(() => openProviderSignIn({ client, onSettled, sessionIssued }));
  const dispatch = useAtomSet(owner.atom);
  const { attached, mounted } = useOwnerLifetime(owner, dispatch);
  const state = useSyncExternalStore(owner.subscribe, owner.state);
  const [consentAccepted, setConsentAccepted] = useState(() => Option.none<string>());
  const ready = ProviderSignInState.$is("Ready")(state);

  return {
    state,
    available:
      attached &&
      owner.active() &&
      ready &&
      Option.isSome(purpose) &&
      gateOpen(gate, consentAccepted),
    mounted,
    consent: consentFor({
      gate,
      accepted: consentAccepted,
      accept: setConsentAccepted,
      disabled: !ready,
    }),
    choose: (provider): void =>
      chooseProvider({ owner, purpose, gate, consentAccepted, dispatch, provider }),
    cancel: (): void => {
      if (owner.cancel()) dispatch(Atom.Interrupt);
    },
    acknowledge: (): void => {
      const command = owner.acknowledge();

      if (Option.isSome(command)) dispatch(command.value);
    },
    reset: (): void => {
      if (owner.reset()) dispatch(Atom.Interrupt);
      setConsentAccepted(Option.none());
    },
  };
};
