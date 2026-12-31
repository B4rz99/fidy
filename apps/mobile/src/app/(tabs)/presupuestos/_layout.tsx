import { Stack } from "expo-router";
import type { JSX } from "react";
import { observeRoute } from "@/native/app-runtime";
import { Presupuestos, Recurrentes } from "@/navigation/routes";
import { usePalette } from "@/ui/theme";

const observeBudgets = (): void => observeRoute(Presupuestos.make({}));

const observeRecurring = (): void => observeRoute(Recurrentes.make({}));

export default function PresupuestosLayout(): JSX.Element {
  const { canvas } = usePalette();

  return (
    <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: canvas } }}>
      <Stack.Screen name="index" listeners={{ focus: observeBudgets }} />
      <Stack.Screen name="recurrentes" listeners={{ focus: observeRecurring }} />
    </Stack>
  );
}
