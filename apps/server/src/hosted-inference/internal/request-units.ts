import { Predicate } from "effect";
import type { OpenAiRequest } from "~/hosted-inference/declarations";

const imageTokenCeiling = 8_000;

const byteLength = (text: string): number => new TextEncoder().encode(text).length;

export const openAiRequestUnits = (request: OpenAiRequest): number => {
  const isPhoto = ({ content }: OpenAiRequest["messages"][number]): boolean =>
    content !== null && !Predicate.isString(content);

  const written = request.messages.filter((message) => !isPhoto(message));
  const photos = request.messages.length - written.length;

  return byteLength(JSON.stringify({ ...request, messages: written })) + photos * imageTokenCeiling;
};
