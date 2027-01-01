import type { JSX } from "react";
import { Text as NativeText, type TextProps } from "react-native";
import { type Linked, isLink, textPieces } from "./links";
import { Text } from "./text";
import { fontFamily } from "./tokens";

export const LinkedText = ({
  text,
  onFollowLink,
  ...props
}: Linked &
  Pick<
    TextProps,
    "accessibilityActions" | "accessibilityLabel" | "onAccessibilityAction" | "selectable"
  >): JSX.Element => (
  <Text {...props} variant="body" tone="primary">
    {textPieces(text).map((piece, index) =>
      isLink(piece) ? (
        <NativeText
          key={index}
          accessibilityRole="link"
          onPress={() => onFollowLink(piece)}
          style={{ fontFamily: fontFamily.semibold, textDecorationLine: "underline" }}
        >
          {piece}
        </NativeText>
      ) : (
        piece
      )
    )}
  </Text>
);
