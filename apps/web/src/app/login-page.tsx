import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { useRouter } from "@tanstack/react-router";
import { Option } from "effect";
import { AsyncResult } from "effect/reactivity";
import { type JSX, type ReactNode, type RefCallback, useCallback, useState } from "react";
import {
  BrowserLoginPairingFeature,
  type BrowserLoginPresentation,
} from "@/features/browser-login/feature";
import {
  ProviderChoices,
  ProviderConsentCheck,
  ProviderFeedback,
  ProviderGate,
  ProviderPurpose,
  ProviderRecoveryCode,
  type ProviderSignIn,
  ProviderSignInState,
  useProviderSignIn,
} from "@/features/provider-sign-in/code";
import { destinationAfterLogin } from "@/session/login-destination";
import { useSession } from "@/session/session-context";
import {
  AccessAction,
  AccessHeading,
  AccessLayout,
  type AccessMethod,
  AccessMethodIcon,
} from "@/ui/components/access";
import { PendingRead } from "@/ui/components/pending-read";
import { Button } from "@/ui/components/button";

const LoginMethods = ({
  choose,
}: Readonly<{ choose: (method: AccessMethod) => void }>): JSX.Element => (
  <>
    <div data-access-divider="" aria-hidden="true" />
    <div data-access-methods="">
      <AccessAction kind="alternative" onClick={() => choose("email")}>
        <AccessMethodIcon method="email" />
        Correo verificado
      </AccessAction>
      <AccessAction kind="alternative" onClick={() => choose("whatsapp")}>
        <AccessMethodIcon method="whatsapp" />
        WhatsApp
      </AccessAction>
    </div>
  </>
);

type Intent = "signup" | "login";

type SignupDisclosure = Readonly<{
  revision: string;
  policyUrl: string;
}>;

type SignupDisclosureRead = Readonly<{
  disclosure: AsyncResult.AsyncResult<SignupDisclosure, unknown>;
  refresh: () => void;
}>;

const useSignupDisclosure = (): SignupDisclosureRead => {
  const router = useRouter();

  const query = router.options.context.webAuthClient.query(
    "providerAuthentication",
    "disclosure",
    {}
  );

  const result = useAtomValue(query);
  const refresh = useAtomRefresh(query);

  return {
    disclosure: AsyncResult.map(result, (value) => ({
      revision: value.revision,
      policyUrl: value.policy.publicUrl,
    })),
    refresh,
  };
};

const SignupConsent = ({
  signIn,
  disclosure,
  refresh,
}: Readonly<{
  signIn: ProviderSignIn;
  disclosure: AsyncResult.AsyncResult<SignupDisclosure, unknown>;
  refresh: () => void;
}>): JSX.Element => (
  <>
    {AsyncResult.match(disclosure, {
      onInitial: () => <PendingRead label="Cargando información de Consentimiento" />,
      onFailure: () => (
        <>
          <p role="alert">No pudimos cargar el Consentimiento.</p>
          <Button variant="outline" disabled={disclosure.waiting} onClick={refresh}>
            Volver a intentar
          </Button>
        </>
      ),
      onSuccess: ({ waiting }) =>
        waiting ? (
          <PendingRead label="Cargando información de Consentimiento" />
        ) : (
          <ProviderConsentCheck signIn={signIn} />
        ),
    })}
  </>
);

const TokenConfirmation = (): JSX.Element => (
  <>
    <p>Usa la misma cuenta con la que creabas el token.</p>
    <a href="/settings/access?resume=pat" className="underline">
      Volver al token
    </a>
  </>
);

const JoinToggle = ({
  intent,
  switchIntent,
}: Readonly<{
  intent: Intent;
  switchIntent: () => void;
}>): JSX.Element => (
  <p data-access-join="">
    <AccessAction kind="link" onClick={switchIntent}>
      {intent === "signup" ? "Iniciar sesión" : "Crea tu cuenta"}
    </AccessAction>
  </p>
);

const headingForIntent = (intent: Intent): string =>
  intent === "signup" ? "Crea tu cuenta" : "Entra a tu Fidy";

const gateFor = (
  intent: Intent,
  disclosure: AsyncResult.AsyncResult<SignupDisclosure, unknown>
): ProviderGate =>
  intent === "signup"
    ? ProviderGate.Consent({
        disclosure:
          AsyncResult.isSuccess(disclosure) && !disclosure.waiting
            ? Option.some(disclosure.value)
            : Option.none(),
      })
    : ProviderGate.Open();

const signupRefused = (intent: Intent, { state }: ProviderSignIn): boolean =>
  intent === "signup" &&
  ProviderSignInState.$is("Ready")(state) &&
  Option.contains(state.issue, "refused");

const AccountFeedback = ({
  intent,
  signIn,
  refresh,
}: Readonly<{ intent: Intent; signIn: ProviderSignIn; refresh: () => void }>): JSX.Element => {
  const rereadDisclosure = useCallback<RefCallback<HTMLElement>>(
    (node) => {
      if (node !== null) refresh();
    },
    [refresh]
  );

  return (
    <div className="contents" ref={signupRefused(intent, signIn) ? rereadDisclosure : undefined}>
      <ProviderFeedback signIn={signIn} purpose="Account" />
      {ProviderSignInState.$is("Pending")(signIn.state) && (
        <>
          <output data-provider-feedback="">Esperando confirmación…</output>
          <Button variant="outline" onClick={signIn.cancel}>
            Cancelar
          </Button>
        </>
      )}
    </div>
  );
};

const PrincipalAccess = ({
  intent,
  switchIntent,
  signIn,
  disclosure,
  refresh,
  children,
}: SignupDisclosureRead &
  Readonly<{
    intent: Intent;
    switchIntent: () => void;
    signIn: ProviderSignIn;
    children: ReactNode;
  }>): JSX.Element => {
  const router = useRouter();
  const confirmingIdentity = router.state.location.search.resume !== undefined;
  const confirmingToken = router.state.location.search.resume === "pat";

  return (
    <div data-access-principal="" data-access-signup={intent === "signup" ? "" : undefined}>
      <AccessHeading>
        {confirmingIdentity ? "Confirma tu identidad" : headingForIntent(intent)}
      </AccessHeading>
      {confirmingToken && <TokenConfirmation />}
      {intent === "signup" && (
        <SignupConsent signIn={signIn} disclosure={disclosure} refresh={refresh} />
      )}
      <AccountFeedback intent={intent} signIn={signIn} refresh={refresh} />
      <ProviderChoices signIn={signIn} presentation="compact" />
      {intent === "login" ? children : null}
      {router.state.location.search.resume === undefined && (
        <JoinToggle intent={intent} switchIntent={switchIntent} />
      )}
      <ProviderRecoveryCode signIn={signIn} onSaved={() => undefined} />
    </div>
  );
};

const AccessMethods = ({
  pairing,
}: Readonly<{
  pairing: BrowserLoginPresentation;
}>): JSX.Element => {
  const [method, setMethod] = useState<"principal" | "email" | "whatsapp">("principal");
  const [intent, setIntent] = useState<Intent>("login");
  const router = useRouter();
  const session = useSession();
  const { disclosure, refresh } = useSignupDisclosure();

  const { mounted, ...signIn } = useProviderSignIn({
    purpose: Option.some(ProviderPurpose.Account({ intent })),
    gate: gateFor(intent, disclosure),
    onSettled: () => {
      session.completeLogin();
      window.location.assign(destinationAfterLogin(router.state.location.search));
    },
  });

  const switchIntent = (): void => {
    signIn.reset();
    setIntent(intent === "signup" ? "login" : "signup");
  };

  const choose = (next: AccessMethod | "principal"): void => {
    pairing.cancel();

    if (next === "email" || next === "whatsapp") {
      signIn.reset();
      setMethod(next);

      if (next === "whatsapp") pairing.start();

      return;
    }

    refresh();
    setMethod("principal");

    if (next !== "principal") signIn.choose(next);
  };

  return (
    <div ref={mounted}>
      {method === "principal" ? (
        <PrincipalAccess {...{ intent, switchIntent, signIn, disclosure, refresh }}>
          <LoginMethods choose={choose} />
        </PrincipalAccess>
      ) : (
        pairing.render(method, choose)
      )}
    </div>
  );
};

export const LoginPage = (): JSX.Element => (
  <AccessLayout>
    <BrowserLoginPairingFeature>
      {(pairing) => <AccessMethods pairing={pairing} />}
    </BrowserLoginPairingFeature>
  </AccessLayout>
);
