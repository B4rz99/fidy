import { Effect, Schema } from "effect";
import { expect } from "vitest";
import { connected, tool } from "~/oauth-agents/connection.test-fixture";
import type { OfferJourney } from "~/onboarding/offer-journey.test-fixture";
import { native } from "~/test-support/user-store.test-fixture";
import { ReadableNotice } from "./model.pure";

type Agent = Pick<Effect.Success<ReturnType<typeof connected>>, "call">;

const Listed = Schema.Struct({
  structuredContent: Schema.Struct({
    data: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        notice: Schema.toCodecJson(ReadableNotice),
        seenAt: Schema.NullOr(Schema.String),
      })
    ),
  }),
});

export const listedNotices = Effect.fn(function* ({ call }: Agent) {
  const listed = yield* call(tool("notices.listNotices"));

  return (yield* Schema.decodeUnknownEffect(Listed)(listed)).structuredContent.data;
});

export const listedOf = Effect.fn(function* (agent: Agent, kind: ReadableNotice["_tag"]) {
  return (yield* listedNotices(agent)).filter(({ notice }) => notice._tag === kind);
});

export const markSeen = Effect.fn(function* (
  { call }: Agent,
  notices: ReadonlyArray<Readonly<{ id: string }>>
) {
  const marked = yield* call(
    tool("notices.markNoticesSeen", { payload: { ids: notices.map(({ id }) => id) } })
  );

  expect(marked).toMatchObject({ structuredContent: { data: { marked: notices.length } } });
});

export const readingAgent = Effect.fn(function* ({ fidy: { runtime }, userId }: OfferJourney) {
  const directory = yield* native(() =>
    runtime.unsafeGetDurableObjectStorage("core", "Directory", { name: "directory-v1" })
  );

  const store = yield* native(() =>
    runtime.unsafeGetDurableObjectStorage("core", "UserStore", { name: userId })
  );

  return yield* connected(
    { runtime, directory, exec: (...statement) => store.exec(...statement) },
    userId,
    ["read"]
  );
});
