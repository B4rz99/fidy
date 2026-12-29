import { Option } from "effect";
import { expect, it } from "vitest";
import {
  findGmailConfirmation,
  findQuotedSender,
  isGmailConfirmation,
  parseMailbox,
} from "./email-admission.pure";

const marker = "---------- Forwarded message ---------";

const link = "https://mail.google.com/mail/vf-abc";

const quotedInText = (text: string): string =>
  Option.getOrElse(
    findQuotedSender({ text: Option.some(text), html: Option.none() }),
    () => "none"
  );

const quotedInHtml = (html: string, text = "Hola"): string =>
  Option.getOrElse(
    findQuotedSender({ text: Option.some(text), html: Option.some(html) }),
    () => "none"
  );

const confirmationIn = (text: string, html: string): string =>
  findGmailConfirmation({ text: Option.some(text), html: Option.some(html) }).pipe(
    Option.map((url) => url.href),
    Option.getOrElse(() => "none")
  );

const mailboxIn = (value: string): string => Option.getOrElse(parseMailbox(value), () => "none");

it.each([
  "Te lo paso\n\n---------- Mensaje reenviado ---------\nDe: Ana <ana@x.co>\nPara: eva@x.co",
  "Inicio del mensaje reenviado:\r\n\r\nAsunto: Compra\r\nDe: Ana <ana@x.co>",
  "Begin forwarded message:\n\n> From: Ana <ana@x.co>",
  `${"_".repeat(10)}\n*From:* Ana <ana@x.co>\n*Sent:* lunes`,
  "> -----Original Message-----\n> From: ana@x.co",
  "--mensaje original--\nDE: ana@x.co",
  `>> ${marker}  \n>>From :ana@x.co`,
])("finds the original sender of the forward %j", (text) => {
  expect(quotedInText(text)).toBe("ana@x.co");
});

it.each([
  "De: ana@x.co",
  `${marker}\nAsunto: Compra`,
  `De: ana@x.co\n${marker}\nAsunto: Compra`,
  `Mira: ${marker}\nFrom: ana@x.co`,
  `${marker} fin\nFrom: ana@x.co`,
  "-Forwarded message-\nFrom: ana@x.co",
  `${"_".repeat(9)}\nFrom: ana@x.co`,
  `${marker}\nReply-From: ana@x.co`,
  `${marker}\nFrom ana@x.co`,
  `${marker}\nFrom:`,
  `${marker}\nFrom: ana@x.co, eva@x.co`,
])("finds no original sender in %j", (text) => {
  expect(quotedInText(text)).toBe("none");
});

it("takes the first quoted sender of a nested forward", () => {
  expect(quotedInText(`${marker}\nFrom: ana@x.co\n\n${marker}\nFrom: eva@x.co`)).toBe("ana@x.co");
});

it("looks for the sender among the first eight lines with content after the marker", () => {
  const after = (fields: number): string =>
    quotedInText(`${marker}\n${"Campo: valor\n\n> \n".repeat(fields)}From: ana@x.co`);

  expect([after(7), after(8)]).toStrictEqual(["ana@x.co", "none"]);
});

it("trims asterisks and spaces around the sender and keeps those inside it", () => {
  expect(quotedInText(`${marker}\n*From: * * ana*b@x.co * *`)).toBe("ana*b@x.co");
});

it.each([
  `${marker}<br>From: <b class="x">Ana</b> &lt;ana@x.co&gt;<br />Date: hoy`,
  `<div>${marker}</div><p>From: &LT;ana&#64;x.co&GT;</p>hoy`,
  `<li>${marker}</li><blockquote>Date: hoy</blockquote>From: ana&#x40;x.co<BR/>hoy`,
  `<tr><td>${marker}</td></tr>From:&nbsp;&quot;A, B&quot;&nbsp;&lt;ana&#0064;x.co&gt;`,
  `${marker}<br>From: A &amp; B &lt;ana&#x0040;x.co&gt;`,
])("reads the original sender from the HTML part %s", (html) => {
  expect(quotedInHtml(html)).toBe("ana@x.co");
});

it("reads the HTML part only when the plain part has no forward header", () => {
  const html = `${marker}<br>From: eva@x.co`;

  expect(quotedInHtml(html)).toBe("eva@x.co");
  expect(quotedInHtml(html, `${marker}\nFrom: ana@x.co`)).toBe("ana@x.co");
});

it.each([
  ["ana@x.co", "ana@x.co"],
  ["  ana.maria@mail.x.co ", "ana.maria@mail.x.co"],
  ["*a*b@x.co", "*a*b@x.co"],
  ["(nota) ana@x.co (otra \\) nota)", "ana@x.co"],
  ["<ana@x.co>", "ana@x.co"],
  ["Ana María <ana@x.co> (nota)", "ana@x.co"],
  ['"eva@x.co" <ana@x.co>', "ana@x.co"],
  ['"A, B: \\"C\\"; <eva@x.co>" <ana@x.co>', "ana@x.co"],
])("reads the mailbox %s", (value, address) => {
  expect(mailboxIn(value)).toBe(address);
});

it.each([
  "",
  "ana",
  "Ana <ana>",
  "ana@x.co eva@x.co",
  "<ana@x.co> <eva@x.co>",
  "eva@x.co <ana@x.co>",
  "Ana, Eva <ana@x.co>",
  "Ana; <ana@x.co>",
  "Grupo: <ana@x.co>",
  ",ana@x.co",
  "ana@x.co,",
  "(nota ana@x.co",
  '"Ana <ana@x.co>',
  "<ana@x.co",
  "ana@x.co (nota",
  'ana@x.co "hoy',
  ".ana@x.co",
  "ana.@x.co",
  "ana..b@x.co",
  "ana@x..co",
  "ana@x.co.",
  "ana@x.co hoy",
  "<ana@x.co> hoy",
])("refuses '%s' as a single mailbox", (value) => {
  expect(mailboxIn(value)).toBe("none");
});

it.each([
  [link, true],
  ["https://mail-settings.google.com/mail/vf-abc?x=1", true],
  ["http://mail.google.com/mail/vf-abc", false],
  ["https://accounts.google.com/mail/vf-abc", false],
  ["https://mail.google.com.evil.co/mail/vf-abc", false],
  ["https://mail.google.com/mail/u/0", false],
  ["https://mail.google.com/x/mail/vf-abc", false],
  ["https://ana@mail.google.com/mail/vf-abc", false],
  ["https://:clave@mail.google.com/mail/vf-abc", false],
  ["https://mail.google.com:8443/mail/vf-abc", false],
  [`${link}#x`, false],
])("tells whether %s is a Gmail confirmation link: %s", (url, expected) => {
  expect(isGmailConfirmation(new URL(url))).toBe(expected);
});

it.each([
  { text: `Confirma: ${link}\nO copia <${link}>`, html: "", found: link },
  { text: `${link} ${link}d`, html: "", found: "none" },
  { text: `${link}#x`, html: "", found: "none" },
  { text: "Hola", html: "", found: "none" },
  { text: link, html: `${link}d`, found: link },
  {
    text: "Hola",
    html: `<a href="${link}?a=1&amp;b=2">${link}?a=1&b=2</a>`,
    found: `${link}?a=1&b=2`,
  },
])("finds the only distinct confirmation link in $text and $html", ({ text, html, found }) => {
  expect(confirmationIn(text, html)).toBe(found);
});

it.each([
  { attack: "unclosed quotes", sender: '"\\'.repeat(70_000) },
  { attack: "asterisks inside the sender", sender: `a${"*".repeat(240_000)}b` },
  { attack: "spaces before a bare carriage return", sender: `${" ".repeat(240_000)}\rana@x.co\rb` },
])("refuses a sender made of $attack", ({ sender }) => {
  expect(quotedInText(`${marker}\nFrom:${sender}`)).toBe("none");
});

it("finds the original sender above 400,000 unclosed tags", () => {
  expect(quotedInHtml(`${marker}<br>From: ana@x.co<br>${"<".repeat(400_000)}`)).toBe("ana@x.co");
});
