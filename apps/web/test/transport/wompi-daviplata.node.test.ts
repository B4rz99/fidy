import {
  DaviplataAuthorizationFailed,
  type DaviplataProviderChallenge,
  type DaviplataProviderOutcome,
  startDaviplataWithWompi,
} from "@/transport/wompi-daviplata";
import { it } from "@effect/vitest";
import { Effect, Exit, Fiber, Redacted, Result, type Scope } from "effect";
import { TestClock } from "effect/testing";
import { type Mock, afterEach, expect, vi } from "vitest";

type Answer = (signal: AbortSignal) => Promise<Response>;

type Request = Readonly<{ url: string; bearer: string; init: RequestInit }>;

const tokenId = "daviplata_test_token1";

const foreignTokenId = "daviplata_test_token2";

const sendUrl = "https://sandbox.wompi.co/v1/daviplata/otp/send";

const confirmUrl = "https://sandbox.wompi.co/v1/daviplata/otp/confirm";

const sandboxService = "https://api-sandbox.wompi.co/v1/webhook_events/daviplata_response/sandbox";

const sandboxPolicy = { sendUrl: sandboxService, confirmUrl: sandboxService };

const sandboxSendUrl = `${sandboxService}?token=${tokenId}&operation=RESEND_OTP`;

const sandboxConfirmUrl = `${sandboxService}?token=${tokenId}&operation=VALIDATE_OTP_API`;

const sandboxUrls = { sendUrl: sandboxSendUrl, confirmUrl: sandboxConfirmUrl };

const failed = (
  status: DaviplataAuthorizationFailed["status"]
): Exit.Exit<never, DaviplataAuthorizationFailed> =>
  Exit.fail(new DaviplataAuthorizationFailed({ status }));

const unsettled = <A>(): Promise<A> => Promise.withResolvers<A>().promise;

const isWiped = (secret: Redacted.Redacted<string>): boolean =>
  Result.isFailure(Result.try(() => Redacted.value(secret)));

const disclosed = (
  outcome: DaviplataProviderOutcome
): Readonly<{ status: string }> | Readonly<{ status: string; token: string }> =>
  "token" in outcome ? { ...outcome, token: Redacted.value(outcome.token) } : outcome;

const startText = ({
  id = tokenId,
  send = sendUrl,
  confirm = confirmUrl,
}: Partial<Readonly<{ id: string; send: string; confirm: string }>> = {}): string =>
  JSON.stringify({
    data: {
      id,
      status: "PENDING",
      url_services: { token: "start-bearer", code_otp_send: send, code_otp_validate: confirm },
    },
  });

const started =
  (fields: Parameters<typeof startText>[0] = {}): Answer =>
  () =>
    Promise.resolve(new Response(startText(fields)));

const attempts = {
  currentSendCode: 0,
  limitSendCode: 9,
  currentValidateCode: 0,
  limitValidateCode: 9,
};

const otpReply =
  (status: "PENDING" | "APPROVED" | "DECLINED", bearer: string, id = tokenId): Answer =>
  () => {
    const subscription = { PK: id, status };
    const authorization = { access_token: bearer };

    return Promise.resolve(Response.json({ data: { subscription, authorization, attempts } }));
  };

const lost: Answer = () => Promise.reject(new Error("connection lost"));

const sent = [started(), otpReply("PENDING", "send-bearer")];

type NativeBody = Readonly<{
  answer: Answer;
  cancel: Mock<() => Promise<void>>;
  reading: Promise<void>;
}>;

const nativeBody = (text = "", headers: HeadersInit = {}): NativeBody => {
  const reading = Promise.withResolvers<void>();
  const cancel = vi.fn(unsettled<void>);

  const pull = (controller: ReadableStreamDefaultController<Uint8Array>): Promise<void> => {
    if (text !== "") controller.enqueue(new TextEncoder().encode(text));
    reading.resolve();

    return unsettled();
  };

  const stream = new ReadableStream<Uint8Array>({ pull, cancel }, { highWaterMark: 0 });
  const answer: Answer = () => Promise.resolve(new Response(stream, { headers }));

  return { answer, cancel, reading: reading.promise };
};

type Authorization = Readonly<{
  requests: Array<Request>;
  bearers: () => ReadonlyArray<string>;
  aborted: () => ReadonlyArray<boolean>;
  numbersWiped: () => boolean;
  start: Effect.Effect<DaviplataProviderChallenge, DaviplataAuthorizationFailed, Scope.Scope>;
}>;

const daviplata = (
  answers: ReadonlyArray<Answer>,
  { policy = { sendUrl, confirmUrl }, expiresAt = 60_000 } = {}
): Authorization => {
  const requests: Array<Request> = [];
  const signals: Array<AbortSignal> = [];

  const documentNumber = Redacted.make("1020304050");
  const productNumber = Redacted.make("3001234567");

  const start = startDaviplataWithWompi({
    publicKey: "pub_test_key",
    policy,
    fields: { documentNumber, productNumber },
    signal: new AbortController().signal,
    expiresAt,
    fetchImplementation: (url, { signal, headers, ...init } = {}): Promise<Response> => {
      const current = signal ?? new AbortController().signal;
      const { authorization = "", ...others } = Object.fromEntries(new Headers(headers));
      signals.push(current);

      const count = requests.push({
        url: String(url),
        bearer: authorization.replace("Bearer ", ""),
        init: { ...init, headers: others },
      });

      return (answers[count - 1] ?? lost)(current);
    },
  });

  return {
    requests,
    bearers: () => requests.map(({ bearer }) => bearer),
    aborted: () => signals.map(({ aborted }) => aborted),
    numbersWiped: () => isWiped(documentNumber) && isWiped(productNumber),
    start: Effect.acquireRelease(start, (challenge) => Effect.sync(challenge.dispose)),
  };
};

const code = (): Redacted.Redacted<string> => Redacted.make("123456");

const confirming = (
  challenge: DaviplataProviderChallenge,
  otp = code()
): Effect.Effect<ReturnType<typeof disclosed>> => Effect.map(challenge.confirm(otp), disclosed);

const statuses = (
  actions: ReadonlyArray<Effect.Effect<Readonly<{ status: string }>>>
): Effect.Effect<ReadonlyArray<string>> =>
  Effect.forEach(actions, (action) => Effect.map(action, ({ status }) => status));

const expectRevoked = (challenge: DaviplataProviderChallenge): Effect.Effect<void> =>
  Effect.gen(function* () {
    const otp = code();

    expect(challenge.signal.aborted).toBe(true);
    const later = [confirming(challenge, otp), challenge.resend(), challenge.retrySubmission()];

    expect(yield* statuses(later)).toStrictEqual(["refused", "refused", "refused"]);
    expect(isWiped(otp)).toBe(true);
  });

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const usualPolicy = { sendUrl, confirmUrl };

it.effect.each([
  { service: "the OTP service", policy: usualPolicy, urls: usualPolicy },
  { service: "the Sandbox service endpoint", policy: sandboxPolicy, urls: sandboxUrls },
])("authorizes through $service in three requests with one-use bearers", ({ policy, urls }) =>
  Effect.gen(function* () {
    const digest = vi.spyOn(globalThis.crypto.subtle, "digest");

    const { requests, start, numbersWiped } = daviplata(
      [
        started({ send: urls.sendUrl, confirm: urls.confirmUrl }),
        otpReply("PENDING", "send-bearer"),
        otpReply("APPROVED", "confirm-bearer"),
      ],
      { policy }
    );

    const challenge = yield* start;
    const otp = code();

    expect(yield* confirming(challenge, otp)).toStrictEqual({ status: "approved", token: tokenId });

    const init = {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "omit",
      redirect: "error",
      cache: "no-store",
      referrerPolicy: "no-referrer",
    };

    expect(requests).toStrictEqual([
      {
        url: "https://sandbox.wompi.co/v1/tokens/daviplata",
        bearer: "pub_test_key",
        init: {
          ...init,
          body: `{"type_document":"CC","number_document":"1020304050","product_number":"3001234567"}`,
        },
      },
      { url: urls.sendUrl, bearer: "start-bearer", init },
      { url: urls.confirmUrl, bearer: "send-bearer", init: { ...init, body: `{"code":"123456"}` } },
    ]);
    expect([numbersWiped(), isWiped(otp)]).toStrictEqual([true, true]);

    const hashed = digest.mock.calls.map(([algorithm, bytes]) => [
      algorithm,
      new Uint8Array(ArrayBuffer.isView(bytes) ? bytes.buffer : bytes).some((byte) => byte !== 0),
    ]);

    expect(hashed).toStrictEqual(Array.from({ length: 3 }, () => ["SHA-256", false]));
  })
);

it.effect("offers only the approved token again until it is disposed", () =>
  Effect.gen(function* () {
    const authorization = daviplata([...sent, otpReply("APPROVED", "confirm-bearer")]);
    const challenge = yield* authorization.start;

    expect(yield* challenge.retrySubmission()).toStrictEqual({ status: "refused" });

    const approved = yield* challenge.confirm(code());
    const otp = code();

    const later = [confirming(challenge, otp), challenge.resend()];

    expect(yield* statuses(later)).toStrictEqual(["refused", "refused"]);
    expect(isWiped(otp)).toBe(true);
    expect(disclosed(yield* challenge.retrySubmission())).toStrictEqual({
      status: "approved",
      token: tokenId,
    });
    expect(authorization.requests).toHaveLength(3);

    challenge.dispose();

    expect("token" in approved && isWiped(approved.token)).toBe(true);
    yield* expectRevoked(challenge);
  })
);

it.effect.each([
  { reply: "PENDING for another token", answer: otpReply("PENDING", "foreign", foreignTokenId) },
  { reply: "APPROVED for another token", answer: otpReply("APPROVED", "foreign", foreignTokenId) },
  { reply: "the bearer of the first reply", answer: otpReply("PENDING", "start-bearer") },
  { reply: "the bearer it just used", answer: otpReply("PENDING", "send-bearer") },
  { reply: "a lost connection", answer: lost },
])("revokes the authorization when a confirm is answered with $reply", ({ answer }) =>
  Effect.gen(function* () {
    const authorization = daviplata([...sent, answer]);
    const challenge = yield* authorization.start;
    const otp = code();

    expect(yield* confirming(challenge, otp)).toStrictEqual({ status: "uncertain" });
    expect(isWiped(otp)).toBe(true);
    yield* expectRevoked(challenge);
    expect(authorization.bearers()).toStrictEqual(["pub_test_key", "start-bearer", "send-bearer"]);
    expect(authorization.aborted()).toStrictEqual([true, true, true]);
  })
);

const sendAnswered = (
  status: Parameters<typeof otpReply>[0],
  id = tokenId
): ReadonlyArray<Answer> => [started(), otpReply(status, "foreign", id)];

type Status = DaviplataAuthorizationFailed["status"];

type Options = Parameters<typeof daviplata>[1];

type FailedStart = readonly [string, Status, number, ReadonlyArray<Answer>, Options];

const sendingTo = (url: string): Options => ({ policy: { sendUrl: url, confirmUrl } });

const sandboxLinks: ReadonlyArray<FailedStart> = [
  ["a look-alike host", sandboxSendUrl.replace("wompi.co", "wompi.co.example")] as const,
  ["another path", sandboxSendUrl.replace("/sandbox?", "/sandbox/other?")] as const,
  ["another token", sandboxSendUrl.replace(tokenId, foreignTokenId)] as const,
  ["the other operation", sandboxConfirmUrl] as const,
  ["a second token", `${sandboxSendUrl}&token=${foreignTokenId}`] as const,
  ["a fragment", `${sandboxSendUrl}#otp`] as const,
  ["credentials", sandboxSendUrl.replace("https://", "https://user:secret@")] as const,
].map(([link, send]) => {
  const answers = [started({ send, confirm: sandboxConfirmUrl })];

  return [`a Sandbox link with ${link}`, "uncertain", 1, answers, { policy: sandboxPolicy }];
});

it.effect.each<FailedStart>([
  ["a policy on another origin", "refused", 0, sent, sendingTo("https://otp.wompi.co/v1/otp")],
  ["a policy with a query", "refused", 0, sent, sendingTo(`${sendUrl}?step=1`)],
  ["a policy without TLS", "refused", 0, sent, sendingTo("http://sandbox.wompi.co/v1/otp")],
  ["an expiry already reached", "refused", 0, sent, { expiresAt: 0 }],
  ["a lost first request", "uncertain", 1, [lost], {}],
  ["a production token", "uncertain", 1, [started({ id: "daviplata_prod_token1" })], {}],
  ["a link to another origin", "uncertain", 1, [started({ send: "https://otp.wompi.co/v1" })], {}],
  ["a link with a longer path", "uncertain", 1, [started({ send: `${sendUrl}/again` })], {}],
  ["a link with a query", "uncertain", 1, [started({ send: `${sendUrl}?step=1` })], {}],
  ...sandboxLinks,
  ["an OTP send already APPROVED", "uncertain", 2, sendAnswered("APPROVED"), {}],
  ["an OTP send DECLINED", "refused", 2, sendAnswered("DECLINED"), {}],
  ["a foreign PENDING token", "uncertain", 2, sendAnswered("PENDING", foreignTokenId), {}],
  ["a foreign APPROVED token", "uncertain", 2, sendAnswered("APPROVED", foreignTokenId), {}],
])("does not start with %s, which ends %s", ([, status, requests, answers, options]) =>
  Effect.gen(function* () {
    const authorization = daviplata(answers, options);

    expect(yield* Effect.exit(authorization.start)).toStrictEqual(failed(status));
    expect(authorization.bearers()).toHaveLength(requests);
    expect(authorization.aborted()).toStrictEqual(Array.from({ length: requests }, () => true));
    expect(authorization.numbersWiped()).toBe(true);
  })
);

it.effect("cancels a first reply over 16,384 bytes that declares less", () =>
  Effect.gen(function* () {
    const body = nativeBody(startText().padEnd(16_385, " "), { "content-length": "2" });
    const authorization = daviplata([body.answer, otpReply("PENDING", "send-bearer")]);

    expect(yield* Effect.exit(authorization.start)).toStrictEqual(failed("uncertain"));
    expect(authorization.requests).toHaveLength(1);
    expect(body.cancel).toHaveBeenCalledTimes(1);
  })
);

it.effect("sends nothing more when a bearer cannot be hashed or it is disposed meanwhile", () =>
  Effect.gen(function* () {
    const authorization = daviplata([...sent, otpReply("APPROVED", "confirm-bearer")]);
    const challenge = yield* authorization.start;
    const hashing = Promise.withResolvers<void>();
    vi.spyOn(globalThis.crypto.subtle, "digest").mockImplementation(() => {
      hashing.resolve();

      return unsettled();
    });
    const otp = code();
    const confirm = yield* Effect.forkChild(confirming(challenge, otp));
    yield* Effect.tryPromise(() => hashing.promise);
    challenge.dispose();

    expect(yield* Fiber.join(confirm)).toStrictEqual({ status: "uncertain" });
    expect(isWiped(otp)).toBe(true);
    expect(authorization.requests).toHaveLength(2);

    vi.stubGlobal("crypto", {});
    const unhashed = daviplata(sent);

    expect(yield* Effect.exit(unhashed.start)).toStrictEqual(failed("uncertain"));
    expect(unhashed.requests).toHaveLength(1);
  })
);

it.effect("is busy for a resend and another confirm while a confirm is in flight", () =>
  Effect.gen(function* () {
    const asked = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<Response>();

    const authorization = daviplata([
      ...sent,
      (): Promise<Response> => {
        asked.resolve();

        return reply.promise;
      },
    ]);

    const challenge = yield* authorization.start;
    const confirm = yield* Effect.forkChild(confirming(challenge));
    yield* Effect.tryPromise(() => asked.promise);
    const second = code();

    const overlapping = [challenge.resend(), confirming(challenge, second)];

    expect(yield* statuses(overlapping)).toStrictEqual(["busy", "busy"]);
    expect(isWiped(second)).toBe(true);

    reply.resolve(yield* Effect.tryPromise(otpReply("APPROVED", "confirm-bearer")));

    expect(yield* Fiber.join(confirm)).toStrictEqual({ status: "approved", token: tokenId });
    expect(authorization.requests).toHaveLength(3);
  })
);

it.effect("rotates the bearer through one resend and two confirms and refuses more", () =>
  Effect.gen(function* () {
    const authorization = daviplata([
      ...sent,
      otpReply("PENDING", "confirm-bearer"),
      otpReply("PENDING", "resend-bearer"),
      otpReply("PENDING", "last-bearer"),
    ]);

    const challenge = yield* authorization.start;

    const outcomes = yield* statuses([
      confirming(challenge),
      challenge.resend(),
      challenge.resend(),
      confirming(challenge),
      confirming(challenge),
    ]);

    const [allowed, refused] = ["retry-allowed", "refused"];
    const rotated = ["send-bearer", "confirm-bearer", "resend-bearer"];

    expect(outcomes).toStrictEqual([allowed, allowed, refused, allowed, refused]);
    expect(authorization.bearers().slice(2)).toStrictEqual(rotated);
  })
);

it.effect.each([
  { end: "it is disposed", disposed: true },
  { end: "its own expiry", disposed: false },
])("cancels a confirm's body read when $end ends it", ({ disposed }) =>
  Effect.gen(function* () {
    const body = nativeBody();
    const authorization = daviplata([...sent, body.answer]);
    const challenge = yield* authorization.start;
    yield* TestClock.adjust("50 seconds");
    const otp = code();
    const confirm = yield* Effect.forkChild(confirming(challenge, otp));
    yield* Effect.tryPromise(() => body.reading);
    yield* TestClock.adjust("9999 millis");

    expect(confirm.pollUnsafe()).toBeUndefined();
    expect(body.cancel).not.toHaveBeenCalled();

    if (disposed) challenge.dispose();
    else yield* TestClock.adjust("1 millis");

    expect(yield* Fiber.join(confirm)).toStrictEqual({ status: "uncertain" });
    expect(body.cancel).toHaveBeenCalledTimes(1);
    expect(isWiped(otp)).toBe(true);
    yield* expectRevoked(challenge);
    expect(authorization.requests).toHaveLength(3);
  })
);
