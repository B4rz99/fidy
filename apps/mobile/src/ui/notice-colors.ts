import type { Palette } from "./tokens";

export type NoticeTone = "error" | "warning" | "information";

export const noticeColors = ({
  palette,
  tone,
}: Readonly<{ palette: Palette; tone: NoticeTone }>): Readonly<{
  background: string;
  title: string;
}> =>
  ({
    error: { background: palette.errorSubtle, title: palette.errorForeground },
    warning: { background: palette.warningSubtle, title: palette.warningForeground },
    information: { background: palette.informationSubtle, title: palette.informationForeground },
  })[tone];
