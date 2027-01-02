import { Option, Predicate } from "effect";
import type { JSX, ReactNode } from "react";
import { View } from "react-native";
import type { LoginMethod } from "@/features/authentication/contract";
import { WhatsAppWaitingView } from "@/features/authentication/feature";
import { Button } from "@/ui/button";
import { Revealed } from "@/ui/revealing-scroll";
import { Text } from "@/ui/text";
import { spacing } from "@/ui/tokens";
import type { AccountState, AccountView, SensitiveAction } from "./contract";
import { Tick } from "./rows";
import { Loading, Progress } from "./screen";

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

const buttonOf = {
  Erase: { kind: "destructive", testID: "erase" },
  Renew: { kind: "primary", testID: "renew" },
} as const;

export const FreshLogin = ({
  action,
  tick,
  state: { user, ticked, login, withdrawal },
  view,
  actions,
}: Shown & Readonly<{ action: SensitiveAction; tick: string }>): JSX.Element => {
  const isBusy = Option.isSome(login) || withdrawal === "Sending";
  const { kind, testID } = buttonOf[action];

  if (view.logins.length === 0) {
    return <Loading part={user} subject="tu cuenta" onRetry={actions.onRetry} />;
  }

  const usable = view.logins.filter((each) => each.usable);

  const proof = (
    <Text variant="body" tone="secondary">
      {view.proof}
    </Text>
  );

  if (usable.length === 0) return proof;

  const buttons = (
    <View style={{ gap: spacing.sm }}>
      {usable.map((each) => (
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

  return (
    <View style={{ gap: spacing.sm }}>
      <Tick label={tick} checked={ticked} disabled={isBusy} onChange={actions.onTick} />
      {Option.isSome(view.progress) ? <Progress view={view} /> : proof}
      {ticked ? <Revealed>{buttons}</Revealed> : buttons}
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
