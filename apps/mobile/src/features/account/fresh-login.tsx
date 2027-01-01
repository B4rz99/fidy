import { Option, Predicate } from "effect";
import type { JSX, ReactNode } from "react";
import { View } from "react-native";
import type { LoginMethod } from "@/features/authentication/contract";
import { WhatsAppWaitingView } from "@/features/authentication/feature";
import { AnnouncedOnIos } from "@/ui/announced-on-ios";
import { Button } from "@/ui/button";
import { NoticeView } from "@/ui/notice";
import { Text } from "@/ui/text";
import { spacing } from "@/ui/tokens";
import { WaitingRow } from "@/ui/waiting-row";
import {
  type AccountState,
  type AccountView,
  type SensitiveAction,
  userNotLoaded,
} from "./contract";
import { Tick } from "./rows";
import { Loading } from "./screen";

export type FreshLoginActions = Readonly<{
  onTick: (ticked: boolean) => void;
  onLogin: (action: SensitiveAction, method: LoginMethod) => void;
  onReopenWhatsApp: () => void;
  onCancel: () => void;
  onRetry: () => void;
}>;

export type Shown = Readonly<{
  state: AccountState;
  view: AccountView;
  actions: FreshLoginActions;
}>;

export const LoginFailure = ({ view }: Pick<Shown, "view">): JSX.Element =>
  Option.match(view.failure, {
    onNone: () => <></>,
    onSome: (failure) => <NoticeView {...failure} />,
  });

const buttonOf = {
  Erase: { kind: "destructive", testID: "erase" },
  Renew: { kind: "primary", testID: "renew" },
} as const;

export const FreshLogin = ({
  action,
  tick,
  state: { user, ticked, login },
  view,
  actions,
}: Shown & Readonly<{ action: SensitiveAction; tick: string }>): JSX.Element => {
  const isBusy = Option.isSome(login);
  const { kind, testID } = buttonOf[action];

  if (view.logins.length === 0) {
    return <Loading part={user} title={userNotLoaded} onRetry={actions.onRetry} />;
  }

  return (
    <View style={{ gap: spacing.sm }}>
      <Tick label={tick} checked={ticked} disabled={isBusy} onChange={actions.onTick} />
      {Option.match(view.progress, {
        onNone: () => (
          <Text variant="body" tone="secondary">
            {view.proof}
          </Text>
        ),
        onSome: (progress) => (
          <AnnouncedOnIos
            message={progress}
            accessible
            accessibilityLabel={progress}
            accessibilityLiveRegion="polite"
          >
            <WaitingRow>{progress}</WaitingRow>
          </AnnouncedOnIos>
        ),
      })}
      {view.logins.map((each) => (
        <Button
          key={each.method}
          testID={`${testID}-${each.method}`}
          kind={kind}
          label={each.enter[action]}
          disabled={!ticked || isBusy}
          onPress={() => actions.onLogin(action, each.method)}
        />
      ))}
    </View>
  );
};

export const WhileInWhatsApp = ({
  state: { login },
  view,
  actions,
  children,
}: Shown & Readonly<{ children: ReactNode }>): JSX.Element => {
  const step = Option.map(login, (started) => started.step);

  if (Option.exists(step, Predicate.isTagged("StartingWhatsApp"))) {
    return <WhatsAppWaitingView code={Option.none()} actions={actions} />;
  }

  return step.pipe(
    Option.filter((current) => Predicate.isTagged(current, "WaitingForWhatsApp")),
    Option.match({
      onNone: () => <>{children}</>,
      onSome: ({ publicCode, confirmationNumber }) => (
        <WhatsAppWaitingView
          code={Option.some({ publicCode, confirmationNumber, validity: view.codeValidity })}
          actions={actions}
        />
      ),
    })
  );
};
