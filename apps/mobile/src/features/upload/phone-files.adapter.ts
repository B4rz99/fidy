import { maximumStatementBytes } from "@fidy/server/client";
import { Effect, Layer, Option, Predicate } from "effect";
import { getDocumentAsync } from "expo-document-picker";
import { Directory, File, Paths } from "expo-file-system";
import { ImageManipulator, SaveFormat } from "expo-image-manipulator";
import {
  type ImagePickerOptions,
  type ImagePickerResult,
  launchCameraAsync,
  launchImageLibraryAsync,
  requestCameraPermissionsAsync,
} from "expo-image-picker";
import { Linking, Platform } from "react-native";
import { failureDiagnostic } from "@/transport/diagnostics";
import { FileNotPicked, PhoneFiles, type PickedFile } from "./contract";

const isAndroid = Platform.OS === "android";

const typesAndroidReportsForCsv = [
  "application/csv",
  "application/vnd.ms-excel",
  "text/plain",
  "application/octet-stream",
];

const csvAndXlsx = [
  "text/csv",
  "text/comma-separated-values",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
];

const statementTypes = isAndroid ? [...csvAndXlsx, ...typesAndroidReportsForCsv] : csvAndXlsx;

const copyFolders = ["DocumentPicker", "ImagePicker", "ImageManipulator"];

const longestSide = 2000;

const jpegQuality = 0.8;

const onlyPhotos: ImagePickerOptions = { mediaTypes: ["images"] };

const failed = FileNotPicked.make({ reason: "Failed" });

const refusesPermission = Predicate.compose(
  Predicate.hasProperty("code"),
  ({ code }) => code === "ERR_USER_REJECTED_PERMISSIONS"
);

const native = <A>(step: () => Promise<A>): Effect.Effect<A, FileNotPicked> =>
  Effect.tryPromise(step).pipe(
    Effect.tapError((failure) =>
      Effect.logWarning("The phone did not do what a file needed", failureDiagnostic(failure))
    ),
    Effect.mapError(({ cause }) =>
      refusesPermission(cause) ? FileNotPicked.make({ reason: "CameraDenied" }) : failed
    )
  );

const removed = (copy: File | Directory): Effect.Effect<void> =>
  Effect.try(() => {
    if (copy.exists) copy.delete();
  }).pipe(
    Effect.catch((failure) =>
      Effect.logWarning("The copy of a file was not deleted", failureDiagnostic(failure))
    )
  );

const consumed = (uri: string): Effect.Effect<Uint8Array, FileNotPicked> =>
  Effect.acquireUseRelease(
    Effect.sync(() => new File(uri)),
    (file) =>
      file.size > maximumStatementBytes ? Effect.fail(failed) : native(() => file.bytes()),
    removed
  );

const pickStatement = Effect.gen(function* () {
  const { assets } = yield* native(() =>
    getDocumentAsync({ type: statementTypes, copyToCacheDirectory: isAndroid })
  );

  const chosen = Option.fromNullishOr(assets?.[0]);

  if (Option.isNone(chosen)) return Option.none<PickedFile>();

  const { name, uri } = chosen.value;

  return Option.some<PickedFile>({ name, bytes: yield* consumed(uri) });
});

const asJpeg = Effect.fnUntraced(function* (uri: string) {
  const image = yield* native(() =>
    ImageManipulator.manipulate(uri, {
      maxWidth: longestSide,
      maxHeight: longestSide,
    }).renderAsync()
  );

  const saved = yield* native(() =>
    image.saveAsync({ format: SaveFormat.JPEG, compress: jpegQuality })
  );

  return yield* consumed(saved.uri);
});

const pickPhoto = Effect.fnUntraced(function* (launch: () => Promise<ImagePickerResult>) {
  const { assets } = yield* native(launch);
  const chosen = Option.fromNullishOr(assets?.[0]);

  if (Option.isNone(chosen)) return Option.none<PickedFile>();

  const { uri } = chosen.value;
  const bytes = yield* Effect.ensuring(asJpeg(uri), removed(new File(uri)));

  return Option.some<PickedFile>({ name: "recibo.jpg", bytes });
});

const removeLeftCopies = Effect.forEach(
  copyFolders,
  (folder) => removed(new Directory(Paths.cache, folder)),
  { discard: true }
);

const takePhoto = Effect.gen(function* () {
  const { granted } = yield* native(requestCameraPermissionsAsync);

  if (!granted) return yield* FileNotPicked.make({ reason: "CameraDenied" });

  return yield* pickPhoto(() => launchCameraAsync(onlyPhotos));
});

const picks = {
  statement: pickStatement,
  camera: takePhoto,
  photo: pickPhoto(() => launchImageLibraryAsync(onlyPhotos)),
};

export const nativePhoneFiles: Layer.Layer<PhoneFiles> = Layer.merge(
  Layer.effectDiscard(removeLeftCopies),
  Layer.succeed(
    PhoneFiles,
    PhoneFiles.of({
      pick: (source) => picks[source],
      openSettings: Effect.ignore(native(() => Linking.openSettings())),
    })
  )
);
