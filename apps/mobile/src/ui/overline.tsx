import type { JSX } from "react";
import { Text } from "./text";

export const Overline = ({ children }: Readonly<{ children: string }>): JSX.Element => (
  <Text variant="label" tone="secondary" style={{ letterSpacing: 1, textTransform: "uppercase" }}>
    {children}
  </Text>
);
