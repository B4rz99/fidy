import { useWindowDimensions } from "react-native";

const stackedFontScale = 1.5;

export const useStacked = (): boolean => useWindowDimensions().fontScale >= stackedFontScale;
