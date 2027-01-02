import { Option, Predicate } from "effect";
import type { JSX, ReactNode } from "react";
import { Image, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import mascot from "../../../assets/login/mascot.png";
import { LogoutFailedFeature, LogoutFeature } from "@/features/app-lock/feature";
import { EntryHeading, Heading, screenPadding } from "@/ui/brand-screen";
import { Button } from "@/ui/button";
import { decorative } from "@/ui/decorative";
import { DeleteIcon } from "@/ui/icon";
import { ActionPopup, PopupBody } from "@/ui/popup";
import { Text } from "@/ui/text";
import { usePalette } from "@/ui/theme";
import { spacing } from "@/ui/tokens";
import { type AccountState, type AccountWindow, supportEmail } from "./contract";
import { FreshLogin, type Shown, WhileInWhatsApp } from "./fresh-login";
import { Page } from "./rows";
import { AcceptedText, Loading, LoginFailure, Outcome } from "./screen";

const iconSize = 20;

const mascotSize = 120;

const lost = [
  "Tus movimientos, presupuestos y recurrentes",
  "Tus conversaciones con Fidy",
  "Tu acceso en la app, la web y WhatsApp",
];

const isSending = ({ login }: AccountState): boolean =>
  Option.exists(login, ({ step }) => Predicate.isTagged(step, "Sending"));

const Bottom = ({ children }: Readonly<{ children: ReactNode }>): JSX.Element => (
  <View style={{ marginTop: "auto", gap: spacing.sm }}>{children}</View>
);

export const EraseScreen = ({
  onBack,
  ...shown
}: Shown & Readonly<{ onBack: () => void }>): JSX.Element => {
  const palette = usePalette();

  return (
    <WhileInWhatsApp {...shown}>
      <Page id="eliminar-cuenta" title="Eliminar cuenta" variant="sectionTitle" onBack={onBack}>
        <View style={{ gap: spacing.md }}>
          <Heading title="Se borra todo y no se puede recuperar" />
          {lost.map((text) => (
            <View
              key={text}
              style={{ flexDirection: "row", alignItems: "center", gap: spacing.sm + spacing.xs }}
            >
              <DeleteIcon size={iconSize} color={palette.text} />
              <Text variant="body" tone="primary" style={{ flex: 1 }}>
                {text}
              </Text>
            </View>
          ))}
          <Text variant="body" tone="secondary">
            Las copias de respaldo y los proveedores pueden tardar un poco más.
          </Text>
          <LoginFailure view={shown.view} />
        </View>
        <Bottom>
          <FreshLogin {...shown} action="Erase" tick="Entiendo que no podré recuperar mi cuenta." />
        </Bottom>
      </Page>
    </WhileInWhatsApp>
  );
};

const Standalone = ({
  id,
  title,
  children,
}: Readonly<{ id: string; title: string; children: ReactNode }>): JSX.Element => {
  const insets = useSafeAreaInsets();

  return (
    <ScrollView
      testID={id}
      style={{ flex: 1, backgroundColor: usePalette().canvas }}
      contentContainerStyle={{
        flexGrow: 1,
        gap: spacing.md,
        paddingTop: insets.top + spacing.lg,
        paddingHorizontal: screenPadding,
        paddingBottom: insets.bottom + spacing.lg,
      }}
    >
      <Image source={mascot} {...decorative} style={{ width: mascotSize, height: mascotSize }} />
      <EntryHeading title={title} />
      {children}
    </ScrollView>
  );
};

type PausedScreenProps = Shown &
  Readonly<{
    covered: boolean;
    onOpenWindow: (window: Option.Option<AccountWindow>) => void;
    onErase: () => void;
  }>;

const RenewWindow = ({ covered, onOpenWindow, ...shown }: PausedScreenProps): JSX.Element => {
  const { consent } = shown.state;

  const isReadable = Option.exists(consent.value, ({ authorization }) =>
    Option.isSome(authorization)
  );

  const close = (): void => onOpenWindow(Option.none());

  return (
    <ActionPopup
      title="Volver a autorizar"
      warning={Option.none()}
      done="Cerrar"
      closable={!isSending(shown.state)}
      covered={covered}
      footer={null}
      onGone={Option.none()}
      onDone={close}
      onClose={close}
    >
      <PopupBody>
        <View style={{ gap: spacing.md }}>
          {isReadable ? (
            <>
              <AcceptedText consent={consent.value} />
              <LoginFailure view={shown.view} />
              <FreshLogin
                {...shown}
                action="Renew"
                tick="Leí el aviso y autorizo el tratamiento de mis datos."
              />
            </>
          ) : (
            <Loading
              part={{
                loading: consent.loading === "Ready" ? "Failed" : consent.loading,
                value: Option.none(),
              }}
              subject="tu autorización"
              onRetry={shown.actions.onRetry}
            />
          )}
        </View>
      </PopupBody>
    </ActionPopup>
  );
};

export const PausedScreen = (props: PausedScreenProps): JSX.Element => {
  const { state, view, onOpenWindow, onErase } = props;

  return (
    <WhileInWhatsApp {...props}>
      <Standalone id="paused" title="Fidy está en pausa">
        {Option.match(view.paused, {
          onNone: () => null,
          onSome: ({ withdrawn, erases }) => (
            <>
              <Text variant="body" tone="primary">
                {withdrawn}
              </Text>
              <Text variant="body" tone="primary">
                {erases}
              </Text>
            </>
          ),
        })}
        <LogoutFailedFeature />
        {Option.contains(state.window, "renew") ? null : <Outcome view={view} />}
        <Bottom>
          <Button
            testID="renew"
            kind="primary"
            label="Volver a autorizar"
            disabled={Option.isSome(view.progress)}
            onPress={() => onOpenWindow(Option.some("renew"))}
          />
          <LogoutFeature>
            {({ label, busy, onPress }) => (
              <Button
                testID="logout"
                kind="outline"
                label={label}
                disabled={busy}
                aria-busy={busy}
                onPress={onPress}
              />
            )}
          </LogoutFeature>
          <Button
            testID="open-erasure"
            kind="destructiveOutline"
            label="Eliminar mi cuenta"
            onPress={onErase}
          />
        </Bottom>
        {Option.contains(state.window, "renew") ? <RenewWindow {...props} /> : null}
      </Standalone>
    </WhileInWhatsApp>
  );
};

export const ErasedScreen = ({
  onAcknowledge,
}: Readonly<{ onAcknowledge: () => void }>): JSX.Element => (
  <Standalone id="erased" title="Tu cuenta se está eliminando">
    <Text variant="body" tone="primary">
      Ya cerramos tu sesión en este teléfono. Las copias de respaldo y los proveedores pueden tardar
      un poco más.
    </Text>
    <Text variant="body" tone="secondary">
      {`Si tienes preguntas, escribe a ${supportEmail}.`}
    </Text>
    <Bottom>
      <Button testID="acknowledge" kind="primary" label="Entendido" onPress={onAcknowledge} />
    </Bottom>
  </Standalone>
);
