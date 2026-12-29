import { Effect, Match, Option, Schema } from "effect";
import { FileNotPicked, PhoneFiles, PickedFile } from "@/features/upload/contract";

export const PickFile = Schema.TaggedStruct("File", { file: PickedFile });

export const CancelPicking = Schema.TaggedStruct("Cancel", {});

export const DenyCamera = Schema.TaggedStruct("Deny", {});

export const FailPicking = Schema.TaggedStruct("Fail", {});

export const PickAnswer = Schema.Union([PickFile, CancelPicking, DenyCamera, FailPicking]);

export type PickAnswer = typeof PickAnswer.Type;

export const phoneAnswering = (answer: PickAnswer): PhoneFiles["Service"] =>
  PhoneFiles.of({
    pick: () =>
      Match.value(answer).pipe(
        Match.tagsExhaustive({
          File: ({ file }) => Effect.succeedSome(file),
          Cancel: () => Effect.succeed(Option.none<PickedFile>()),
          Deny: () => Effect.fail(FileNotPicked.make({ reason: "CameraDenied" })),
          Fail: () => Effect.fail(FileNotPicked.make({ reason: "Failed" })),
        })
      ),
    openSettings: Effect.void,
  });
