import { Option } from "effect";
import { expect, it } from "vitest";
import {
  EmailAdmission,
  claimEmailAuthentication,
  decideEmailAdmission,
  emailForwardingSetupSteps,
  gmailForwardingFilterCriteria,
  gmailForwardingFilterRevision,
} from "./decisions.pure";
import { type AuthenticatableSender, googleForwardingSender, supportedSenders } from "./model.pure";

const [bbva] = supportedSenders;

const link = "https://mail.google.com/mail/vf-abc";

const forwardOf = (...senders: ReadonlyArray<string>): string =>
  ["---------- Mensaje reenviado ---------", ...senders.map((sender) => `De: ${sender}`)].join(
    "\n"
  );

const decide = (
  text: string,
  parts: Partial<Parameters<typeof decideEmailAdmission>[0]> = {}
): EmailAdmission =>
  decideEmailAdmission({
    text: Option.some(text),
    html: Option.none(),
    authenticated: Option.none(),
    ...parts,
  });

it("admits an authenticated bank email as an Automatic forward, whatever it quotes", () => {
  expect(
    decide(forwardOf("ana@x.co"), { authenticated: Option.some<AuthenticatableSender>(bbva) })
  ).toStrictEqual(EmailAdmission.AutomaticForward({ sender: bbva }));
});

it("takes Google's forwarding email as a Gmail verification only when it holds a link", () => {
  const authenticated = Option.some<AuthenticatableSender>(googleForwardingSender);

  expect(decide(`Confirma: ${link}`, { authenticated })).toStrictEqual(
    EmailAdmission.GmailForwardingVerification({ confirmation: new URL(link) })
  );
  expect(decide(forwardOf(bbva), { authenticated })).toStrictEqual(EmailAdmission.Refused());
});

it.each(supportedSenders)("admits a Manual forward of %s in its canonical spelling", (sender) => {
  const expected = EmailAdmission.ManualForward({ sender });

  expect(decide(forwardOf(`Banco <${sender.toUpperCase()}>`))).toStrictEqual(expected);
  expect(
    decide("Hola", {
      html: Option.some(forwardOf(sender.toLowerCase()).replaceAll("\n", "<br>")),
    })
  ).toStrictEqual(expected);
});

it.each([
  { text: forwardOf("ana@x.co", bbva), expected: "UnsupportedManualForward" },
  { text: `De: ${bbva}`, expected: "Refused" },
  { text: forwardOf(), expected: "Refused" },
  { text: forwardOf(`${bbva}, ana@x.co`), expected: "Refused" },
  { text: `Mira ${link}`, expected: "Refused" },
])("decides the unauthenticated email $text as $expected", ({ text, expected }) => {
  expect(decide(text)._tag).toBe(expected);
});

const claim = (from: string, domain: string, now = 19_999): ReadonlyArray<string> =>
  claimEmailAuthentication({
    raw: new TextEncoder().encode(
      `From: ${from}\r\nDKIM-Signature: v=1; a=rsa-sha256; d=${domain}; s=s1; h=from; x=20; bh=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=; b=AQID\r\n\r\nHola`
    ),
    now,
  }).pipe(
    Option.map(({ sender, verifications }) => [
      sender,
      ...verifications.map((item) => item.domain),
    ]),
    Option.getOrElse(() => [])
  );

it.each([
  { from: "BBVA <bbva@BBVANET.com.co>", domain: "bbvanet.com.co", claimed: bbva },
  { from: `"ana@x.co" <${bbva}>`, domain: "bbvanet.com.co", claimed: bbva },
  { from: "Forwarding-NoReply@google.com", domain: "google.com", claimed: googleForwardingSender },
])("claims $claimed for a signed email from $from", ({ from, domain, claimed }) => {
  expect(claim(from, domain)).toStrictEqual([claimed, domain]);
});

it.each([
  { why: "another domain signs", from: bbva, domain: "x.co", now: 19_999 },
  { why: "the signature expired", from: bbva, domain: "bbvanet.com.co", now: 20_000 },
  { why: "the sender is not supported", from: "ana@x.co", domain: "x.co", now: 19_999 },
  {
    why: "From names two mailboxes",
    from: `${bbva}, ana@bbvanet.com.co`,
    domain: "bbvanet.com.co",
    now: 19_999,
  },
  {
    why: "the display name holds a bare address",
    from: `ana@x.co <${bbva}>`,
    domain: "bbvanet.com.co",
    now: 19_999,
  },
])("claims no sender when $why", ({ from, domain, now }) => {
  expect(claim(from, domain, now)).toStrictEqual([]);
});

it("derives the Gmail filter criteria and revision from the supported senders", () => {
  expect(gmailForwardingFilterCriteria).toBe(
    "from:(BBVA@bbvanet.com.co OR DAVIbankInforma@davibank.com OR noreply@rappicard.co)"
  );
  expect(gmailForwardingFilterCriteria).toBe(`from:(${supportedSenders.join(" OR ")})`);
  expect(gmailForwardingFilterRevision).toMatch(/^senders-[0-9a-f]{8}$/u);
  expect(emailForwardingSetupSteps.map((step) => step.id)).toEqual([
    "add-forwarding-address",
    "await-verification",
    "create-filter",
  ]);
  expect(emailForwardingSetupSteps[2].instruction).toContain("Reenviarlo a");
});
