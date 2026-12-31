import type { JSX, ReactNode } from "react";
import { View } from "react-native";
import { AnnouncedOnIos } from "./announced-on-ios";
import { ArrowLeftIcon, ArrowRightIcon } from "./icon";
import { IconButton } from "./icon-button";
import { Text } from "./text";
import { control, fontFamily } from "./tokens";

export const HeaderLine = ({ children }: Readonly<{ children: ReactNode }>): JSX.Element => (
  <View style={{ flexDirection: "row", alignItems: "center", minHeight: control.minimumHeight }}>
    {children}
  </View>
);

export const MonthLine = ({
  month,
  onChangeMonth,
}: Readonly<{ month: string; onChangeMonth: (offset: number) => void }>): JSX.Element => (
  <HeaderLine>
    <IconButton
      testID="previous-month"
      label="Mes anterior"
      icon={ArrowLeftIcon}
      onPress={() => onChangeMonth(-1)}
    />
    <AnnouncedOnIos message={month} style={{ flex: 1 }}>
      <Text
        variant="body"
        tone="primary"
        accessibilityLiveRegion="polite"
        style={{ textAlign: "center", fontFamily: fontFamily.semibold }}
      >
        {month}
      </Text>
    </AnnouncedOnIos>
    <IconButton
      testID="next-month"
      label="Mes siguiente"
      icon={ArrowRightIcon}
      onPress={() => onChangeMonth(1)}
    />
  </HeaderLine>
);
