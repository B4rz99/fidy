import { Clock, DateTime, Effect } from "effect";
import { type Fidy, keyValueStorage, openFidy } from "~/onboarding/in-process-fidy.test-fixture";
import {
  ConnectionProviderFixture as RemoteBank,
  UserStore,
} from "~/test-support/connection-worker.test-fixture";
import {
  alice,
  grantProcessingForJourney,
  makeNativeTransactionJourney,
} from "~/test-support/financial-user-store.test-fixture";
import { InProcessNamespace } from "~/test-support/in-process-objects.test-fixture";

const minuteMs = 60_000;

const admissionMs = 600_000;

class Bank extends RemoteBank {
  constructor(...[state, environment]: ConstructorParameters<typeof RemoteBank>) {
    super(keyValueStorage(state), environment);
  }
}

const consentProfile = (now: number): string =>
  JSON.stringify({
    contract: "bancolombia-sandbox-consent-2026-10-27",
    userId: alice.user,
    admission: {
      startsAt: DateTime.formatIso(DateTime.makeUnsafe(now - minuteMs)),
      expiresAt: DateTime.formatIso(DateTime.makeUnsafe(now + admissionMs)),
    },
    financialId: "",
    accountOwner: { SchemeName: "CC", Identification: "fixture" },
    intent: {
      permissions: ["ReadAccountsBasic", "ReadTransactionsDetail"],
      historyPolicy: "bank-default",
      expiryPolicy: "bank-default",
    },
  });

export const openConnections = Effect.fn(function* () {
  const banks = new InProcessNamespace(Bank, () => ({}));

  const fidy: Fidy = yield* openFidy({
    UserStore,
    userSchema: "migrated",
    bindings: {
      CONNECTION_FIXTURE: banks,
      BANCOLOMBIA_SANDBOX_CONSENT_PROFILE: consentProfile(yield* Clock.currentTimeMillis),
    },
  });

  const journey = yield* makeNativeTransactionJourney(
    undefined,
    Effect.succeed(() => Effect.succeed(fidy.runtime))
  );

  yield* grantProcessingForJourney(journey);

  return { ...fidy, journey, bank: banks.getByName("provider") };
});
