import { Effect, Option, Stream } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import { Atom, AtomRegistry } from "effect/reactivity";
import type { AppState } from "@/commands/catalog";
import { accountAtom } from "@/features/account/model";
import { accountViewAtom } from "@/features/account/presentation";
import { appLockAtom } from "@/features/app-lock/model";
import { assistantAtom } from "@/features/assistant/model";
import { assistantViewAtom } from "@/features/assistant/presentation";
import { authenticationViewAtom } from "@/features/authentication/model";
import { budgetViewAtom } from "@/features/budgets/presentation";
import { budgetEditingAtom, budgetsAtom } from "@/features/budgets/state";
import { dashboardAtom, feedAtom, feedRowsAtom } from "@/features/dashboard/model";
import { needsReviewAtom } from "@/features/needs-review/model";
import { noticesViewAtom } from "@/features/notices/presentation";
import { quickRecordAtom } from "@/features/quick-record/state";
import { correctionsAtom } from "@/features/transactions/correction";
import { historyAtom } from "@/features/transactions/model";
import { historyRowsAtom } from "@/features/transactions/presentation";
import { recurringViewAtom } from "@/features/recurring/presentation";
import { recurringAtom, recurringEditingAtom } from "@/features/recurring/state";
import { uploadAtom } from "@/features/upload/model";
import { WebSessionOwner, sessionAtom } from "@/session/owner";
import type { LocalServer } from "./local-server";

export type Observed = Pick<
  AppState,
  | "session"
  | "authentication"
  | "lock"
  | "dashboard"
  | "quickRecord"
  | "feed"
  | "feedRows"
  | "history"
  | "historyRows"
  | "corrections"
  | "needsReview"
  | "upload"
  | "budgets"
  | "budgetView"
  | "budgetEditing"
  | "recurring"
  | "recurringView"
  | "recurringEditing"
  | "assistant"
  | "assistantView"
  | "noticesView"
  | "account"
  | "accountView"
>;

const observedAtom = Atom.make((get): Observed => ({
  session: get(sessionAtom),
  authentication: get(authenticationViewAtom),
  lock: get(appLockAtom),
  dashboard: get(dashboardAtom),
  quickRecord: get(quickRecordAtom),
  feed: get(feedAtom),
  feedRows: get(feedRowsAtom),
  history: get(historyAtom),
  historyRows: get(historyRowsAtom),
  corrections: get(correctionsAtom),
  needsReview: get(needsReviewAtom),
  upload: get(uploadAtom),
  budgets: get(budgetsAtom),
  budgetView: get(budgetViewAtom),
  budgetEditing: get(budgetEditingAtom),
  recurring: get(recurringAtom),
  recurringView: get(recurringViewAtom),
  recurringEditing: get(recurringEditingAtom),
  assistant: get(assistantAtom),
  assistantView: get(assistantViewAtom),
  noticesView: get(noticesViewAtom),
  account: get(accountAtom),
  accountView: get(accountViewAtom),
}));

export const observedOnce = (
  reached: (state: Observed) => boolean
): Effect.Effect<Observed, never, WebSessionOwner> =>
  WebSessionOwner.pipe(
    Effect.service,
    Effect.flatMap((owner) =>
      owner.registries.pipe(
        Stream.switchMap((registry) =>
          AtomRegistry.toStream(registry, observedAtom).pipe(
            Stream.map(() => registry.get(observedAtom))
          )
        ),
        Stream.filter(reached),
        Stream.runHead
      )
    ),
    Effect.map(Option.getOrThrow)
  );

export const userStatus = Effect.fn(function* (server: Pick<LocalServer, "api">, bearer: string) {
  const client = yield* HttpClient.HttpClient;

  const response = yield* client.execute(
    HttpClientRequest.get(new URL("/user", server.api)).pipe(HttpClientRequest.bearerToken(bearer))
  );

  return response.status;
});
