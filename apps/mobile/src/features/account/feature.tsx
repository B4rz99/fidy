import { useAtomMount, useAtomValue } from "@effect/atom-react";
import { Effect, Option } from "effect";
import { Atom } from "effect/reactivity";
import { router, useIsFocused } from "expo-router";
import type { JSX, ReactNode } from "react";
import { BackHandler } from "react-native";
import { appLockAtom } from "@/features/app-lock/model";
import {
  AppleSignIn,
  type LoginMethod,
  ProviderSheet,
  WhatsApp,
} from "@/features/authentication/contract";
import type { NativeApp } from "@/native/runtime";
import { run } from "@/native/app-runtime";
import { Navigator } from "@/navigation/navigator";
import { type AppRoute, EliminarCuenta, Privacidad, TuCuenta } from "@/navigation/routes";
import { pausedAtom } from "@/session/owner";
import { Toast } from "@/ui/toast";
import { type AccountWindow, type SensitiveAction, isSending } from "./contract";
import { EraseScreen, ErasedScreen, PausedScreen } from "./ending-screens";
import type { FreshLoginActions } from "./fresh-login";
import { AccountModel, type ChosenLogin, accountAtom } from "./model";
import { accountViewAtom } from "./presentation";
import { AccountScreen, PrivacyScreen, SettingsScreen } from "./screen";

const withModel = (
  use: (model: AccountModel["Service"]) => Effect.Effect<void>
): Effect.Effect<void, never, AccountModel> =>
  AccountModel.pipe(Effect.service, Effect.flatMap(use));

const go = (route: AppRoute): void =>
  run(
    Navigator.pipe(
      Effect.service,
      Effect.flatMap((navigator) => navigator.open(route))
    )
  );

const goBack = (): void => router.back();

const leaveErasure = (isPaused: boolean): void =>
  router.canGoBack() ? router.back() : router.replace(isPaused ? "/login" : "/");

const systemBackAtom = Atom.make((get): void => {
  const isPaused = Option.isSome(get(pausedAtom));

  const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
    leaveErasure(isPaused);

    return true;
  });

  get.addFinalizer(() => subscription.remove());
});

const SystemBack = (): JSX.Element => {
  useAtomMount(systemBackAtom);

  return <></>;
};

const openAccount = (): void => go(TuCuenta.make({}));

const openPrivacy = (): void => go(Privacidad.make({}));

const openErasure = (): void => go(EliminarCuenta.make({}));

const refresh = (): void => run(withModel((model) => model.refresh));

const openWindow = (window: Option.Option<AccountWindow>): void =>
  run(withModel((model) => model.openWindow(window)));

const withdraw = (): void => run(withModel((model) => model.withdraw));

const retryWithdrawal = (): void => run(withModel((model) => model.retryWithdrawal));

const hideWithdrawalFailure = (): void => run(withModel((model) => model.hideWithdrawalFailure));

const openPolicy = (): void => run(withModel((model) => model.openPolicy));

const writeToFidy = (): void => run(withModel((model) => model.writeToFidy));

const acknowledgeErasure = (): void => run(withModel((model) => model.acknowledgeErasure));

const chosenLogin = (method: LoginMethod): Effect.Effect<ChosenLogin, never, NativeApp> =>
  method === "whatsapp"
    ? WhatsApp.pipe(
        Effect.service,
        Effect.map((whatsapp) => ({ method, whatsapp }))
      )
    : Effect.all({
        sheet: Effect.service(ProviderSheet),
        apple: Effect.service(AppleSignIn),
      }).pipe(Effect.map((surfaces) => ({ method, surfaces })));

const login = (action: SensitiveAction, method: LoginMethod): void =>
  chosenLogin(method).pipe(
    Effect.flatMap((chosen) =>
      withModel((model) => (action === "Erase" ? model.erase(chosen) : model.renew(chosen)))
    ),
    run
  );

const reopenWhatsApp = (): void =>
  WhatsApp.pipe(
    Effect.service,
    Effect.flatMap((whatsapp) => withModel((model) => model.reopenWhatsApp(whatsapp))),
    run
  );

const actions: FreshLoginActions = {
  onTick: (ticked) => run(withModel((model) => model.tick(ticked))),
  onLogin: login,
  onReopenWhatsApp: reopenWhatsApp,
  onCancel: () => run(withModel((model) => model.cancel)),
  onRetry: refresh,
};

export const SettingsFeature = (): JSX.Element => (
  <SettingsScreen
    state={useAtomValue(accountAtom)}
    view={useAtomValue(accountViewAtom)}
    onBack={goBack}
    onRetry={refresh}
    onOpenAccount={openAccount}
    onOpenPrivacy={openPrivacy}
  />
);

export const AccountFeature = (): JSX.Element => (
  <AccountScreen
    state={useAtomValue(accountAtom)}
    view={useAtomValue(accountViewAtom)}
    onBack={goBack}
    onRetry={refresh}
    onErase={openErasure}
  />
);

export const PrivacyFeature = (): JSX.Element => (
  <PrivacyScreen
    state={useAtomValue(accountAtom)}
    view={useAtomValue(accountViewAtom)}
    covered={useAtomValue(appLockAtom).covered}
    onBack={goBack}
    onRetry={refresh}
    onOpenWindow={openWindow}
    onOpenPolicy={openPolicy}
    onWrite={writeToFidy}
    onWithdraw={withdraw}
  />
);

export const WithdrawalToastFeature = (): JSX.Element => {
  const { withdrawalFailure } = useAtomValue(accountViewAtom);
  const canRetry = !isSending(useAtomValue(accountAtom));

  if (!useIsFocused()) return <></>;

  return (
    <Toast
      confirmation={{ kind: "withdrawn", count: 0, title: "", body: Option.none() }}
      undo={Option.none()}
      failure={Option.map(withdrawalFailure, ({ tone, title }) => ({
        id: title,
        tone,
        title,
        body: Option.none(),
        retry: canRetry
          ? Option.some({ testID: "retry-withdrawal", onPress: retryWithdrawal })
          : Option.none(),
        onHide: hideWithdrawalFailure,
      }))}
      hiddenFailures={0}
    />
  );
};

export const EraseFeature = (): JSX.Element => {
  const isPaused = Option.isSome(useAtomValue(pausedAtom));

  return (
    <>
      {useIsFocused() ? <SystemBack /> : null}
      <EraseScreen
        state={useAtomValue(accountAtom)}
        view={useAtomValue(accountViewAtom)}
        actions={actions}
        onBack={() => leaveErasure(isPaused)}
      />
    </>
  );
};

const PausedFeature = (): JSX.Element => (
  <PausedScreen
    state={useAtomValue(accountAtom)}
    view={useAtomValue(accountViewAtom)}
    covered={useAtomValue(appLockAtom).covered}
    actions={actions}
    onOpenWindow={openWindow}
    onErase={openErasure}
  />
);

export const AccountEndingFeature = ({
  children,
}: Readonly<{ children: ReactNode }>): JSX.Element => {
  const { erased } = useAtomValue(accountAtom);
  const isPaused = Option.isSome(useAtomValue(pausedAtom));

  if (erased) return <ErasedScreen onAcknowledge={acknowledgeErasure} />;

  return isPaused ? <PausedFeature /> : <>{children}</>;
};
