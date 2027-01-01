import { Effect, Option, Redacted, Schema } from "effect";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { it } from "@effect/vitest";
import { beforeEach, describe, expect, onTestFinished, vi } from "vitest";
import {
  type DaviplataChallenge,
  openDaviplataChallenge,
} from "@/features/subscription/daviplata-challenge";
import { type DaviplataStage, mountDaviplata } from "@/features/subscription/daviplata-task";
import { createEnrollmentCommand } from "@/features/subscription/enrollment-command";
import {
  DaviplataSetupFailed,
  type Enrollment,
  type EnrollmentGateway,
  type PaymentSubmission,
} from "@/features/subscription/enrollment-gateway";
import {
  isAwaitingPaymentStatus,
  paymentStatusRefreshDelay,
  paymentSubmissionIsTerminal,
} from "@/features/subscription/payment-status";
import type {
  DaviplataProviderChallenge,
  DaviplataProviderOutcome,
} from "@/transport/wompi-daviplata";
import {
  type World,
  attemptId,
  attemptWire,
  bodies,
  cardFields,
  cardToken,
  controlTime,
  daviplataToken,
  elapse,
  enrollmentId,
  hold,
  lifetime,
  lost,
  nequiFields,
  offers,
  openWorld,
  otherAttemptId,
  otherEnrollmentId,
  payer,
  paymentPending,
  prepared,
  preparedWire,
  refusedSubmission,
  reply,
  settle,
  sourceVerifying,
  sourceWire,
  submission,
  submissionFacts,
  unavailable,
  wait,
  weekly,
  wiped,
} from "./checkout-world";
import { showPage, stubBrowserGlobals } from "./browser-globals";
import {
  type EnrollmentInteraction,
  createEnrollmentInteraction,
} from "@/features/subscription/interaction";
import type { SubscriptionOffers } from "@/features/subscription/presentation";
import { type EnrollmentMethod, PriceId } from "@/transport/client";

beforeEach(controlTime);

beforeEach(stubBrowserGlobals);

const abortable = (): AbortController => new AbortController();

const secret = (value = "123456"): Redacted.Redacted<string> => Redacted.make(value);

const uncertain = { status: "uncertain", retrySubmission: false };

const retryable = { status: "uncertain", retrySubmission: true };

const refused = { status: "refused" };

const busy = { status: "busy" };

const submitted = { status: "submitted", submission: submission(paymentPending()) };

const submissionBody = {
  ...submissionFacts(expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4/u)),
  paymentSourceMode: "create",
};

describe("payment status", () => {
  it("is reread after 1 second, after 5 from the fourth read and after 10 from the tenth", () => {
    expect([0, 2, 3, 8, 9, 64].map(paymentStatusRefreshDelay)).toEqual([
      "1 second",
      "1 second",
      "5 seconds",
      "5 seconds",
      "10 seconds",
      "10 seconds",
    ]);
  });

  it.each([
    { name: "a source being verified", wire: sourceVerifying, awaited: true, terminal: false },
    { name: "a pending attempt", wire: paymentPending(), awaited: true, terminal: false },
    {
      name: "a succeeded attempt",
      wire: paymentPending(attemptWire({ status: "succeeded" })),
      awaited: false,
      terminal: true,
    },
    {
      name: "a failed attempt",
      wire: paymentPending(attemptWire({ status: "failed" })),
      awaited: false,
      terminal: true,
    },
    { name: "a refusal", wire: refusedSubmission(), awaited: false, terminal: true },
  ])("of $name is awaited: $awaited, terminal: $terminal", ({ wire, awaited, terminal }) => {
    expect(isAwaitingPaymentStatus(submission(wire))).toBe(awaited);
    expect(paymentSubmissionIsTerminal(submission(wire))).toBe(terminal);
  });
});

describe("enrollment command", () => {
  const openCommand = Effect.sync(() => {
    const registry = AtomRegistry.make();
    onTestFinished(() => registry.dispose());
    const command = createEnrollmentCommand<string, never>();
    registry.mount(command.atom);

    return { command, registry };
  });

  it.effect(
    "runs offered work once and is interrupted when triggered without new work",
    Effect.fnUntraced(function* () {
      const { command, registry } = yield* openCommand;
      const work = vi.fn(() => "done");
      command.offer(Effect.sync(work));
      registry.set(command.atom, undefined);
      yield* settle;
      expect(AsyncResult.value(registry.get(command.atom))).toEqual(Option.some("done"));
      registry.set(command.atom, undefined);
      yield* settle;
      expect(AsyncResult.isInterrupted(registry.get(command.atom))).toBe(true);
      expect(work).toHaveBeenCalledTimes(1);
    })
  );

  it.effect(
    "releases what interrupted work holds and lets replacement work finish",
    Effect.fnUntraced(function* () {
      const { command, registry } = yield* openCommand;
      const release = vi.fn();
      command.offer(Effect.never.pipe(Effect.ensuring(Effect.sync(release))));
      registry.set(command.atom, undefined);
      yield* settle;
      expect(release).not.toHaveBeenCalled();
      registry.set(command.atom, Atom.Interrupt);
      yield* settle;
      expect(release).toHaveBeenCalledTimes(1);
      command.offer(Effect.succeed("replacement"));
      registry.set(command.atom, undefined);
      yield* settle;
      expect(AsyncResult.value(registry.get(command.atom))).toEqual(Option.some("replacement"));
    })
  );
});

describe("DaviPlata challenge", () => {
  const approval: Effect.Effect<DaviplataProviderOutcome> = Effect.sync(() => ({
    status: "approved",
    token: secret(daviplataToken),
  }));

  const crash = Effect.die(new Error("Synthetic provider crash"));

  const openChallenge = Effect.fnUntraced(function* (
    overrides: Partial<DaviplataProviderChallenge>
  ) {
    const { client } = yield* openWorld;
    const lifetimeSignal = abortable();

    const provider = {
      signal: lifetimeSignal.signal,
      confirm: vi.fn(() => approval),
      resend: vi.fn(() => Effect.succeed({ status: "retry-allowed" } as const)),
      retrySubmission: vi.fn(() => approval),
      dispose: vi.fn(),
      ...overrides,
    };

    const submitApproved = vi.fn(() => Promise.resolve(submitted.submission));

    return {
      provider,
      submitApproved,
      challenge: openDaviplataChallenge({ provider, client, submitApproved }),
    };
  });

  it.effect(
    "is uncertain without a retry when the provider crashes during confirmation",
    Effect.fnUntraced(function* () {
      const { challenge, submitApproved } = yield* openChallenge({ confirm: () => crash });
      const otp = secret();
      expect(yield* wait(challenge.confirm(otp))).toEqual(uncertain);
      expect(wiped(otp)).toBe(true);
      expect(submitApproved).not.toHaveBeenCalled();
    })
  );

  it.effect(
    "allows no retry when the provider crashes while asked for the retained approval",
    Effect.fnUntraced(function* () {
      const { challenge, submitApproved } = yield* openChallenge({ retrySubmission: () => crash });
      submitApproved.mockRejectedValueOnce(new Error("Lost submission"));
      expect(yield* wait(challenge.confirm(secret()))).toEqual(uncertain);
      expect(yield* wait(challenge.resend())).toEqual(refused);
      expect(submitApproved).toHaveBeenCalledTimes(1);
    })
  );

  it.effect(
    "retries a failed submission, but not while it is still in flight",
    Effect.fnUntraced(function* () {
      const { challenge, provider, submitApproved } = yield* openChallenge({});
      const lost = Promise.withResolvers<typeof submitted.submission>();
      submitApproved.mockReturnValueOnce(lost.promise);
      const confirmation = challenge.confirm(secret());
      yield* settle;
      expect(yield* wait(challenge.retrySubmission())).toEqual(busy);
      expect(provider.retrySubmission).not.toHaveBeenCalled();
      lost.reject(new Error("Lost submission"));
      expect(yield* wait(confirmation)).toEqual(retryable);
      expect(yield* wait(challenge.retrySubmission())).toEqual(submitted);
      expect(submitApproved).toHaveBeenCalledTimes(2);
    })
  );

  it.effect(
    "submits nothing more once the retry authority has expired",
    Effect.fnUntraced(function* () {
      const { challenge, submitApproved } = yield* openChallenge({
        retrySubmission: vi
          .fn((): typeof approval => Effect.succeed({ status: "refused" }))
          .mockReturnValueOnce(approval),
      });

      submitApproved.mockRejectedValueOnce(new Error("Lost submission"));
      expect(yield* wait(challenge.confirm(secret()))).toEqual(retryable);
      expect(yield* wait(challenge.retrySubmission())).toEqual(uncertain);
      expect(yield* wait(challenge.retrySubmission())).toEqual(refused);
      expect(submitApproved).toHaveBeenCalledTimes(1);
    })
  );

  it.effect(
    "wipes the OTP on use and its own copy on disposal, and refuses the late result",
    Effect.fnUntraced(function* () {
      const confirm = vi.fn((_otp: Redacted.Redacted<string>) => approval);
      const { challenge, submitApproved } = yield* openChallenge({ confirm });
      const late = Promise.withResolvers<typeof submitted.submission>();
      submitApproved.mockReturnValueOnce(late.promise);
      const otp = secret("654321");
      const confirmation = challenge.confirm(otp);
      expect(wiped(otp)).toBe(true);
      yield* settle;
      const owned = confirm.mock.calls[0]?.[0] ?? secret("absent");
      expect(Redacted.value(owned)).toBe("654321");
      challenge.dispose();
      expect(wiped(owned)).toBe(true);
      late.resolve(submitted.submission);
      expect(yield* wait(confirmation)).toEqual(refused);
      expect(yield* wait(challenge.retrySubmission())).toEqual(refused);
    })
  );
});

type DaviplataFields = Readonly<{
  documentNumber: Redacted.Redacted<string>;
  productNumber: Redacted.Redacted<string>;
  signal: AbortSignal;
}>;

const daviplataFields = (signal = new AbortController().signal): DaviplataFields => ({
  documentNumber: secret("1122233"),
  productNumber: secret("3991111111"),
  signal,
});

const fieldsWiped = (fields: DaviplataFields): ReadonlyArray<boolean> => [
  wiped(fields.documentNumber),
  wiped(fields.productNumber),
];

const setupRefused = new DaviplataSetupFailed({ status: "refused" });

type RequestCounts = Record<"tokenized" | "sent" | "confirmed" | "submitted", number>;

const requestCounts = ({ server, provider }: World): RequestCounts => ({
  tokenized: provider.daviplata.mock.calls.length,
  sent: provider.send.mock.calls.length,
  confirmed: provider.confirm.mock.calls.length,
  submitted: server.submit.mock.calls.length,
});

const refusesEverything = Effect.fnUntraced(function* (challenge: DaviplataChallenge) {
  const otp = secret();
  expect(yield* wait(challenge.confirm(otp))).toEqual(refused);
  expect(wiped(otp)).toBe(true);
  expect(yield* wait(challenge.resend())).toEqual(refused);
  expect(yield* wait(challenge.retrySubmission())).toEqual(refused);
});

const reachesNobody = ({ server, provider }: World): void => {
  const requests = [server.submit, ...Object.values(provider)].flatMap((step) =>
    vi.isMockFunction(step) ? step.mock.calls : []
  );

  expect(requests).toEqual([]);
};

describe("enrollment gateway with DaviPlata", () => {
  const openAuthorization = Effect.gen(function* () {
    const world = yield* openWorld;
    const owner = abortable();

    const challenge = yield* wait(
      world.gateway.startDaviplata(
        prepared({ method: "daviplata" }),
        payer,
        daviplataFields(owner.signal)
      )
    );

    return { ...world, world, owner, challenge };
  });

  it.effect.each([
    { name: "of another method", enrollment: prepared({ method: "card" }) },
    {
      name: "that reuses a source",
      enrollment: prepared({ method: "daviplata", paymentSourceMode: "reuse" }),
    },
  ])(
    "refuses to authorize an enrollment $name",
    Effect.fnUntraced(function* ({ enrollment }) {
      const world = yield* openWorld;
      const fields = daviplataFields();
      yield* wait(
        expect(world.gateway.startDaviplata(enrollment, payer, fields)).rejects.toStrictEqual(
          setupRefused
        )
      );
      expect(fieldsWiped(fields)).toEqual([true, true]);
      reachesNobody(world);
      expect(globalThis.sessionStorage).toHaveLength(0);
    })
  );

  it.effect(
    "refuses a direct DaviPlata submission",
    Effect.fnUntraced(function* () {
      const world = yield* openWorld;
      const nequi = nequiFields();
      const enrollment = prepared({ method: "daviplata" });
      yield* wait(expect(world.gateway.submit(enrollment, payer)).rejects.toThrow());
      yield* wait(
        expect(
          world.gateway.submit(enrollment, payer, {
            fields: Option.some(nequi),
            signal: Option.none(),
          })
        ).rejects.toThrow()
      );
      expect(wiped(nequi.phoneNumber)).toBe(true);
      reachesNobody(world);
    })
  );

  it.effect(
    "is busy while an OTP is confirmed and allows a resend after a retryable refusal",
    Effect.fnUntraced(function* () {
      const { challenge, provider, world } = yield* openAuthorization;
      const answer = hold(provider.confirm);
      const confirmation = challenge.confirm(secret());
      yield* settle;
      const second = secret("222222");
      expect(yield* wait(challenge.confirm(second))).toEqual(busy);
      expect(wiped(second)).toBe(true);
      expect(yield* wait(challenge.resend())).toEqual(busy);
      answer(provider.otpAnswer("PENDING"));
      expect(yield* wait(confirmation)).toEqual({ status: "retry-allowed" });
      expect(yield* wait(challenge.retrySubmission())).toEqual(refused);
      expect(yield* wait(challenge.resend())).toEqual({ status: "retry-allowed" });
      expect(requestCounts(world)).toEqual({ tokenized: 1, sent: 2, confirmed: 1, submitted: 0 });
    })
  );

  it.effect(
    "closes the challenge after an ambiguous answer to a confirmation",
    Effect.fnUntraced(function* () {
      const { challenge, provider, world } = yield* openAuthorization;
      provider.confirm.mockImplementationOnce(unavailable);
      expect(yield* wait(challenge.confirm(secret()))).toEqual(uncertain);
      yield* refusesEverything(challenge);
      expect(requestCounts(world)).toEqual({ tokenized: 1, sent: 1, confirmed: 1, submitted: 0 });
    })
  );

  it.effect.each(["completes", "is cancelled"])(
    "accepts no other action while the approved submission is in flight, until it %s",
    Effect.fnUntraced(function* (end) {
      const { challenge, owner, server, world } = yield* openAuthorization;
      const answer = hold(server.submit);
      const confirmation = challenge.confirm(secret());
      yield* settle;
      expect(yield* wait(challenge.retrySubmission())).toEqual(busy);
      const otp = secret("222222");
      expect(yield* wait(challenge.confirm(otp))).toEqual(refused);
      expect(wiped(otp)).toBe(true);
      expect(yield* wait(challenge.resend())).toEqual(refused);

      if (end === "completes") answer(paymentPending());
      else owner.abort();
      expect(yield* wait(confirmation)).toEqual(end === "completes" ? submitted : uncertain);
      expect(yield* wait(challenge.retrySubmission())).toEqual(refused);
      expect(requestCounts(world)).toEqual({ tokenized: 1, sent: 1, confirmed: 1, submitted: 1 });
    })
  );

  it.effect(
    "refuses every action after disposal",
    Effect.fnUntraced(function* () {
      const { challenge, world } = yield* openAuthorization;
      challenge.dispose();
      yield* refusesEverything(challenge);
      expect(requestCounts(world)).toEqual({ tokenized: 1, sent: 1, confirmed: 0, submitted: 0 });
    })
  );

  it.effect(
    "authorizes an enrollment once and nothing after the client is disposed",
    Effect.fnUntraced(function* () {
      const { challenge, client, gateway, world } = yield* openAuthorization;
      const again = daviplataFields();
      yield* wait(
        expect(
          gateway.startDaviplata(prepared({ method: "daviplata" }), payer, again)
        ).rejects.toStrictEqual(setupRefused)
      );
      expect(fieldsWiped(again)).toEqual([true, true]);
      expect(yield* wait(challenge.retrySubmission())).toEqual(refused);
      yield* wait(client.dispose());
      yield* refusesEverything(challenge);
      const late = daviplataFields();
      const other = prepared({ method: "daviplata", enrollmentId: otherEnrollmentId });
      yield* wait(expect(gateway.startDaviplata(other, payer, late)).rejects.toThrow());
      expect(fieldsWiped(late)).toEqual([true, true]);
      expect(requestCounts(world)).toEqual({ tokenized: 1, sent: 1, confirmed: 0, submitted: 0 });
    })
  );

  it.effect(
    "retries a lost submission with the same payment request and token, never the OTP",
    Effect.fnUntraced(function* () {
      const { challenge, server } = yield* openAuthorization;
      server.submit
        .mockImplementationOnce(lost)
        .mockImplementationOnce(() => reply(paymentPending()));
      expect(yield* wait(challenge.confirm(secret("574829")))).toEqual(retryable);
      expect(yield* wait(challenge.retrySubmission())).toEqual(submitted);
      expect(yield* wait(challenge.retrySubmission())).toEqual(refused);
      const [first, second, ...others] = bodies(server.submit);
      expect(first).toEqual({ ...submissionBody, method: "daviplata", daviplataToken });
      expect(second).toEqual(first);
      expect(others).toEqual([]);
    })
  );
});

describe("enrollment gateway with a card", () => {
  const submitCard = (
    { gateway }: World,
    enrollment = prepared(),
    [form, caller]: ReadonlyArray<AbortSignal> = []
  ): Promise<PaymentSubmission> =>
    gateway.submit(enrollment, payer, {
      fields: Option.some({ ...cardFields, signal: Option.fromUndefinedOr(form) }),
      signal: Option.fromUndefinedOr(caller),
    });

  it.effect.each(["caller", "form"])(
    "aborts the provider request when the %s aborts",
    Effect.fnUntraced(function* (aborting) {
      const world = yield* openWorld;
      hold(world.provider.card);
      const [caller, form] = [abortable(), abortable()];
      const request = submitCard(world, prepared(), [form.signal, caller.signal]);
      const rejected = expect(request).rejects.toThrow();
      yield* settle;
      const signal = world.provider.card.mock.lastCall?.[0].signal;
      expect(signal?.aborted).toBe(false);
      (aborting === "caller" ? caller : form).abort();
      yield* wait(rejected);
      expect(signal?.aborted).toBe(true);
      expect(world.server.submit).not.toHaveBeenCalled();
    })
  );

  it.effect(
    "authorizes once while the provider is still answering",
    Effect.fnUntraced(function* () {
      const world = yield* openWorld;
      const answer = hold(world.provider.card);
      world.server.submit.mockImplementation(() => reply(paymentPending()));
      const first = submitCard(world);
      yield* settle;
      yield* wait(expect(submitCard(world)).rejects.toThrow());
      answer(cardToken);
      expect(yield* wait(first)).toEqual(submitted.submission);
      expect(world.provider.card).toHaveBeenCalledTimes(1);
      expect(bodies(world.server.submit)).toEqual([
        { ...submissionBody, method: "card", cardToken: "tok_test_card" },
      ]);
    })
  );

  it.effect.each([
    { name: "submits just before the deadline", elapsed: lifetime - 1, key: {}, submissions: 1 },
    { name: "is discarded at the deadline", elapsed: lifetime, key: {}, submissions: 0 },
    {
      name: "is discarded after the public key changed",
      elapsed: 0,
      key: { wompiPublicKey: "pub_test_rotated" },
      submissions: 0,
    },
  ])(
    "card authorization that returns late $name",
    Effect.fnUntraced(function* ({ elapsed, key, submissions }) {
      const world = yield* openWorld;
      const answer = hold(world.provider.card);
      world.server.submit.mockImplementation(() => reply(paymentPending()));
      const enrollment = prepared({ method: "card" });
      const settled = Promise.allSettled([submitCard(world, enrollment)]);
      yield* elapse(elapsed);
      Object.assign(enrollment, key);
      answer(cardToken);
      const [outcome] = yield* wait(settled);
      expect(outcome.status).toBe(submissions === 1 ? "fulfilled" : "rejected");
      expect(world.server.submit).toHaveBeenCalledTimes(submissions);
    })
  );
});

describe("enrollment gateway with Nequi", () => {
  it.effect(
    "submits one immediate approval and clears the phone once",
    Effect.fnUntraced(function* () {
      const { gateway, server, provider } = yield* openWorld;
      server.submit.mockImplementation(() => reply(sourceVerifying));
      const fields = nequiFields();

      const result = yield* wait(
        gateway.submit(prepared({ method: "nequi" }), payer, {
          fields: Option.some(fields),
          signal: Option.none(),
        })
      );

      expect(result).toEqual(sourceVerifying);
      expect(bodies(provider.nequi)).toEqual([{ phone_number: "3001234567" }]);
      expect(bodies(server.submit)).toEqual([
        { ...submissionBody, method: "nequi", nequiToken: "nequi_test_approved" },
      ]);
      expect(fields.clearPhone).toHaveBeenCalledTimes(1);
      expect(wiped(fields.phoneNumber)).toBe(true);
      expect(fields.onAwaiting).not.toHaveBeenCalled();
    })
  );

  it.effect.each([
    "the authorization is cancelled",
    "storage is unavailable",
    "the email is invalid",
  ])(
    "wipes the phone and reaches nobody when %s",
    Effect.fnUntraced(function* (reason) {
      const world = yield* openWorld;
      const cancelled = reason === "the authorization is cancelled";
      const fields = nequiFields(cancelled ? AbortSignal.abort() : undefined);

      if (reason === "storage is unavailable") {
        vi.spyOn(globalThis.sessionStorage, "setItem").mockImplementation(() => {
          throw new Error("Synthetic storage refusal");
        });
      }

      const email = reason === "the email is invalid" ? "payer@localhost" : payer;

      yield* wait(
        expect(
          Promise.resolve().then(() =>
            world.gateway.submit(prepared({ method: "nequi" }), email, {
              fields: Option.some(fields),
              signal: Option.none(),
            })
          )
        ).rejects.toThrow()
      );
      expect(wiped(fields.phoneNumber)).toBe(true);
      expect(fields.clearPhone).toHaveBeenCalledTimes(1);
      reachesNobody(world);
    })
  );
});

describe("DaviPlata task", () => {
  const openTask = Effect.gen(function* () {
    const world = yield* openWorld;
    const stages: Array<DaviplataStage> = [];
    const locks: Array<boolean> = [];
    const onSubmitted = vi.fn();
    const onUncertain = vi.fn();

    const task = mountDaviplata({
      enrollment: prepared({ method: "daviplata" }),
      start: world.gateway.startDaviplata,
      publish: (stage) => stages.push(stage),
      lock: (locked) => locks.push(locked),
      onSubmitted,
      onUncertain,
    });

    onTestFinished(task.mount());

    const begin = (): DaviplataFields => {
      const fields = daviplataFields();
      task.begin({
        ...fields,
        email: " Payer@Example.com ",
        decisions: { endUserPolicy: true, personalData: true },
      });

      return fields;
    };

    return { ...world, world, stages, locks, onSubmitted, onUncertain, task, begin };
  });

  type OpenTask = Effect.Success<typeof openTask>;

  const ignoresActions = Effect.fnUntraced(function* ({ task, stages, world }: OpenTask) {
    const [published, requests] = [[...stages], requestCounts(world)];
    const otp = secret("999999");
    task.confirm(otp);
    task.resend();
    task.retry();
    expect(task.cancel()).toBe(false);
    yield* settle;
    expect(wiped(otp)).toBe(true);
    expect(stages).toEqual(published);
    expect(requestCounts(world)).toEqual(requests);
  });

  const confirmOtp = Effect.fnUntraced(function* (open: OpenTask) {
    open.begin();
    yield* settle;
    open.task.confirm(secret());
    yield* settle;
  });

  const beginSubmission = Effect.fnUntraced(function* (open: OpenTask) {
    const answer = hold(open.server.submit);
    yield* confirmOtp(open);
    expect(open.server.submit).toHaveBeenCalledTimes(1);

    return answer;
  });

  const endsUncertain = Effect.fnUntraced(function* (
    open: OpenTask,
    answer: ReturnType<typeof hold>
  ) {
    expect(open.stages).toEqual(["sending", "otp", "confirming", "uncertain"]);
    answer(paymentPending());
    yield* ignoresActions(open);
    expect(open.locks.at(-1)).toBe(true);
    expect(open.onUncertain).toHaveBeenCalledTimes(1);
    expect(open.onSubmitted).not.toHaveBeenCalled();
  });

  it.effect(
    "stays locked and uncertain when cancelled during an approved submission",
    Effect.fnUntraced(function* () {
      const open = yield* openTask;
      const answer = yield* beginSubmission(open);
      expect(open.task.cancel()).toBe(true);
      yield* endsUncertain(open, answer);
    })
  );

  it.effect(
    "becomes uncertain when the deadline passes during an approved submission",
    Effect.fnUntraced(function* () {
      const open = yield* openTask;
      const answer = yield* beginSubmission(open);
      yield* elapse(lifetime - 1);
      expect(open.stages.at(-1)).toBe("confirming");
      yield* elapse(1);
      yield* endsUncertain(open, answer);
    })
  );

  it.effect(
    "refuses an idle challenge at the deadline and unlocks the selection",
    Effect.fnUntraced(function* () {
      const open = yield* openTask;
      open.begin();
      yield* settle;
      yield* elapse(lifetime - 1);
      expect([open.stages.at(-1), open.locks.at(-1)]).toEqual(["otp", true]);
      yield* elapse(1);
      expect(open.stages).toEqual(["sending", "otp", "refused"]);
      yield* ignoresActions(open);
      expect(open.locks.at(-1)).toBe(false);
      expect(open.onUncertain).not.toHaveBeenCalled();
    })
  );

  it.effect.each([
    { answer: "approved", end: [], locked: true, submissions: 1, reports: 0 },
    { answer: "declined", end: ["refused"], locked: false, submissions: 0, reports: 0 },
    { answer: "lost", end: ["uncertain"], locked: true, submissions: 0, reports: 1 },
  ])(
    "reports a confirmation that is $answer",
    Effect.fnUntraced(function* ({ answer, end, locked, submissions, reports }) {
      const open = yield* openTask;
      const { provider, server, onSubmitted, onUncertain } = open;
      server.submit.mockImplementation(() => reply(paymentPending()));

      if (answer === "lost") provider.confirm.mockImplementationOnce(lost);

      if (answer === "declined") {
        provider.confirm.mockImplementationOnce(() => reply(provider.otpAnswer("DECLINED")));
      }

      yield* confirmOtp(open);
      expect(open.stages).toEqual(["sending", "otp", "confirming", ...end]);
      expect(open.locks.at(-1)).toBe(locked);
      expect(onSubmitted.mock.calls).toEqual(
        Array.from({ length: submissions }, () => [payer, submitted.submission])
      );
      expect(onUncertain).toHaveBeenCalledTimes(reports);
    })
  );

  it.effect.each([
    { step: "daviplata", requests: { tokenized: 1, sent: 0, confirmed: 0, submitted: 0 } },
    { step: "send", requests: { tokenized: 1, sent: 1, confirmed: 0, submitted: 0 } },
  ] as const)(
    "becomes uncertain at the deadline while $step is unanswered",
    Effect.fnUntraced(function* (setup) {
      const open = yield* openTask;
      hold(open.provider[setup.step]);
      const first = open.begin();
      yield* settle;
      yield* elapse(lifetime - 1);
      expect(open.stages).toEqual(["sending"]);
      yield* elapse(1);
      const later = open.begin();
      yield* ignoresActions(open);
      expect(open.stages).toEqual(["sending", "uncertain"]);
      expect([...fieldsWiped(first), ...fieldsWiped(later)]).toEqual([true, true, true, true]);
      expect(open.locks.at(-1)).toBe(true);
      expect(open.onUncertain).toHaveBeenCalledTimes(1);
      expect(requestCounts(open.world)).toEqual(setup.requests);
    })
  );
});

const [weeklyOffer, monthlyOffer, yearlyOffer] = offers;

type Checkout = World &
  Readonly<{
    view: () => EnrollmentInteraction;
    lock: (locked: boolean) => void;
    unmount: () => void;
  }>;

const openCheckout = Effect.fnUntraced(function* (
  replace: (gateway: EnrollmentGateway) => Partial<EnrollmentGateway> = () => ({})
) {
  const world = yield* openWorld;
  const registry = AtomRegistry.make();
  onTestFinished(() => registry.dispose());
  const authorizationLock = Atom.make(false);
  const gateway = { ...world.gateway, ...replace(world.gateway) };

  const atom = createEnrollmentInteraction({
    gateway: Option.some(gateway),
    offers,
    authorizationLock,
  });

  registry.mount(atom);
  const view = (): EnrollmentInteraction => registry.get(atom);
  const unmount = view().mount();
  yield* settle;

  return {
    ...world,
    view,
    unmount,
    lock: (locked: boolean): void => registry.set(authorizationLock, locked),
  };
});

const prepareCheckout = Effect.fnUntraced(function* (
  { server, view }: Checkout,
  method: EnrollmentMethod = "card"
) {
  server.prepare.mockImplementation(() => reply(preparedWire({ method })));
  view().selectPrice(weeklyOffer.id);
  view().selectMethod(method);
  view().continueToPayment();
  yield* settle;
  expect(view().enrollment).toMatchObject(Option.some({ value: { status: "prepared", method } }));
});

const submitCard = Effect.fnUntraced(function* ({ view }: Checkout) {
  view().submit(payer, cardFields);
  yield* settle;
});

const awaitPayment = Effect.fnUntraced(function* (checkout: Checkout) {
  checkout.server.submit.mockImplementationOnce(() => reply(paymentPending()));
  yield* prepareCheckout(checkout);
  yield* submitCard(checkout);
});

const loseAcknowledgment = Effect.fnUntraced(function* (checkout: Checkout) {
  checkout.server.submit.mockImplementationOnce(unavailable);
  yield* prepareCheckout(checkout);
  yield* submitCard(checkout);
  expect(standing(checkout)).toEqual({ uncertain: true, locked: true });
});

const refresh = Effect.fnUntraced(function* ({ view }: Checkout) {
  view().refresh();
  yield* settle;
});

type Standing = Readonly<{ uncertain: boolean; locked: boolean }>;

const standing = ({ view }: Checkout): Standing => ({
  uncertain: view().needsRecovery,
  locked: view().disabled,
});

type Shown = Option.Option<Enrollment | PaymentSubmission>;

const shown = ({ view }: Checkout): Shown =>
  view().enrollment.pipe(Option.map(({ value }) => value));

const attempt = (...input: Parameters<typeof attemptWire>): Shown =>
  Option.some(submission(paymentPending(attemptWire(...input))));

const paymentRequestOf = (body: unknown): string =>
  Schema.decodeUnknownSync(Schema.Struct({ paymentRequestId: Schema.String }))(body)
    .paymentRequestId;

describe("choosing and preparing", () => {
  it.effect(
    "prepares once, submits once and locks the selection while the payment is awaited",
    Effect.fnUntraced(function* () {
      const checkout = yield* openCheckout();
      const { view, server, provider } = checkout;
      view().continueToPayment();
      expect(view()).toMatchObject({ canContinue: false, checkout: false });
      view().selectPrice(weeklyOffer.id);
      const preparation = hold(server.prepare);
      const { continueToPayment } = view();
      continueToPayment();
      continueToPayment();
      view().continueToPayment();
      view().selectMethod("nequi");
      yield* settle;
      expect(view()).toMatchObject({ method: "card", busy: true, disabled: true });
      expect(bodies(server.prepare)).toEqual([{ priceId: weekly.id, method: "card" }]);
      preparation(preparedWire());
      yield* settle;
      const answer = hold(server.submit);
      const { submit } = view();
      submit(payer, cardFields);
      submit(payer, cardFields);
      view().submit(payer, cardFields);
      yield* settle;
      answer(paymentPending());
      yield* settle;
      view().selectPrice(monthlyOffer.id);
      view().selectMethod("nequi");
      expect(view().changeSelection()).toBe(false);
      expect(view()).toMatchObject({ disabled: true, busy: false, checkout: true, method: "card" });
      expect(view().selectedId).toEqual(Option.some(weeklyOffer.id));
      expect(shown(checkout)).toEqual(attempt());
      expect(provider.card).toHaveBeenCalledTimes(1);
      expect(server.submit).toHaveBeenCalledTimes(1);
    })
  );

  it.effect(
    "replaces the failed source only when the User continues after a DaviPlata lock",
    Effect.fnUntraced(function* () {
      const checkout = yield* openCheckout();
      const { view, server, lock } = checkout;
      yield* prepareCheckout(checkout, "daviplata");
      lock(true);
      view().selectMethod("nequi");
      view().selectPrice(monthlyOffer.id);
      expect(view().changeSelection()).toBe(false);
      expect(view()).toMatchObject({ method: "daviplata", disabled: true });
      expect(view().selectedId).toEqual(Option.some(weeklyOffer.id));
      lock(false);
      server.prepare.mockClear();
      view().selectMethod("nequi");
      yield* settle;
      expect(view()).toMatchObject({ method: "nequi", disabled: false });
      expect(server.prepare).not.toHaveBeenCalled();
      view().continueToPayment();
      yield* settle;
      expect(bodies(server.prepare)).toEqual([
        { priceId: weekly.id, method: "nequi", replaceFailedSource: true },
      ]);
    })
  );

  it.effect(
    "aborts a preparation on unmount and ignores its late result after a remount",
    Effect.fnUntraced(function* () {
      const { view, server, unmount } = yield* openCheckout();
      view().selectPrice(weeklyOffer.id);
      const preparation = hold(server.prepare);
      view().continueToPayment();
      yield* settle;
      const signal = server.prepare.mock.lastCall?.[0].signal;
      expect(signal?.aborted).toBe(false);
      unmount();
      yield* settle;
      expect(signal?.aborted).toBe(true);
      view().mount();
      preparation(preparedWire());
      yield* settle;
      expect(view()).toMatchObject({ busy: false, failed: false, enrollment: Option.none() });
    })
  );

  const withoutWeekly: SubscriptionOffers = [
    { ...weeklyOffer, id: PriceId.make("20000000-0000-4000-8000-000000000004") },
    monthlyOffer,
    yearlyOffer,
  ];

  it.effect(
    "neither selects nor prepares a Price that is not, or no longer, offered",
    Effect.fnUntraced(function* () {
      const { view, server } = yield* openCheckout();

      const tryToPrepare = Effect.suspend(() => {
        view().continueToPayment();
        view().prepare();

        return settle;
      });

      view().selectPrice(PriceId.make("20000000-0000-4000-8000-000000000009"));
      expect(view().selectedId).toEqual(Option.none());
      yield* tryToPrepare;
      view().selectPrice(weeklyOffer.id);
      view().updateOffers(withoutWeekly);
      yield* tryToPrepare;
      expect(server.prepare).not.toHaveBeenCalled();
    })
  );

  it.effect.each([
    { status: "prepared", wire: preparedWire() },
    { status: "available", wire: sourceWire("available") },
  ])(
    "keeps the reviewed Price of a $status source when offers change",
    Effect.fnUntraced(function* ({ wire }) {
      const { view, server, lock } = yield* openCheckout();
      server.prepare.mockImplementation(() => reply(wire));
      view().selectPrice(weeklyOffer.id);
      view().continueToPayment();
      yield* settle;
      view().updateOffers(withoutWeekly);
      lock(true);
      lock(false);
      view().continueToPayment();
      view().prepare();
      yield* settle;
      expect(view().checkoutPrice).toEqual(Option.some(weeklyOffer));
      expect(server.prepare).toHaveBeenCalledTimes(1);
    })
  );

  it.effect(
    "ignores a submit action retained from an earlier preparation",
    Effect.fnUntraced(function* () {
      const checkout = yield* openCheckout();
      const { view, provider, server } = checkout;
      yield* prepareCheckout(checkout);
      const retained = view().submit;
      view().prepare();
      yield* settle;
      retained(payer, cardFields);
      yield* settle;
      expect(view()).toMatchObject({ busy: false, failed: false });
      expect(provider.card).not.toHaveBeenCalled();
      server.submit.mockImplementation(() => reply(paymentPending()));
      yield* submitCard(checkout);
      expect(server.submit).toHaveBeenCalledTimes(1);
    })
  );
});

describe("submitting", () => {
  it.effect.each([
    { reason: "the email is invalid", email: "payer@localhost", elapsed: 0 },
    { reason: "the enrollment expired", email: payer, elapsed: lifetime },
  ])(
    "submits nothing and keeps the selection free when $reason",
    Effect.fnUntraced(function* ({ email, elapsed }) {
      const checkout = yield* openCheckout();
      const { view, provider, server } = checkout;
      yield* prepareCheckout(checkout);
      yield* elapse(elapsed);
      view().submit(email, cardFields);
      yield* settle;
      expect(view()).toMatchObject({ failed: true, busy: false });
      expect(standing(checkout)).toEqual({ uncertain: false, locked: false });
      expect(provider.card).not.toHaveBeenCalled();
      expect(server.submit).not.toHaveBeenCalled();
      expect(view().changeSelection()).toBe(true);
      expect(view().checkout).toBe(false);
    })
  );

  it.effect(
    "still submits just before the enrollment expires",
    Effect.fnUntraced(function* () {
      const checkout = yield* openCheckout();
      checkout.server.submit.mockImplementation(() => reply(paymentPending()));
      yield* prepareCheckout(checkout);
      yield* elapse(lifetime - 1);
      yield* submitCard(checkout);
      expect(shown(checkout)).toEqual(attempt());
    })
  );

  const prepareNequi = (checkout: Checkout): Effect.Effect<void> =>
    prepareCheckout(checkout, "nequi");

  it.effect.each([
    {
      reason: "the email is invalid",
      email: "payer@localhost",
      arrange: prepareNequi,
      running: 0,
    },
    {
      reason: "the enrollment expired",
      email: payer,
      arrange: (checkout: Checkout): Effect.Effect<void> =>
        prepareNequi(checkout).pipe(Effect.andThen(elapse(lifetime))),
      running: 0,
    },
    {
      reason: "another action is running",
      email: payer,
      arrange: Effect.fnUntraced(function* (checkout: Checkout) {
        yield* prepareNequi(checkout);
        hold(checkout.provider.nequi);
        checkout.view().submit(payer, nequiFields());
        yield* settle;
      }),
      running: 1,
    },
    {
      reason: "the view was disposed",
      email: payer,
      arrange: (checkout: Checkout): Effect.Effect<void> =>
        prepareNequi(checkout).pipe(Effect.andThen(Effect.sync(checkout.unmount))),
      running: 0,
    },
    {
      reason: "nothing was prepared",
      email: payer,
      arrange: (): Effect.Effect<void> => Effect.void,
      running: 0,
    },
  ])(
    "clears a rejected Nequi phone once when $reason",
    Effect.fnUntraced(function* ({ email, arrange, running }) {
      const checkout = yield* openCheckout();
      yield* arrange(checkout);
      const fields = nequiFields();
      checkout.view().submit(email, fields);
      yield* settle;
      expect(fields.clearPhone).toHaveBeenCalledTimes(1);
      expect(wiped(fields.phoneNumber)).toBe(true);
      expect(checkout.provider.nequi).toHaveBeenCalledTimes(running);
      expect(checkout.server.submit).not.toHaveBeenCalled();
    })
  );

  it.effect(
    "takes a DaviPlata submission only for the prepared DaviPlata enrollment",
    Effect.fnUntraced(function* () {
      const pending = submission(paymentPending());
      const card = yield* openCheckout();
      yield* prepareCheckout(card);
      card.view().submittedDaviplata(payer, pending);
      yield* settle;
      expect(shown(card)).toMatchObject(Option.some({ status: "prepared" }));
      expect(standing(card).locked).toBe(false);
      yield* prepareCheckout(card, "daviplata");
      const other = { ...sourceVerifying, enrollmentId: otherEnrollmentId };
      card.view().submittedDaviplata(payer, submission(other));
      yield* settle;
      expect(shown(card)).toMatchObject(Option.some({ status: "prepared" }));
      card.view().submittedDaviplata(payer, pending);
      yield* settle;
      expect(shown(card)).toEqual(Option.some(pending));
    })
  );
});

describe("recovering an uncertain result", () => {
  it.effect(
    "stays locked through inconclusive reads and is released when the enrollment expired",
    Effect.fnUntraced(function* () {
      const checkout = yield* openCheckout();
      const { view, server, provider } = checkout;
      yield* loseAcknowledgment(checkout);

      const holdsStill = Effect.fnUntraced(function* () {
        view().submit(payer, cardFields);
        view().selectMethod("nequi");
        yield* settle;
        expect(view().method).toBe("card");
        expect(standing(checkout)).toEqual({ uncertain: true, locked: true });
      });

      yield* holdsStill();
      server.status.mockImplementationOnce(unavailable);
      yield* refresh(checkout);
      yield* holdsStill();
      server.status.mockImplementationOnce(() => reply(preparedWire()));
      yield* refresh(checkout);
      yield* holdsStill();
      server.status.mockImplementationOnce(() => reply(sourceWire("expired")));
      yield* refresh(checkout);
      expect(standing(checkout)).toEqual({ uncertain: false, locked: false });
      expect(shown(checkout)).toMatchObject(Option.some({ status: "expired" }));
      expect(server.status).toHaveBeenCalledTimes(3);
      expect(server.submit).toHaveBeenCalledTimes(1);
      expect(provider.card).toHaveBeenCalledTimes(1);
    })
  );

  it.effect.each(["available", "verifying"] as const)(
    "resumes the original payment request when the enrollment is %s",
    Effect.fnUntraced(function* (status) {
      const checkout = yield* openCheckout();
      const { server, provider } = checkout;
      yield* loseAcknowledgment(checkout);
      server.status.mockImplementation(() => reply(sourceWire(status)));
      server.submit.mockImplementationOnce(unavailable);
      yield* refresh(checkout);
      expect(standing(checkout)).toEqual({ uncertain: true, locked: true });
      server.submit.mockImplementationOnce(() => reply(paymentPending()));
      yield* refresh(checkout);
      expect(standing(checkout)).toEqual({ uncertain: false, locked: true });
      expect(shown(checkout)).toEqual(attempt());
      const [original, ...recoveries] = bodies(server.submit);
      const facts = submissionFacts(paymentRequestOf(original));
      const source = { paymentSourceMode: "create", method: "card", cardToken: "tok_test_card" };
      expect(original).toEqual({ ...facts, ...source });
      const recovery = { ...facts, paymentSourceMode: "reuse" };
      expect(recoveries).toEqual([recovery, recovery]);
      server.billingAttempt.mockImplementation(() => reply(attemptWire({ status: "succeeded" })));
      yield* elapse(1_000);
      expect(server.billingAttempt.mock.calls.map(([call]) => call.path)).toEqual([
        `/web/subscription/billing-attempts/${attemptId}`,
      ]);
      expect(shown(checkout)).toEqual(attempt({ status: "succeeded" }));
      expect(provider.card).toHaveBeenCalledTimes(1);
    })
  );

  it.effect(
    "stays uncertain without a retained continuation of the same enrollment",
    Effect.fnUntraced(function* () {
      const checkout = yield* openCheckout();
      const { server } = checkout;
      yield* loseAcknowledgment(checkout);
      server.status.mockImplementation(() => reply(sourceWire("available")));
      server.submit.mockImplementationOnce(() => reply(refusedSubmission(otherEnrollmentId)));
      yield* refresh(checkout);
      expect(standing(checkout)).toEqual({ uncertain: true, locked: true });
      expect(server.submit).toHaveBeenCalledTimes(2);
      globalThis.sessionStorage.clear();
      yield* refresh(checkout);
      expect(standing(checkout)).toEqual({ uncertain: true, locked: true });
      expect(server.submit).toHaveBeenCalledTimes(2);
    })
  );

  it.effect(
    "keeps an available source locked while no continuation is known",
    Effect.fnUntraced(function* () {
      const checkout = yield* openCheckout();
      const { view, server } = checkout;
      const available = (): Promise<Response> => reply(sourceWire("available"));
      server.prepare.mockImplementation(available);
      server.status.mockImplementation(available);
      view().selectPrice(weeklyOffer.id);
      view().continueToPayment();
      yield* settle;
      expect(standing(checkout).locked).toBe(true);
      yield* refresh(checkout);
      expect(standing(checkout).locked).toBe(true);
      expect(shown(checkout)).toMatchObject(Option.some({ status: "available" }));
      expect(server.status).toHaveBeenCalledTimes(1);
      expect(server.submit).not.toHaveBeenCalled();
    })
  );

  it.effect(
    "keeps the uncertainty of the DaviPlata form while the enrollment is prepared",
    Effect.fnUntraced(function* () {
      const checkout = yield* openCheckout();
      const { view, server } = checkout;
      yield* prepareCheckout(checkout, "daviplata");
      view().uncertainDaviplata();
      expect(standing(checkout)).toEqual({ uncertain: true, locked: true });
      server.status.mockImplementation(() => reply(preparedWire({ method: "daviplata" })));
      yield* refresh(checkout);
      expect(standing(checkout)).toEqual({ uncertain: true, locked: true });
      expect(server.status).toHaveBeenCalledTimes(1);
      expect(server.submit).not.toHaveBeenCalled();
    })
  );
});

describe("observing a payment", () => {
  it.effect(
    "does not read while the page is hidden, and reads once when it becomes visible",
    Effect.fnUntraced(function* () {
      const checkout = yield* openCheckout();
      const { server, unmount } = checkout;
      server.billingAttempt.mockImplementation(() => reply(attemptWire()));
      yield* awaitPayment(checkout);
      showPage("hidden");
      yield* elapse(60_000);
      expect(server.billingAttempt).not.toHaveBeenCalled();
      showPage("visible");
      yield* settle;
      expect(server.billingAttempt).toHaveBeenCalledTimes(1);
      yield* elapse(999);
      expect(server.billingAttempt).toHaveBeenCalledTimes(1);
      yield* elapse(1);
      expect(server.billingAttempt).toHaveBeenCalledTimes(2);
      unmount();
      yield* elapse(60_000);
      showPage("hidden");
      showPage("visible");
      yield* settle;
      expect(server.billingAttempt).toHaveBeenCalledTimes(2);
    })
  );

  it.effect(
    "ignores another enrollment and is released by a refusal of its own",
    Effect.fnUntraced(function* () {
      const checkout = yield* openCheckout();
      const { server } = checkout;
      server.submit
        .mockImplementationOnce(() => reply(sourceVerifying))
        .mockImplementationOnce(() => reply(refusedSubmission(otherEnrollmentId)))
        .mockImplementationOnce(() => reply(refusedSubmission()));
      yield* prepareCheckout(checkout);
      yield* submitCard(checkout);
      yield* elapse(1_000);
      expect(shown(checkout)).toEqual(Option.some(submission(sourceVerifying)));
      expect(standing(checkout).locked).toBe(true);
      yield* elapse(1_000);
      expect(shown(checkout)).toEqual(Option.some(submission(refusedSubmission())));
      expect(standing(checkout).locked).toBe(false);
      expect(bodies(server.submit)).toMatchObject([
        { enrollmentId, paymentSourceMode: "create" },
        { enrollmentId, paymentSourceMode: "reuse" },
        { enrollmentId, paymentSourceMode: "reuse" },
      ]);
    })
  );

  it.effect(
    "settles a known billing attempt only with that attempt",
    Effect.fnUntraced(function* () {
      const another = submission(
        paymentPending(attemptWire({ status: "succeeded", id: otherAttemptId }))
      );

      const answers = [
        another,
        submission(refusedSubmission()),
        submission(sourceVerifying),
        another,
        submission(paymentPending(attemptWire({ status: "succeeded" }))),
      ];

      const observed: Array<string> = [];

      const checkout = yield* openCheckout(() => ({
        observeBillingAttempt: (enrollment, billingAttemptId): Promise<PaymentSubmission> => {
          observed.push(`${enrollment} ${billingAttemptId}`);

          return Promise.resolve(answers.shift() ?? submission(sourceVerifying));
        },
      }));

      yield* awaitPayment(checkout);
      yield* elapse(1_000);
      yield* elapse(1_000);
      yield* elapse(1_000);
      yield* refresh(checkout);
      expect(shown(checkout)).toEqual(attempt());
      expect(standing(checkout).locked).toBe(true);
      yield* refresh(checkout);
      expect(shown(checkout)).toEqual(attempt({ status: "succeeded" }));
      expect(observed).toEqual(Array.from({ length: 5 }, () => `${enrollmentId} ${attemptId}`));
    })
  );

  it.effect(
    "stops automatic reads after 65 and then reads only on an explicit check",
    Effect.fnUntraced(function* () {
      const checkout = yield* openCheckout();
      const { view, server } = checkout;
      server.billingAttempt.mockImplementation(() => reply(attemptWire()));
      yield* awaitPayment(checkout);

      const passTime = (steps: number): Effect.Effect<void> =>
        elapse(10_000).pipe(Effect.repeat({ times: steps - 1 }), Effect.asVoid);

      yield* passTime(10);
      yield* refresh(checkout);
      expect(server.billingAttempt).toHaveBeenCalledTimes(11);
      yield* passTime(54);
      expect(server.billingAttempt).toHaveBeenCalledTimes(65);
      expect(view().awaitingObservation).toBe(false);
      yield* passTime(5);
      expect(server.billingAttempt).toHaveBeenCalledTimes(66);
      expect(view().awaitingObservation).toBe(true);
      yield* refresh(checkout);
      expect(server.billingAttempt).toHaveBeenCalledTimes(67);
      showPage("hidden");
      showPage("visible");
      yield* passTime(5);
      expect(server.billingAttempt).toHaveBeenCalledTimes(67);
      expect(view()).toMatchObject({ awaitingObservation: true, disabled: true });
    })
  );
});
