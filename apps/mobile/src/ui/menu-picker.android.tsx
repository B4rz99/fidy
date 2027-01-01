import {
  DropdownMenu,
  Host,
  Icon,
  SelectableDropdownMenuItem,
  Spacer,
  Text,
  TextButton,
} from "@expo/ui/jetpack-compose";
import { Array as Arr, Option } from "effect";
import { semantics, size, testID as testTag } from "@expo/ui/jetpack-compose/modifiers";
import { type JSX, useState } from "react";
import tick from "../../assets/icons/tick.xml";
import type { MenuPickerProps } from "./menu-picker";
import { usePalette } from "./theme";
import { fontFamily, rounded, typography } from "./tokens";

const tickSize = 20;

const MenuText = ({ children }: Readonly<{ children: string }>): JSX.Element => (
  <Text
    color={usePalette().text}
    style={{ fontFamily: fontFamily.regular, fontSize: typography.body.fontSize }}
  >
    {children}
  </Text>
);

const MenuItem = ({
  label,
  selected,
  onPress,
}: Readonly<{ label: string; selected: boolean; onPress: () => void }>): JSX.Element => {
  const palette = usePalette();

  return (
    <SelectableDropdownMenuItem
      selected={selected}
      colors={{
        containerColor: palette.raised,
        selectedContainerColor: palette.raised,
      }}
      onClick={onPress}
    >
      <SelectableDropdownMenuItem.LeadingIcon>
        <Spacer modifiers={[size(tickSize, tickSize)]} />
      </SelectableDropdownMenuItem.LeadingIcon>
      <SelectableDropdownMenuItem.SelectedLeadingIcon>
        <Icon source={tick} size={tickSize} tint={palette.text} />
      </SelectableDropdownMenuItem.SelectedLeadingIcon>
      <SelectableDropdownMenuItem.Text>
        <MenuText>{label}</MenuText>
      </SelectableDropdownMenuItem.Text>
    </SelectableDropdownMenuItem>
  );
};

export const MenuPicker = <A extends string>({
  value,
  choices,
  accessibilityLabel,
  testID,
  onSelect,
}: MenuPickerProps<A>): JSX.Element => {
  const [expanded, setExpanded] = useState(false);
  const palette = usePalette();

  const label = Option.match(
    Arr.findFirst(choices, (choice) => choice.value === value),
    { onNone: () => "", onSome: (choice) => choice.label }
  );

  return (
    <Host matchContents>
      <DropdownMenu
        expanded={expanded}
        color={palette.raised}
        cornerRadius={rounded.card}
        onDismissRequest={() => setExpanded(false)}
      >
        <DropdownMenu.Trigger>
          <TextButton
            onClick={() => setExpanded(true)}
            colors={{ contentColor: palette.text }}
            modifiers={[
              testTag(testID),
              semantics({ contentDescription: `${accessibilityLabel}: ${label}` }),
            ]}
          >
            <MenuText>{`${label} ▾`}</MenuText>
          </TextButton>
        </DropdownMenu.Trigger>
        <DropdownMenu.Items>
          {choices.map((choice) => (
            <MenuItem
              key={choice.value}
              label={choice.label}
              selected={choice.value === value}
              onPress={() => {
                setExpanded(false);
                onSelect(choice.value);
              }}
            />
          ))}
        </DropdownMenu.Items>
      </DropdownMenu>
    </Host>
  );
};
