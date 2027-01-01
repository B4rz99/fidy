import { Schema } from "effect";

const linkPattern =
  /([a-z0-9]{24,64}@fidymail\.com|https:\/\/app\.fidyapp\.com\/connections\/continue\?attempt=[\w-]+)/u;

export const TextLink = Schema.String.check(
  Schema.isPattern(new RegExp(`^${linkPattern.source}$`, "u"))
);

export const isLink = Schema.is(TextLink);

export const isPage = (link: string): boolean => link.startsWith("https:");

export const textPieces = (text: string): ReadonlyArray<string> =>
  text.split(linkPattern).filter((piece) => piece !== "");

export const linksIn = (text: string): ReadonlyArray<string> => textPieces(text).filter(isLink);

export type Linked = Readonly<{ text: string; onFollowLink: (link: string) => void }>;

type LinkActions = Readonly<{
  accessibilityActions: Array<{ name: string; label: string }>;
  onAccessibilityAction: (event: { nativeEvent: { actionName: string } }) => void;
}>;

export const linkActions = ({ text, onFollowLink }: Linked): LinkActions => ({
  accessibilityActions: linksIn(text).map((link) => ({
    name: link,
    label: isPage(link) ? "Abrir el enlace" : "Copiar la dirección",
  })),
  onAccessibilityAction: ({ nativeEvent }) => onFollowLink(nativeEvent.actionName),
});
