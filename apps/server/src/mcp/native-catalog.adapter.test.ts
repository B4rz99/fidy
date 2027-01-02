import { expect, it } from "vitest";
import { OperationAccessCaller, OperationAccessDecision } from "~/canonical-policy/declarations";
import { decideOperationAccess } from "~/canonical-policy/operations";
import { nativeMcpCatalog } from "./mcp";

const published = {
  budgets: "createBudget deleteBudget getBudget getBudgetStatus listBudgets updateBudget",
  categories:
    "createKeywordRule deleteKeywordRule listCategories listKeywordRules updateKeywordRule",
  connections: "connectInstitution getConnection listAccounts listConnections listInstitutions",
  dashboard:
    "applyDashboardEdit getDashboard getDashboardView initializeDashboard listDashboardCatalog",
  ingestion:
    "abandonStatementSubmission applyReviewEdit enableEmailForwarding getEmailForwarding getReviewItem getReviewWorkspace getStatementSubmission listNeedsReviewItems resolveNeedsReviewItem skipNeedsReviewItem",
  insights:
    "dismissInsight getRecurringDigestReport getReminderSchedule listPendingInsights markInsightDelivered markInsightRead updateReminderSchedule",
  memory: "forget recall remember revise",
  notices: "listNotices markNoticesSeen",
  onboarding: "getOnboarding",
  operations: "executeAtomicBatch",
  quota: "getQuota",
  recurring: "listRecurringSeries",
  recurringPlans: "applyRecurringEdit getRecurringWorkspace",
  subscription: "cancelSubscription getSubscriptionStatus getUpgradeUrl listSubscriptionOffers",
  transactions:
    "createTransaction deleteTransaction getTransaction linkTransactions listSourceAttestations listTransactions searchTransactions summarizeTransactions unlinkTransactions updateTransaction updateTransactions",
};

it("offers exactly the published tools to an OAuth agent with every capability", () => {
  const caller = OperationAccessCaller.OAuthAgent({ capabilities: ["read", "write", "dashboard"] });

  const offered = nativeMcpCatalog()
    .filter(({ policy }) =>
      OperationAccessDecision.$is("Allowed")(decideOperationAccess(policy.access, caller))
    )
    .map(({ id }) => id);

  expect(offered.toSorted()).toEqual(
    Object.entries(published)
      .flatMap(([group, names]) => names.split(" ").map((name) => `${group}.${name}`))
      .toSorted()
  );
});
