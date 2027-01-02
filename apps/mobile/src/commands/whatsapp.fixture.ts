import { StartedBrowserLoginPairing, browserLoginApprovalUrl } from "@fidy/server/client";
import { Deferred, Effect, Option, Schema } from "effect";
import { WhatsApp } from "@/features/authentication/contract";
import { failureDiagnostic } from "@/transport/diagnostics";
import { type FixtureName, LoginApproval, dismissedIdentity } from "./login-approval.fixture";
import { OpenedPage } from "./opened-page.fixture";

const decodeCode = Schema.decodeUnknownOption(StartedBrowserLoginPairing.fields.publicCode);

const approvedCode = (url: string): ReturnType<typeof decodeCode> => {
  const message = new URL(url).searchParams.get("text") ?? "";

  return Option.filter(
    decodeCode(message.split(" ").at(-1)),
    (publicCode) => url === browserLoginApprovalUrl(publicCode)
  );
};

export const withWhatsAppOf = Effect.fn("withWhatsAppOf")(function* (
  identity: FixtureName,
  logIn: (whatsapp: WhatsApp["Service"]) => Effect.Effect<void>
) {
  const approval = yield* LoginApproval;
  const pages = yield* OpenedPage;
  const unanswered = yield* Deferred.make<void>();

  const whatsapp = WhatsApp.of({
    open: (url) =>
      pages.record(url).pipe(
        Effect.andThen(
          Option.match(identity === dismissedIdentity ? Option.none() : approvedCode(url), {
            onNone: () => Deferred.succeed(unanswered, undefined),
            onSome: (publicCode) =>
              approval
                .approve(publicCode, identity)
                .pipe(
                  Effect.catch((cause) =>
                    Effect.logWarning(
                      "The fixture WhatsApp message was not approved",
                      failureDiagnostic(cause)
                    ).pipe(Effect.andThen(Deferred.succeed(unanswered, undefined)))
                  )
                ),
          })
        ),
        Effect.asVoid
      ),
  });

  yield* Effect.raceFirst(logIn(whatsapp), Deferred.await(unanswered));
});
