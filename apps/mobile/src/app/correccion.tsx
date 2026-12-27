import { Stack } from "expo-router";
import type { JSX } from "react";
import { CorrectionFeature } from "@/features/transactions/feature";

const allowSwipe = (changed: boolean): JSX.Element => (
  <Stack.Screen options={{ gestureEnabled: !changed }} />
);

export default function CorreccionRoute(): JSX.Element {
  return <CorrectionFeature screenOptions={allowSwipe} />;
}
