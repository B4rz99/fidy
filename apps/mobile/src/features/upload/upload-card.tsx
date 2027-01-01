import { Match, Option, Predicate } from "effect";
import type { JSX } from "react";
import { ActivityIndicator, View } from "react-native";
import { AnnouncedOnIos } from "@/ui/announced-on-ios";
import { Link } from "@/ui/button";
import { Control } from "@/ui/control";
import { AlertIcon, CancelIcon, ClockIcon, TickIcon } from "@/ui/icon";
import { IconButton } from "@/ui/icon-button";
import { useStacked } from "@/ui/stacked";
import { Text } from "@/ui/text";
import { usePalette } from "@/ui/theme";
import { control, rounded, spacing } from "@/ui/tokens";
import type { Upload } from "./contract";
import {
  type Recovery,
  arrivalTitle,
  delayedTitle,
  failureTitle,
  partialWarning,
  readingTitle,
  recoveryOf,
  shownName,
} from "./presentation";

const markSize = 24;

const Mark = ({ outcome }: Pick<Upload, "outcome">): JSX.Element => {
  const palette = usePalette();

  return Match.value(outcome).pipe(
    Match.tagsExhaustive({
      Reading: () => (
        <ActivityIndicator color={palette.text} style={{ width: markSize, height: markSize }} />
      ),
      Recorded: () => <TickIcon size={markSize} color={palette.text} />,
      Delayed: () => <ClockIcon size={markSize} color={palette.text} />,
      Failed: () => <AlertIcon size={markSize} color={palette.errorForeground} />,
    })
  );
};

const titleOf = ({ source, outcome }: Upload): string =>
  Match.value(outcome).pipe(
    Match.tagsExhaustive({
      Reading: () => readingTitle(source),
      Recorded: arrivalTitle,
      Delayed: () => delayedTitle(source),
      Failed: ({ reason }) => failureTitle({ source, reason }),
    })
  );

const Facts = ({ upload }: Readonly<{ upload: Upload }>): JSX.Element => {
  const palette = usePalette();
  const title = titleOf(upload);
  const warning = Option.getOrElse(partialWarning(upload.outcome), () => "");
  const name = shownName(upload);
  const failed = Predicate.isTagged(upload.outcome, "Failed");

  return (
    <AnnouncedOnIos
      message={[title, warning, name].filter((text) => text !== "").join(". ")}
      accessibilityLiveRegion="polite"
    >
      <Text
        variant="label"
        tone="primary"
        style={{ color: failed ? palette.errorForeground : palette.text }}
      >
        {title}
      </Text>
      {warning === "" ? null : (
        <Text variant="caption" tone="primary" style={{ color: palette.errorForeground }}>
          {warning}
        </Text>
      )}
      {name === "" ? null : (
        <Text variant="caption" tone="secondary" numberOfLines={1} ellipsizeMode="middle">
          {name}
        </Text>
      )}
    </AnnouncedOnIos>
  );
};

type CardProps = Readonly<{
  upload: Upload;
  onOpen: () => void;
  onRecover: (recovery: Recovery) => void;
  onDismiss: () => void;
}>;

const factsInset = spacing.sm + spacing.xs;

const factsStyle = {
  flexGrow: 1,
  flexShrink: 1,
  alignSelf: "stretch",
  justifyContent: "center",
  paddingVertical: spacing.sm,
  paddingHorizontal: factsInset,
} as const;

const OpenFacts = ({ upload, onOpen }: Pick<CardProps, "upload" | "onOpen">): JSX.Element => {
  const palette = usePalette();

  if (!Predicate.isTagged(upload.outcome, "Recorded")) {
    return (
      <View accessible style={factsStyle}>
        <Facts upload={upload} />
      </View>
    );
  }

  return (
    <Control
      testID="open-upload"
      accessibilityRole="button"
      onPress={onOpen}
      style={({ pressed }) => ({
        ...factsStyle,
        borderRadius: rounded.control,
        backgroundColor: pressed ? palette.secondaryPressed : "transparent",
      })}
    >
      <Facts upload={upload} />
    </Control>
  );
};

const FactsAndRecovery = ({ onRecover, ...facts }: Omit<CardProps, "onDismiss">): JSX.Element => {
  const stacked = useStacked();
  const recovery = recoveryOf(facts.upload.outcome);

  return (
    <View
      style={{
        flex: 1,
        alignSelf: "stretch",
        flexDirection: stacked ? "column" : "row",
        alignItems: stacked ? "stretch" : "center",
      }}
    >
      <OpenFacts {...facts} />
      {recovery === "None" ? null : (
        <View
          style={
            stacked
              ? { alignItems: "flex-start", paddingLeft: factsInset, paddingBottom: spacing.sm }
              : null
          }
        >
          <Link
            testID="recover-upload"
            accessibilityRole="button"
            accessibilityLabel={`${recovery}. ${titleOf(facts.upload)}`}
            onPress={() => onRecover(recovery)}
          >
            {recovery}
          </Link>
        </View>
      )}
    </View>
  );
};

export const UploadCard = ({ onDismiss, ...card }: CardProps): JSX.Element => {
  const palette = usePalette();
  const { outcome } = card.upload;
  const reading = Predicate.isTagged(outcome, "Reading");
  const failed = Predicate.isTagged(outcome, "Failed");

  return (
    <View
      testID="upload-card"
      style={{
        flexDirection: "row",
        alignItems: "center",
        minHeight: control.recordRowHeight,
        paddingLeft: spacing.md,
        paddingRight: reading ? spacing.md : spacing.xs,
        borderRadius: rounded.card,
        backgroundColor: failed ? palette.errorSubtle : palette.surface,
      }}
    >
      <Mark outcome={outcome} />
      <FactsAndRecovery {...card} />
      {reading ? null : (
        <IconButton
          testID="dismiss-upload"
          label={`Quitar. ${titleOf(card.upload)}`}
          icon={CancelIcon}
          onPress={onDismiss}
        />
      )}
    </View>
  );
};
