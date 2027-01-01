import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { Option, Redacted } from "effect";
import { type JSX, type ReactNode, useState } from "react";
import {
  ProviderFeedback,
  ProviderGate,
  ProviderPurpose,
  ProviderRecoveryCode,
  ProviderResult,
  type ProviderSignIn,
  ProviderSignInState,
  useProviderSignIn,
} from "@/features/provider-sign-in/code";
import type { BackupRecoveryCode } from "@/transport/client";
import { ApplicationNotice } from "@/ui/components/application";
import { focusWorkspaceHeading } from "@/ui/components/workspace-focus";
import { useDesktopViewport } from "@/browser/desktop-viewport";
import { readLinkOfferDismissed, rememberLinkOfferDismissed } from "@/browser/link-offer-dismissal";
import { providerCredentialStanding } from "./state";
import { AlreadyLinked, LinkOffer, LinkOfferControl, LinkWaitingFeedback } from "./view";

const linkFeedback = (signIn: ProviderSignIn): ReactNode => {
  if (ProviderSignInState.$is("Pending")(signIn.state)) {
    return <LinkWaitingFeedback key="waiting" />;
  }

  if (ProviderSignInState.$is("Ready")(signIn.state) && Option.isSome(signIn.state.issue)) {
    return <ProviderFeedback key={signIn.state.issue.value} signIn={signIn} purpose="Link" />;
  }

  return null;
};

const disclosureContent = (
  signIn: ProviderSignIn,
  code: Redacted.Redacted<BackupRecoveryCode>,
  established: () => void
): ReactNode => {
  const saved = (origin: Element): void => {
    focusWorkspaceHeading(origin);
    Redacted.wipeUnsafe(code);
    established();
  };

  return (
    <ApplicationNotice>
      <ProviderRecoveryCode signIn={signIn} onSaved={saved} />
    </ApplicationNotice>
  );
};

const alreadyLinkedContent = (signIn: ProviderSignIn): ReactNode => {
  const acknowledged = (origin: Element): void => {
    focusWorkspaceHeading(origin);
    signIn.reset();
  };

  return (
    <ApplicationNotice>
      <AlreadyLinked onAcknowledged={acknowledged} />
    </ApplicationNotice>
  );
};

const offerContent = (
  signIn: ProviderSignIn,
  desktop: boolean,
  dismiss: (origin: Element) => void
): ReactNode => {
  const offer = {
    waiting: ProviderSignInState.$is("Pending")(signIn.state),
    feedback: linkFeedback(signIn),
    onStart: signIn.choose,
    onCancel: signIn.cancel,
    onDismiss: dismiss,
  };

  return desktop ? (
    <LinkOfferControl {...offer} />
  ) : (
    <ApplicationNotice>
      <LinkOffer {...offer} />
    </ApplicationNotice>
  );
};

const linkContent = ({
  signIn,
  offered,
  desktop,
  dismiss,
  established,
}: Readonly<{
  signIn: ProviderSignIn;
  offered: boolean;
  desktop: boolean;
  dismiss: (origin: Element) => void;
  established: () => void;
}>): ReactNode => {
  const state = signIn.state;

  if (ProviderSignInState.$is("Disclosed")(state)) {
    return disclosureContent(signIn, state.code, established);
  }

  if (
    ProviderSignInState.$is("Settled")(state) &&
    ProviderResult.$is("AlreadyLinked")(state.result)
  ) {
    return alreadyLinkedContent(signIn);
  }

  return offered ? offerContent(signIn, desktop, dismiss) : null;
};

export const ProviderLinkPrompt = (): JSX.Element => {
  const standing = useAtomValue(providerCredentialStanding);
  const setStanding = useAtomSet(providerCredentialStanding);
  const [dismissed, setDismissed] = useState(readLinkOfferDismissed);
  const desktop = useDesktopViewport();
  const established = (): void => setStanding("established");

  const { mounted, ...signIn } = useProviderSignIn({
    purpose: Option.some(ProviderPurpose.Link()),
    gate: ProviderGate.Open(),
    onSettled: established,
  });

  const dismiss = (origin: Element): void => {
    focusWorkspaceHeading(origin);
    rememberLinkOfferDismissed();
    setDismissed(true);
  };

  const offered = standing === "missing" && !dismissed;
  const content = linkContent({ signIn, offered, desktop, dismiss, established });

  if (content === null) return <></>;

  return (
    <div className="contents" ref={mounted}>
      {content}
    </div>
  );
};
