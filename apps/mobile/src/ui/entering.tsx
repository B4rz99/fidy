import type { ComponentProps } from "react";
import type Animated from "react-native-reanimated";
import { useReducedMotion } from "react-native-reanimated";

type Entering = ComponentProps<typeof Animated.View>["entering"];

export const useEntering = (animation: Entering): Entering =>
  useReducedMotion() ? undefined : animation;
