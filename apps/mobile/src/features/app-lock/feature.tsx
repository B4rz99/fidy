import { useAtomValue } from "@effect/atom-react";
import { Effect } from "effect";
import type { JSX, ReactNode } from "react";
import { View } from "react-native";
import { run } from "@/native/app-runtime";
import { Cover } from "@/ui/cover";
import { AppLockModel, appLockAtom } from "./model";
import { logoutLabel } from "./presentation";
import { EntryScreen, LogoutFailed, UnlockSetting } from "./screen";

const withModel = <A, E>(
  use: (model: AppLockModel["Service"]) => Effect.Effect<A, E>
): Effect.Effect<A, E, AppLockModel> => AppLockModel.pipe(Effect.service, Effect.flatMap(use));

const changeProtection = (enabled: boolean): void =>
  run(withModel((model) => model.setProtection(enabled)));

const logout = (): void => run(withModel((model) => model.logout).pipe(Effect.ignore));

const unlock = (): void => run(withModel((model) => model.unlock));

const declineOffer = (): void => run(withModel((model) => model.declineOffer));

export const AppLockFeature = ({ children }: Readonly<{ children: ReactNode }>): JSX.Element => {
  const state = useAtomValue(appLockAtom);

  return (
    <View style={{ flex: 1 }}>
      <View style={{ flex: 1 }} accessibilityElementsHidden={state.covered}>
        {state.screen === "App" ? (
          children
        ) : (
          <EntryScreen
            screen={state.screen}
            state={state}
            onAccept={() => changeProtection(true)}
            onDecline={declineOffer}
            onUnlock={unlock}
            onLogout={logout}
          />
        )}
      </View>
      <Cover visible={state.covered} />
    </View>
  );
};

export const UnlockSettingFeature = ({
  separator,
}: Readonly<{ separator: ReactNode }>): JSX.Element => {
  const state = useAtomValue(appLockAtom);

  return state.protection === "Unavailable" ? (
    <></>
  ) : (
    <>
      {separator}
      <UnlockSetting state={state} onChange={changeProtection} />
    </>
  );
};

export const LogoutFailedFeature = (): JSX.Element =>
  useAtomValue(appLockAtom).notice === "LogoutFailed" ? <LogoutFailed /> : <></>;

export const LogoutFeature = ({
  children,
}: Readonly<{
  children: (
    logout: Readonly<{ label: string; busy: boolean; onPress: () => void }>
  ) => JSX.Element;
}>): JSX.Element => {
  const state = useAtomValue(appLockAtom);

  return children({ label: logoutLabel(state), busy: state.loggingOut, onPress: logout });
};
