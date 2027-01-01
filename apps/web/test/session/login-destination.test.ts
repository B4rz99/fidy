import { expect, it } from "vitest";
import { destinationAfterLogin } from "@/session/login-destination";

const id = "20000000-0000-4000-8000-000000000001";

it.each([
  [{ cliCode: "BCDF-GHJK" }, "/connect/cli?cliCode=BCDF-GHJK"],
  [{ oauthRequest: id }, `/oauth/review/${id}`],
  [{ connectionAttempt: id }, `/connections/continue?attempt=${id}`],
  [{ resume: "pat" }, "/settings/access?resume=pat"],
  [{ resume: "account" }, "/settings/account"],
  [{ resume: "access" }, "/settings/access"],
])("continues a login for %j where it was interrupted", (search, destination) => {
  expect(destinationAfterLogin(search)).toBe(destination);
});

it.each([
  [undefined],
  [{}],
  [{ redirect: "https://attacker.example" }],
  [{ returnTo: "//attacker.example/app" }],
  [{ resume: "billing" }],
  [{ cliCode: "BCDF-GHJK/../../settings" }],
  [{ oauthRequest: "../settings/account" }],
  [{ connectionAttempt: "not-an-attempt" }],
  [{ oauthOperation: id }],
  [{ handoff: id }],
])("opens the Dashboard after a login for %j", (search) => {
  expect(destinationAfterLogin(search)).toBe("/app/dashboard");
});
