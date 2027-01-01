import type { PATScope } from "@fidy/server/client";
import { Cause, Context, Deferred, Effect, Exit, Layer, Option, Predicate } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import { runOperationCommand } from "../../src/canonical/operations";
import { canonicalClientFactory } from "../../src/canonical/runtime";
import { type CliFailure, type Credential, isCliFailure } from "../../src/credential/contract";
import { savedLogin } from "../support/pat";

export const failureReason = (exit: Exit.Exit<unknown, unknown>): Option.Option<string> =>
  Exit.isFailure(exit)
    ? Cause.findErrorOption(exit.cause).pipe(
        Option.filter(isCliFailure),
        Option.map((failure) => failure.reason)
      )
    : Option.none();

type Source = Readonly<{
  stream: ReadableStream<unknown>;
  waiting: Deferred.Deferred<void>;
  cancels: () => number;
}>;

export const adapterDetail = "private adapter detail";

export const makeSource = ({
  chunks = [],
  end = "close",
  cancel = (): Promise<void> => Promise.resolve(),
}: Partial<
  Readonly<{
    chunks: ReadonlyArray<unknown>;
    end: "close" | "fail" | "hold";
    cancel: () => Promise<void>;
  }>
>): Source => {
  const pending = [...chunks];
  const waiting = Deferred.makeUnsafe<void>();
  let cancels = 0;

  const stream = new ReadableStream<unknown>(
    {
      pull(controller): void {
        if (pending.length > 0) controller.enqueue(pending.shift());
        else if (end === "close") controller.close();
        else if (end === "fail") controller.error(new Error(adapterDetail));
        else Deferred.doneUnsafe(waiting, Exit.void);
      },
      cancel(): Promise<void> {
        cancels += 1;

        return cancel();
      },
    },
    { highWaterMark: 0 }
  );

  return { stream, waiting, cancels: () => cancels };
};

type SentRequest = Readonly<{
  url: string;
  method: string;
  headers: Headers;
  body: string;
  init: RequestInit;
}>;

type Wire = Readonly<{
  sent: Array<SentRequest>;
  context: Context.Context<HttpClient.HttpClient>;
}>;

export type Reply = () => Response | Promise<Response>;

export const jsonReply =
  ({
    body = { data: [], next: [] },
    status = 200,
    headers = {},
  }: Partial<
    Readonly<{ body: unknown; status: number; headers: Readonly<Record<string, string>> }>
  > = {}): Reply =>
  () =>
    new Response(Predicate.isString(body) ? body : JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json", ...headers },
    });

const fetchContext = FetchHttpClient.layer.pipe(Layer.build, Effect.scoped, Effect.runSync);

export const makeWire = (reply: Reply): Wire => {
  const sent: Array<SentRequest> = [];

  const fetch = Object.assign(
    (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
      sent.push({
        url: Predicate.hasProperty(input, "url") ? input.url : String(input),
        method: init.method ?? "GET",
        headers: new Headers(init.headers),
        body: Predicate.isUint8Array(init.body) ? new TextDecoder().decode(init.body) : "",
        init,
      });

      return Promise.try(reply);
    },
    { preconnect: globalThis.fetch.preconnect }
  );

  return {
    sent,
    context: Context.add(fetchContext, FetchHttpClient.Fetch, fetch),
  };
};

type Cli = Readonly<{
  sent: Wire["sent"];
  reads: Array<string>;
  stdout: () => string;
  stderr: () => string;
  run: (args: ReadonlyArray<string>) => Effect.Effect<Exit.Exit<boolean, CliFailure>>;
}>;

export const makeCli = ({
  reply = jsonReply(),
  scopes = ["read"],
  saved = Option.some(savedLogin({ scopes })),
  input = Effect.succeed("{}"),
  json = true,
}: Partial<
  Readonly<{
    reply: Reply;
    scopes: ReadonlyArray<PATScope>;
    saved: Option.Option<Credential>;
    input: Effect.Effect<string, CliFailure>;
    json: boolean;
  }>
> = {}): Cli => {
  const wire = makeWire(reply);
  const reads: Array<string> = [];
  let stdout = "";
  let stderr = "";

  return {
    sent: wire.sent,
    reads,
    stdout: () => stdout,
    stderr: () => stderr,
    run: (args) =>
      Effect.gen(function* () {
        return yield* runOperationCommand(args, {
          store: { load: Effect.succeed(saved), save: () => Effect.void, clear: Effect.void },
          httpClient: yield* HttpClient.HttpClient,
          clientFactory: canonicalClientFactory,
          readInput: (path) => {
            reads.push(path);

            return input;
          },
          stdout: (text) =>
            Effect.sync(() => {
              stdout += text;
            }),
          stderr: (text) =>
            Effect.sync(() => {
              stderr += text;
            }),
          json,
        });
      }).pipe(Effect.scoped, Effect.exit, Effect.provideContext(wire.context)),
  };
};
