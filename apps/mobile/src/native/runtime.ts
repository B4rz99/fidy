import { Effect, Layer, Predicate, Schema } from "effect";
import Constants from "expo-constants";
import { router } from "expo-router";
import type { HttpClient } from "effect/http";
import { Platform } from "react-native";
import { type AppCore, appCore } from "@/composition";
import { nativeBiometrics } from "@/features/app-lock/biometrics.adapter";
import type { Biometrics, OfferAnswer } from "@/features/app-lock/contract";
import { nativeOfferAnswer } from "@/features/app-lock/offer-answer.adapter";
import {
  type AppleSignIn,
  type Clipboard,
  type ExternalPage,
  type ProviderSheet,
  SignsInWithApple,
} from "@/features/authentication/contract";
import {
  nativeClipboard,
  nativeExternalPage,
  nativeWhatsApp,
} from "@/features/authentication/external.adapter";
import { nativeAppleSignIn } from "@/features/authentication/apple-sign-in.adapter";
import { nativeProviderSheet } from "@/features/authentication/provider-sheet.adapter";
import type { WhatsApp } from "@/features/authentication/whatsapp";
import type { PhoneFiles } from "@/features/upload/contract";
import { nativePhoneFiles } from "@/features/upload/phone-files.adapter";
import { Navigator } from "@/navigation/navigator";
import { isAboveTabs, routeHref } from "@/navigation/routes";
import { ApiOrigin } from "@/session/owner";
import { nativeSecureStorage } from "@/session/secure-storage.adapter";
import { fetchHttpClient } from "@/transport/http";
import { developmentBridge } from "./development-bridge";
import { developmentHost } from "./development-host";

const AppExtra = Schema.Struct({ apiOrigin: Schema.String });

const developmentApiPort = 4176;

export type NativeApp =
  | AppCore
  | Navigator
  | ProviderSheet
  | AppleSignIn
  | WhatsApp
  | ExternalPage
  | Clipboard
  | Biometrics
  | OfferAnswer
  | PhoneFiles
  | HttpClient.HttpClient;

const apiOrigin = __DEV__
  ? `http://${developmentHost}:${developmentApiPort}`
  : Schema.decodeUnknownSync(AppExtra)(Constants.expoConfig?.extra).apiOrigin;

const httpClient: Layer.Layer<HttpClient.HttpClient> = fetchHttpClient(globalThis.fetch);

const routerNavigator = Navigator.layer((route) =>
  Effect.sync(() => {
    if (Predicate.isTagged(route, "recurrentes") && router.canDismiss()) {
      return router.dismissTo(routeHref(route));
    }

    if (!isAboveTabs(route) && router.canDismiss()) router.dismissAll();

    return router.navigate(routeHref(route));
  })
);

export const nativeApp: Layer.Layer<NativeApp> = developmentBridge.pipe(
  Effect.forkScoped,
  Layer.effectDiscard,
  Layer.provideMerge(appCore),
  Layer.provideMerge(nativeAppleSignIn),
  Layer.provideMerge(nativeProviderSheet),
  Layer.provideMerge(nativeWhatsApp),
  Layer.provideMerge(nativeExternalPage),
  Layer.provideMerge(nativeClipboard),
  Layer.provideMerge(nativeBiometrics),
  Layer.provideMerge(nativeOfferAnswer),
  Layer.provideMerge(nativePhoneFiles),
  Layer.provideMerge(routerNavigator),
  Layer.provide(nativeSecureStorage),
  Layer.provideMerge(httpClient),
  Layer.provide(Layer.succeed(ApiOrigin, apiOrigin)),
  Layer.provide(Layer.succeed(SignsInWithApple, Platform.OS === "ios"))
);
