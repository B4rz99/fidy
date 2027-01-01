import { Effect, Layer, Redacted } from "effect";
import { setStringAsync } from "expo-clipboard";
import { Linking } from "react-native";
import { Clipboard, ExternalPage, NativeActionFailed } from "./contract";
import { WhatsApp } from "./whatsapp";

const failed = (): NativeActionFailed => NativeActionFailed.make({});

const open = (url: string): Effect.Effect<void, NativeActionFailed> =>
  Effect.tryPromise({ try: () => Linking.openURL(url), catch: failed }).pipe(Effect.asVoid);

export const nativeExternalPage: Layer.Layer<ExternalPage> = Layer.succeed(
  ExternalPage,
  ExternalPage.of({ open })
);

export const nativeWhatsApp: Layer.Layer<WhatsApp> = Layer.succeed(WhatsApp, WhatsApp.of({ open }));

export const nativeClipboard: Layer.Layer<Clipboard> = Layer.succeed(
  Clipboard,
  Clipboard.of({
    copy: (text) =>
      Effect.tryPromise({
        try: () => text.pipe(Redacted.value, setStringAsync),
        catch: failed,
      }).pipe(Effect.asVoid),
  })
);
