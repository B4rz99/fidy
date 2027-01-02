import { Option } from "effect";
import { Fragment, type JSX } from "react";
import { ActivityIndicator, View } from "react-native";
import {
  LogoutFailedFeature,
  LogoutFeature,
  UnlockSettingFeature,
} from "@/features/app-lock/feature";
import { AnnouncedOnIos } from "@/ui/announced-on-ios";
import { Button } from "@/ui/button";
import { decorative } from "@/ui/decorative";
import { FileIcon, LogoutIcon, MailIcon, ShieldIcon, UserIcon } from "@/ui/icon";
import { NotRefreshed } from "@/ui/not-refreshed";
import { NoticeView } from "@/ui/notice";
import { Confirmation, Window } from "@/ui/popup";
import { Retry } from "@/ui/retry";
import { Revealed } from "@/ui/revealing-scroll";
import { Text } from "@/ui/text";
import { usePalette } from "@/ui/theme";
import { palettes, rounded, spacing } from "@/ui/tokens";
import { WaitingRow } from "@/ui/waiting-row";
import {
  type AccountState,
  type AccountView,
  type AccountWindow,
  type Consent,
  type Part,
  supportEmail,
} from "./contract";
import { ActionRow, Arrow, Box, Fact, Page, Row, Separator } from "./rows";

const portraitSize = 72;

const portraitIconSize = 36;

export const Loading = ({
  part: { loading, value },
  subject,
  onRetry,
}: Readonly<{
  part: Part<unknown>;
  subject: "tu cuenta" | "tu autorización";
  onRetry: () => void;
}>): JSX.Element => {
  const palette = usePalette();
  const label = `Cargando ${subject}`;

  if (Option.isNone(value)) {
    return loading === "Failed" ? (
      <Retry title={`No pudimos cargar ${subject}`} onRetry={onRetry} />
    ) : (
      <ActivityIndicator color={palette.text} accessibilityLabel={label} />
    );
  }

  return isStale({ loading, value }) ? (
    <NotRefreshed
      refreshing={loading === "Retrying"}
      loading={label}
      title={`No pudimos actualizar ${subject}`}
      onRetry={onRetry}
    />
  ) : (
    <></>
  );
};

export const Progress = ({ view }: Readonly<{ view: AccountView }>): JSX.Element =>
  Option.match(view.progress, {
    onNone: () => <></>,
    onSome: (progress) => (
      <Revealed>
        <AnnouncedOnIos
          message={progress}
          accessible
          accessibilityLabel={progress}
          accessibilityLiveRegion="polite"
        >
          <WaitingRow>{progress}</WaitingRow>
        </AnnouncedOnIos>
      </Revealed>
    ),
  });

export const LoginFailure = ({ view }: Readonly<{ view: AccountView }>): JSX.Element =>
  Option.match(view.failure, {
    onNone: () => <></>,
    onSome: (failure) => (
      <Revealed>
        <NoticeView {...failure} />
      </Revealed>
    ),
  });

export const Outcome = ({ view }: Readonly<{ view: AccountView }>): JSX.Element => (
  <>
    <Progress view={view} />
    <LoginFailure view={view} />
  </>
);

const isStale = ({ loading }: Part<unknown>): boolean =>
  loading === "Failed" || loading === "Retrying";

const isAuthorized = ({ value }: Part<Consent>): boolean =>
  Option.exists(value, ({ decisionReference }) => Option.isSome(decisionReference));

const Person = ({ view }: Readonly<{ view: AccountView }>): JSX.Element => {
  const palette = usePalette();

  const name = view.logins.flatMap(({ contact }) => Option.toArray(contact))[0] ?? view.entersWith;

  return (
    <View accessible style={{ alignItems: "center", gap: spacing.xs }}>
      <View
        {...decorative}
        style={{
          width: portraitSize,
          height: portraitSize,
          marginBottom: spacing.sm,
          alignItems: "center",
          justifyContent: "center",
          borderRadius: rounded.full,
          backgroundColor: palettes.light.bubble,
        }}
      >
        <UserIcon size={portraitIconSize} color={palette.onPastel} />
      </View>
      <Text
        variant="label"
        tone="primary"
        style={{ textAlign: "center", fontSize: 16, lineHeight: 24 }}
      >
        {name}
      </Text>
      <Text variant="body" tone="secondary" style={{ textAlign: "center" }}>
        {`Entras con ${view.entersWith}`}
      </Text>
      {view.trial.pipe(
        Option.filter(({ isOver }) => !isOver),
        Option.match({
          onNone: () => null,
          onSome: ({ text }) => (
            <Text variant="body" tone="secondary" style={{ textAlign: "center" }}>
              {`Prueba gratis ${text.toLowerCase()}`}
            </Text>
          ),
        })
      )}
    </View>
  );
};

export type SettingsScreenProps = Readonly<{
  state: AccountState;
  view: AccountView;
  onBack: () => void;
  onRetry: () => void;
  onOpenAccount: () => void;
  onOpenPrivacy: () => void;
}>;

export const SettingsScreen = ({
  state: { user, consent },
  view,
  onBack,
  onRetry,
  onOpenAccount,
  onOpenPrivacy,
}: SettingsScreenProps): JSX.Element => (
  <Page id="settings" title="Ajustes" variant="screenTitle" onBack={onBack}>
    <LogoutFailedFeature />
    <Outcome view={view} />
    <Loading part={user} subject="tu cuenta" onRetry={onRetry} />
    {user.loading === "Ready" && isStale(consent) ? (
      <Loading part={consent} subject="tu autorización" onRetry={onRetry} />
    ) : null}
    {Option.isSome(user.value) ? <Person view={view} /> : null}
    <Box>
      <ActionRow
        testID="open-account"
        role="button"
        busy={false}
        icon={UserIcon}
        title="Tu cuenta"
        detail="Datos y eliminar cuenta"
        end={<Arrow />}
        onPress={onOpenAccount}
      />
      <Separator />
      <ActionRow
        testID="open-privacy"
        role="button"
        busy={false}
        icon={ShieldIcon}
        title="Privacidad"
        detail={isAuthorized(consent) ? "Autorización vigente" : ""}
        end={<Arrow />}
        onPress={onOpenPrivacy}
      />
      <UnlockSettingFeature separator={<Separator />} />
    </Box>
    <Box>
      <LogoutFeature>
        {({ label, busy, onPress }) => (
          <ActionRow
            testID="logout"
            role="button"
            busy={busy}
            icon={LogoutIcon}
            title={label}
            detail=""
            end={null}
            onPress={onPress}
          />
        )}
      </LogoutFeature>
    </Box>
  </Page>
);

const factsOf = ({
  logins,
  entersWith,
  trial,
  createdOn,
}: AccountView): ReadonlyArray<Readonly<{ name: string; value: string }>> => [
  ...logins.flatMap(({ contactName, contact }) =>
    Option.toArray(contact).map((value) => ({ name: contactName, value }))
  ),
  { name: "Entras con", value: entersWith },
  ...Option.toArray(trial).map(({ text }) => ({ name: "Prueba gratis", value: text })),
  ...Option.toArray(createdOn).map((value) => ({ name: "Cuenta creada", value })),
];

export const AccountScreen = ({
  state: { user },
  view,
  onBack,
  onRetry,
  onErase,
}: Pick<SettingsScreenProps, "state" | "view" | "onBack" | "onRetry"> &
  Readonly<{ onErase: () => void }>): JSX.Element => (
  <Page id="tu-cuenta" title="Tu cuenta" variant="sectionTitle" onBack={onBack}>
    <Outcome view={view} />
    <Loading part={user} subject="tu cuenta" onRetry={onRetry} />
    {Option.isSome(user.value) ? (
      <>
        <Box>
          {factsOf(view).map((fact, index) => (
            <Fragment key={`${fact.name} ${fact.value}`}>
              {index === 0 ? null : <Separator />}
              <Fact {...fact} />
            </Fragment>
          ))}
        </Box>
        <Button
          testID="open-erasure"
          kind="destructiveOutline"
          label="Eliminar mi cuenta"
          onPress={onErase}
        />
      </>
    ) : null}
  </Page>
);

const Valid = (): JSX.Element => {
  const palette = usePalette();

  return (
    <View
      style={{
        paddingHorizontal: spacing.sm,
        paddingVertical: spacing.xs / 2,
        borderRadius: rounded.label,
        backgroundColor: palette.successSubtle,
      }}
    >
      <Text variant="label" tone="primary" style={{ color: palette.successForeground }}>
        Vigente
      </Text>
    </View>
  );
};

export const AcceptedText = ({
  consent,
}: Readonly<{ consent: Option.Option<Consent> }>): JSX.Element => {
  const palette = usePalette();

  return consent.pipe(
    Option.flatMap(({ authorization }) => authorization),
    Option.match({
      onNone: () => <></>,
      onSome: ({ disclosure }) => (
        <View
          style={{
            padding: spacing.md,
            borderWidth: 1,
            borderColor: palette.border,
            borderRadius: rounded.control,
            backgroundColor: palette.canvas,
          }}
        >
          <Text testID="accepted-text" variant="body" tone="primary">
            {disclosure.text}
          </Text>
        </View>
      ),
    })
  );
};

export type PrivacyScreenProps = Pick<
  SettingsScreenProps,
  "state" | "view" | "onBack" | "onRetry"
> &
  Readonly<{
    covered: boolean;
    onOpenWindow: (window: Option.Option<AccountWindow>) => void;
    onOpenPolicy: () => void;
    onWrite: () => void;
    onWithdraw: () => void;
  }>;

const PrivacyWindow = ({
  state: { consent, window },
  view,
  covered,
  onOpenWindow,
  onWithdraw,
}: PrivacyScreenProps): JSX.Element => {
  if (Option.contains(window, "authorization")) {
    return (
      <Window
        title="Lo que autorizaste"
        warning={Option.none()}
        done="Cerrar"
        covered={covered}
        onClose={() => onOpenWindow(Option.none())}
      >
        <AcceptedText consent={consent.value} />
        <Text variant="body" tone="secondary">
          {Option.match(view.acceptedOn, { onNone: () => "", onSome: (text) => `${text}.` })}
        </Text>
      </Window>
    );
  }

  return Option.contains(window, "withdraw") ? (
    <Confirmation
      title="¿Retirar tu autorización?"
      body={Option.some(
        "Fidy deja de registrar movimientos y de responderte, también en WhatsApp y en tus agentes. Tienes 30 días para volver a autorizar. Si no lo haces, eliminamos tu cuenta."
      )}
      accept="Retirar"
      kind="destructive"
      busy={false}
      failure={Option.none()}
      covered={covered}
      onAnswer={(accepted) => (accepted ? onWithdraw() : onOpenWindow(Option.none()))}
    />
  ) : (
    <></>
  );
};

const Authorization = ({
  state: { consent },
  view,
  onOpenWindow,
  onOpenPolicy,
  onWrite,
}: PrivacyScreenProps): JSX.Element => (
  <Box>
    <Row
      icon={ShieldIcon}
      title="Autorización de datos"
      detail={Option.getOrElse(view.acceptedOn, () => "")}
      end={isAuthorized(consent) ? <Valid /> : null}
    />
    <Separator />
    {Option.exists(consent.value, ({ authorization }) => Option.isSome(authorization)) ? (
      <>
        <ActionRow
          testID="read-authorization"
          role="button"
          busy={false}
          icon={FileIcon}
          title="Leer lo que autorizaste"
          detail=""
          end={<Arrow />}
          onPress={() => onOpenWindow(Option.some("authorization"))}
        />
        <Separator />
        <ActionRow
          testID="open-policy"
          role="link"
          busy={false}
          icon={FileIcon}
          title="Política de datos"
          detail=""
          end={<Arrow />}
          onPress={onOpenPolicy}
        />
        <Separator />
      </>
    ) : null}
    <ActionRow
      testID="write-to-fidy"
      role="link"
      busy={false}
      icon={MailIcon}
      title="Escríbenos sobre tus datos"
      detail={supportEmail}
      end={<Arrow />}
      onPress={onWrite}
    />
  </Box>
);

export const PrivacyScreen = (props: PrivacyScreenProps): JSX.Element => {
  const { state, view, onBack, onRetry, onOpenWindow } = props;
  const isBusy = Option.isSome(view.progress);

  return (
    <Page id="privacidad" title="Privacidad" variant="sectionTitle" onBack={onBack}>
      <Loading part={state.consent} subject="tu autorización" onRetry={onRetry} />
      {Option.isSome(state.consent.value) ? (
        <>
          <Authorization {...props} />
          <Progress view={view} />
          {isAuthorized(state.consent) && !isBusy ? (
            <View style={{ gap: spacing.sm }}>
              <Text variant="body" tone="secondary">
                Si la retiras, Fidy deja de registrar y de responderte. A los 30 días eliminamos tu
                cuenta, a menos que vuelvas a autorizar.
              </Text>
              <Button
                testID="withdraw"
                kind="destructiveOutline"
                label="Retirar autorización"
                onPress={() => onOpenWindow(Option.some("withdraw"))}
              />
            </View>
          ) : null}
        </>
      ) : null}
      <PrivacyWindow {...props} />
    </Page>
  );
};
