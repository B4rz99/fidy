import { expect, it } from "@effect/vitest";
import { Option, Schema } from "effect";
import { PendingConsentExchangeId, Sha256Digest } from "~/consent/model.pure";
import { UserId, WhatsAppBusinessPhoneNumberId } from "~/identity/model.pure";
import { WhatsAppProviderMessageId } from "~/provider-evidence/model.pure";
import { decideCaller } from "./decisions.pure";
import {
  CallerContent,
  type CallerFacts,
  type CallerMessage,
  CallerRefusal,
  CallerState,
  CallerStep,
  ConnectCodeLookup,
  ExchangePurpose,
} from "./model.pure";

type Case = readonly [title: string, facts: CallerFacts, step: CallerStep];

const now = Date.parse("2026-03-10T15:00:00Z");

const minuteMs = 60_000;

const sentAt = now - 10 * minuteMs;

const expiresAt = now + 10 * minuteMs;

const codeExpiresAt = now + 5 * minuteMs;

const user = UserId.make("10000000-0000-4000-8000-000000000001");

const webUser = UserId.make("10000000-0000-4000-8000-000000000002");

const exchange = PendingConsentExchangeId.make("10000000-0000-4000-8000-000000000003");

const endpoint = WhatsAppBusinessPhoneNumberId.make("123456789012345");

const invitation = WhatsAppProviderMessageId.make("wamid.invitation");

const sentCode = { user: webUser, code: Sha256Digest.make("a".repeat(64)) };

const heldCode = { user: webUser, code: Sha256Digest.make("b".repeat(64)) };

const freshCode = { ...sentCode, expiresAt: now + 7 * minuteMs };

const signup = ExchangePurpose.Signup();

const connection = ExchangePurpose.Connect({ ...heldCode, expiresAt: codeExpiresAt });

const text = CallerContent.Text();

const other = CallerContent.Other();

const accept = CallerContent.Accept();

const decline = CallerContent.Decline();

const liveCode = CallerContent.Connect({ lookup: ConnectCodeLookup.Live(freshCode) });

const unusableCode = CallerContent.Connect({ lookup: ConnectCodeLookup.Unusable() });

const unverifiedCode = CallerContent.Connect({ lookup: ConnectCodeLookup.Unverified(sentCode) });

const says = (content: CallerContent, overrides: Partial<CallerMessage> = {}): CallerMessage => ({
  content,
  replyTo: Option.none(),
  endpoint,
  occurredAt: now,
  ...overrides,
});

const taps = (overrides: Partial<CallerMessage> = {}): CallerMessage =>
  says(accept, { replyTo: Option.some(invitation), ...overrides });

const invited = (overrides: Partial<Parameters<typeof CallerState.Invited>[0]> = {}): CallerState =>
  CallerState.Invited({
    exchange,
    purpose: signup,
    currentDisclosure: true,
    endpoint,
    expiresAt,
    invitation: Option.some({ outbound: invitation, sentAt }),
    ...overrides,
  });

const connecting = (
  overrides: Partial<Parameters<typeof CallerState.Invited>[0]> = {}
): CallerState => invited({ purpose: connection, ...overrides });

const stranger = CallerState.Stranger();

const member = CallerState.Member({ user });

const confirming = CallerState.Confirming({ user: webUser, exchange, expiresAt: codeExpiresAt });

const facts = (state: CallerState, message: CallerMessage, at = now): CallerFacts => ({
  state,
  message,
  now: at,
});

const freshInvitation = CallerStep.Invite({ purpose: signup, reuse: Option.none() });

const connectionInvitation = CallerStep.Invite({
  purpose: ExchangePurpose.Connect(freshCode),
  reuse: Option.none(),
});

const sameInvitation = (purpose: ExchangePurpose): CallerStep =>
  CallerStep.Invite({ purpose, reuse: Option.some(exchange) });

const accepted = (purpose: ExchangePurpose): CallerStep => CallerStep.Accept({ exchange, purpose });

const declined = (purpose: ExchangePurpose): CallerStep =>
  CallerStep.Decline({ close: exchange, purpose });

const routed = CallerStep.Route({ user });

const ignored = CallerStep.Ignore();

const conflict = CallerStep.Conflict();

const codeRefused = CallerStep.Refuse({
  reply: "code_refused",
  connection: Option.none(),
  close: Option.none(),
});

const phoneMissing = CallerStep.Refuse({
  reply: "phone_missing",
  connection: Option.some(sentCode),
  close: Option.none(),
});

const alreadyConnected = (named: Option.Option<typeof sentCode>): CallerStep =>
  CallerStep.Refuse({ reply: "already_connected", connection: named, close: Option.none() });

const connectionExpired = CallerStep.Refuse({
  reply: "connection_expired",
  connection: Option.none(),
  close: Option.some(exchange),
});

const decides = ([, input, step]: Case): void => {
  expect(decideCaller(input)).toStrictEqual(step);
};

it.each<Case>([
  ["a text", facts(stranger, says(text)), freshInvitation],
  ["«Acepto»", facts(stranger, says(accept)), freshInvitation],
  ["other content", facts(stranger, says(other)), freshInvitation],
  ["a refusal", facts(stranger, says(decline)), ignored],
  ["a live code", facts(stranger, says(liveCode)), connectionInvitation],
  ["an unusable code", facts(stranger, says(unusableCode)), codeRefused],
  ["a code without phone number", facts(stranger, says(unverifiedCode)), phoneMissing],
])("answers an unknown caller who sends %s", (...row) => {
  decides(row);
});

it.each<Case>([
  ["routes a text", facts(member, says(text)), routed],
  ["routes a refusal", facts(member, says(decline)), routed],
  ["routes other content", facts(member, says(other)), routed],
  ["ignores «Acepto»", facts(member, says(accept)), ignored],
  ["refuses a live code", facts(member, says(liveCode)), alreadyConnected(Option.some(sentCode))],
  [
    "refuses a code without phone number",
    facts(member, says(unverifiedCode)),
    alreadyConnected(Option.some(sentCode)),
  ],
  ["refuses an unusable code", facts(member, says(unusableCode)), alreadyConnected(Option.none())],
  ["ignores a User being erased", facts(CallerState.Fenced(), says(text)), ignored],
  [
    "resumes a reserved signup",
    facts(CallerState.Reserved({ user, purpose: signup }), says(text)),
    CallerStep.Resume({ user, purpose: signup }),
  ],
  [
    "resumes a reserved connection",
    facts(CallerState.Reserved({ user: webUser, purpose: connection }), says(text)),
    CallerStep.Resume({ user: webUser, purpose: connection }),
  ],
  [
    "cancels an unfinished signup on a refusal",
    facts(CallerState.Reserved({ user, purpose: signup }), says(decline)),
    CallerStep.Cancel({ user }),
  ],
  [
    "resumes an unfinished connection even on a refusal",
    facts(CallerState.Reserved({ user: webUser, purpose: connection }), says(decline)),
    CallerStep.Resume({ user: webUser, purpose: connection }),
  ],
])("for a caller with a route, %s", (...row) => {
  decides(row);
});

it.each([
  ["signup", signup],
  ["connection", connection],
] as const)("accepts only a timely «Acepto» on the delivered %s invitation", (_, purpose) => {
  const state = invited({ purpose });

  const tapped = (overrides: Partial<CallerMessage>): CallerStep =>
    decideCaller(facts(state, taps(overrides)));

  expect({
    beforeSend: tapped({ occurredAt: sentAt - 1 }),
    atSend: tapped({ occurredAt: sentAt }),
    afterSend: tapped({ occurredAt: sentAt + 1 }),
    beforeExpiry: tapped({ occurredAt: expiresAt - 1 }),
    atExpiry: tapped({ occurredAt: expiresAt }),
    afterExpiry: tapped({ occurredAt: expiresAt + 1 }),
    elsewhere: tapped({ endpoint: WhatsAppBusinessPhoneNumberId.make("987654321012345") }),
  }).toStrictEqual({
    beforeSend: conflict,
    atSend: conflict,
    afterSend: accepted(purpose),
    beforeExpiry: accepted(purpose),
    atExpiry: conflict,
    afterExpiry: conflict,
    elsewhere: conflict,
  });
});

it.each([
  ["signup", signup],
  ["connection", connection],
] as const)("repeats the same %s invitation until it is answered", (_, purpose) => {
  const state = invited({ purpose });
  const anotherMessage = Option.some(WhatsAppProviderMessageId.make("wamid.another"));

  expect({
    text: decideCaller(facts(state, says(text))),
    other: decideCaller(facts(state, says(other))),
    bareAccept: decideCaller(facts(state, says(accept))),
    anotherAccept: decideCaller(facts(state, taps({ replyTo: anotherMessage }))),
    undelivered: decideCaller(facts(invited({ purpose, invitation: Option.none() }), taps())),
  }).toStrictEqual({
    text: sameInvitation(purpose),
    other: sameInvitation(purpose),
    bareAccept: sameInvitation(purpose),
    anotherAccept: sameInvitation(purpose),
    undelivered: sameInvitation(purpose),
  });
});

const outdatedSignup = invited({ currentDisclosure: false });

const late = { occurredAt: expiresAt };

it.each<Case>([
  ["closes on a refusal", facts(invited(), says(decline)), declined(signup)],
  [
    "closes on a refusal before the invitation was delivered",
    facts(invited({ invitation: Option.none() }), says(decline)),
    declined(signup),
  ],
  [
    "closes on a refusal of an outdated disclosure",
    facts(outdatedSignup, says(decline)),
    declined(signup),
  ],
  [
    "closes on a refusal after the expiry",
    facts(invited(), says(decline, late), expiresAt),
    declined(signup),
  ],
  [
    "invites afresh on «Acepto» of an outdated disclosure",
    facts(outdatedSignup, taps()),
    freshInvitation,
  ],
  [
    "invites afresh on «Acepto» at the expiry",
    facts(invited(), taps(late), expiresAt),
    freshInvitation,
  ],
  [
    "invites afresh on «Acepto» after the expiry",
    facts(invited(), taps({ occurredAt: expiresAt + 1 }), expiresAt + 1),
    freshInvitation,
  ],
  [
    "stays live one millisecond before the expiry",
    facts(invited(), says(text), expiresAt - 1),
    sameInvitation(signup),
  ],
  [
    "conflicts at the expiry with a message dated before it",
    facts(invited(), taps({ occurredAt: expiresAt - 1 }), expiresAt),
    conflict,
  ],
  [
    "conflicts after the expiry with a message dated before it",
    facts(invited(), says(text, { occurredAt: expiresAt - 1 }), expiresAt + 1),
    conflict,
  ],
  ["yields to a live code", facts(invited(), says(liveCode)), connectionInvitation],
  [
    "yields to a live code after the expiry",
    facts(invited(), says(liveCode, late), expiresAt),
    connectionInvitation,
  ],
  [
    "refuses an unusable code after the expiry",
    facts(invited(), says(unusableCode, late), expiresAt),
    codeRefused,
  ],
  [
    "refuses a code without phone number after the expiry",
    facts(invited(), says(unverifiedCode, late), expiresAt),
    phoneMissing,
  ],
])("a signup invitation %s", (...row) => {
  decides(row);
});

it("closes a live connection invitation as a connection refusal", () => {
  expect(decideCaller(facts(connecting(), says(decline)))).toStrictEqual(declined(connection));
});

const contents = [
  ["a text", text],
  ["other content", other],
  ["a refusal", decline],
  ["«Acepto»", accept],
] as const;

it.each(contents)("asks a caller who accepted to confirm on the web after %s", (_, content) => {
  const at = (instant: number): CallerStep =>
    decideCaller(facts(confirming, says(content), instant));

  expect([at(codeExpiresAt - 1), at(codeExpiresAt), at(codeExpiresAt + 1)]).toStrictEqual([
    CallerStep.AwaitConfirmation(),
    connectionExpired,
    connectionExpired,
  ]);
});

it.each(contents)("closes a connection invitation that is no longer valid on %s", (_, content) => {
  const message = says(content, { replyTo: Option.some(invitation) });
  const shortExchange = connecting({ expiresAt: codeExpiresAt - minuteMs });

  expect({
    outdated: decideCaller(facts(connecting({ currentDisclosure: false }), message)),
    codeExpired: decideCaller(facts(connecting(), message, codeExpiresAt)),
    codeLongExpired: decideCaller(facts(connecting(), message, codeExpiresAt + 1)),
    exchangeExpired: decideCaller(facts(shortExchange, message, codeExpiresAt - minuteMs)),
    exchangeLongExpired: decideCaller(facts(shortExchange, message, codeExpiresAt - minuteMs + 1)),
  }).toStrictEqual({
    outdated: connectionExpired,
    codeExpired: connectionExpired,
    codeLongExpired: connectionExpired,
    exchangeExpired: connectionExpired,
    exchangeLongExpired: connectionExpired,
  });
});

it.each<Case>([
  [
    "its code expires",
    facts(connecting(), says(text), codeExpiresAt - 1),
    sameInvitation(connection),
  ],
  [
    "its exchange expires",
    facts(connecting({ expiresAt: now + 1 }), says(text)),
    sameInvitation(connection),
  ],
])("keeps a connection invitation live one millisecond before %s", (...row) => {
  decides(row);
});

it.each([
  ["the invitation", connecting()],
  ["the confirmation", confirming],
] as const)("invites again with a fresh live code after %s expired", (_, state) => {
  expect(decideCaller(facts(state, says(liveCode), codeExpiresAt))).toStrictEqual(
    connectionInvitation
  );
});

it("knows only the four refusal replies", () => {
  const known = ["code_refused", "phone_missing", "connection_expired", "already_connected"];
  const isRefusal = Schema.is(CallerRefusal);

  expect([...known, "confirm_on_web"].filter((reply) => isRefusal(reply))).toStrictEqual(known);
});
