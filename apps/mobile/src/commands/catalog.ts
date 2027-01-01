import { Effect, Equal, Match, Option, Predicate, Schema } from "effect";
import {
  AccountCommand,
  AccountState,
  AccountView,
  type OpenAccountWindow,
  type TickAccount,
} from "@/features/account/contract";
import { AccountModel, type ChosenLogin } from "@/features/account/model";
import { accountViewAtom } from "@/features/account/presentation";
import { AppLockCommand, AppLockState } from "@/features/app-lock/contract";
import { AppLockModel } from "@/features/app-lock/model";
import {
  type AnswerChange,
  type AskToForget,
  AssistantCommand,
  AssistantState,
  AssistantView,
  type DraftMessage,
  type FollowLink,
  type ListConversations,
  type OpenCard,
  type OpenConversation,
} from "@/features/assistant/contract";
import { AssistantModel } from "@/features/assistant/model";
import { assistantViewAtom } from "@/features/assistant/presentation";
import {
  type FollowNotice,
  NoticesCommand,
  NoticesState,
  NoticesView,
  type OpenNotices,
} from "@/features/notices/contract";
import { NoticesModel } from "@/features/notices/model";
import { noticesViewAtom } from "@/features/notices/presentation";
import {
  type AcceptConsent,
  AuthenticationCommand,
  AuthenticationState,
  type ChooseIntent,
  LoginMethod,
  Provider,
} from "@/features/authentication/contract";
import { AuthenticationModel } from "@/features/authentication/model";
import { WhatsApp } from "@/features/authentication/whatsapp";
import {
  BudgetEditing,
  BudgetEditorView,
  BudgetGroupDraftView,
  BudgetView,
  BudgetsCommand,
  BudgetsState,
  type ChangeBudgetMonth,
  type EditBudget,
  type EditBudgetGroup,
  type HideBudgetFailure,
  type NewBudget,
  type OpenBudget,
  type OpenBudgetGroup,
  type OpenBudgetWindow,
} from "@/features/budgets/contract";
import { BudgetsModel } from "@/features/budgets/model";
import {
  budgetEditorViewAtom,
  budgetGroupDraftViewAtom,
  budgetViewAtom,
} from "@/features/budgets/presentation";
import {
  DashboardCommand,
  DashboardState,
  FeedState,
  FocusedBars,
} from "@/features/dashboard/contract";
import { DashboardModel, feedRowsAtom } from "@/features/dashboard/model";
import {
  type EditReview,
  type HideReviewFailure,
  NeedsReviewCommand,
  NeedsReviewState,
  type OpenReviewFact,
  type SearchCurrency,
} from "@/features/needs-review/contract";
import { NeedsReviewModel } from "@/features/needs-review/model";
import {
  type HideFailure,
  QuickRecordCommand,
  QuickRecordState,
} from "@/features/quick-record/contract";
import { QuickRecordModel, todayAtom } from "@/features/quick-record/model";
import {
  type AnswerDetected,
  type ChangeRecurringMonth,
  type EditRecurring,
  type MarkPayment,
  type OpenRecurringForm,
  type OpenRecurringFormWindow,
  type OpenRecurringWindow,
  type PickRecurringDay,
  RecurringEditing,
  RecurringFormView,
  RecurringScreenCommand,
  RecurringState,
  RecurringView,
  RecurringWindowView,
  type SaveRecurring,
  type StopRecurring,
  type UnmarkPayment,
} from "@/features/recurring/contract";
import { RecurringModel } from "@/features/recurring/model";
import { recurringFormViewAtom, recurringViewAtom } from "@/features/recurring/presentation";
import { recurringWindowViewAtom } from "@/features/recurring/window-view";
import {
  type AnswerQuestion,
  type ChangeFilters,
  Corrections,
  FeedRow,
  type HideCorrectionFailure,
  HistoryFilters,
  HistoryPanel,
  HistoryState,
  type OpenCorrection,
  type OpenHistoryPanel,
  TransactionsCommand,
  feedDays,
} from "@/features/transactions/contract";
import { CorrectionModel, TransactionsModel } from "@/features/transactions/model";
import { historyRowsAtom } from "@/features/transactions/presentation";
import {
  type DismissUpload,
  FileSource,
  type HideUploadFailure,
  type OpenUploadWindow,
  type RetryUpload,
  UploadCommand,
  UploadState,
} from "@/features/upload/contract";
import { UploadModel } from "@/features/upload/model";
import { Navigator } from "@/navigation/navigator";
import { AppRoute } from "@/navigation/routes";
import { type SessionFailure, SessionState } from "@/session/contract";
import { WebSessionOwner, pausedAtom } from "@/session/owner";

import { FixtureName, LoginApproval } from "./login-approval.fixture";
import { AppleSignIns } from "./apple-sign-in.fixture";
import { Sensor, SensorAnswer } from "./biometrics.fixture";
import { OpenedPage } from "./opened-page.fixture";
import { PickAnswer, phoneAnswering } from "./phone-files.fixture";
import { ProviderSheets } from "./provider-sheet.fixture";
import { withWhatsAppOf } from "./whatsapp.fixture";

export const Login = Schema.TaggedStruct("login", { as: FixtureName });

export const Logout = Schema.TaggedStruct("logout", {});

export const State = Schema.TaggedStruct("state", {});

export const Open = Schema.TaggedStruct("open", { route: AppRoute });

export const Continue = Schema.TaggedStruct("continue", { provider: Provider, as: FixtureName });

export const ContinueWithWhatsApp = Schema.TaggedStruct("whatsapp", { as: FixtureName });

export const EraseAccount = Schema.TaggedStruct("erase-account", {
  method: LoginMethod,
  as: FixtureName,
});

export const RenewConsent = Schema.TaggedStruct("renew-consent", {
  method: LoginMethod,
  as: FixtureName,
});

export const SensorAnswers = Schema.TaggedStruct("sensor", { answer: SensorAnswer });

export const PickAndUpload = Schema.TaggedStruct("upload", {
  source: FileSource,
  answer: PickAnswer,
});

export const RecoveryCodeSaved = Schema.TaggedStruct("saved", {});

export const AppCommand = Schema.Union([
  Login,
  Logout,
  State,
  Open,
  ...AuthenticationCommand.members,
  Continue,
  ContinueWithWhatsApp,
  RecoveryCodeSaved,
  SensorAnswers,
  ...AppLockCommand.members,
  ...DashboardCommand.members,
  ...QuickRecordCommand.members,
  ...TransactionsCommand.members,
  ...NeedsReviewCommand.members,
  PickAndUpload,
  ...UploadCommand.members,
  ...BudgetsCommand.members,
  ...RecurringScreenCommand.members,
  ...AssistantCommand.members,
  ...NoticesCommand.members,
  ...AccountCommand.members,
  EraseAccount,
  RenewConsent,
]);

export type AppCommand = typeof AppCommand.Type;

export const AppState = Schema.Struct({
  session: SessionState,
  authentication: AuthenticationState,
  lock: AppLockState,
  route: AppRoute,
  dashboard: DashboardState,
  feed: FeedState,
  focusedBars: FocusedBars,
  quickRecord: QuickRecordState,
  history: HistoryState,
  historyFilters: HistoryFilters,
  historyPanel: Schema.OptionFromNullOr(HistoryPanel),
  historyRows: Schema.Array(FeedRow),
  feedRows: Schema.Array(FeedRow),
  dayHeadings: Schema.Array(Schema.String),
  corrections: Corrections,
  needsReview: NeedsReviewState,
  upload: UploadState,
  budgets: BudgetsState,
  budgetEditing: BudgetEditing,
  budgetView: Schema.OptionFromNullOr(BudgetView),
  budgetEditorView: Schema.OptionFromNullOr(BudgetEditorView),
  budgetGroupDraftView: Schema.OptionFromNullOr(BudgetGroupDraftView),
  recurring: RecurringState,
  recurringEditing: RecurringEditing,
  recurringView: Schema.OptionFromNullOr(RecurringView),
  recurringFormView: Schema.OptionFromNullOr(RecurringFormView),
  recurringWindowView: Schema.OptionFromNullOr(RecurringWindowView),
  assistant: AssistantState,
  assistantView: Schema.OptionFromNullOr(AssistantView),
  notices: NoticesState,
  noticesView: Schema.OptionFromNullOr(NoticesView),
  account: AccountState,
  accountView: AccountView,
  openedPage: Schema.OptionFromNullOr(Schema.String),
});

export type AppState = typeof AppState.Type;

export type AppServices =
  | WebSessionOwner
  | LoginApproval
  | ProviderSheets
  | AppleSignIns
  | Sensor
  | OpenedPage
  | WhatsApp
  | AppLockModel
  | Navigator
  | DashboardModel
  | QuickRecordModel
  | TransactionsModel
  | CorrectionModel
  | NeedsReviewModel
  | UploadModel
  | BudgetsModel
  | RecurringModel
  | AssistantModel
  | NoticesModel
  | AccountModel
  | AuthenticationModel;

const settle = Effect.gen(function* () {
  const route = yield* (yield* Navigator).current;
  const dashboard = yield* DashboardModel;
  const quickRecord = yield* QuickRecordModel;
  const transactions = yield* TransactionsModel;
  const reviews = yield* NeedsReviewModel;
  const budgets = yield* BudgetsModel;
  const recurring = yield* RecurringModel;
  const assistant = yield* AssistantModel;

  if (Predicate.isTagged(route, "asistente")) yield* assistant.ensureLoaded;

  if (Predicate.isTagged(route, "inicio")) yield* dashboard.ensureLoaded;

  if (Predicate.isTagged(route, "registrar")) yield* quickRecord.loadCategories;

  if (Predicate.isTagged(route, "movimientos")) yield* transactions.ensureLoaded;

  yield* reviews.ensureLoaded;
  yield* (yield* NoticesModel).ensureLoaded;
  yield* (yield* AccountModel).ensureLoaded;

  const registry = yield* (yield* WebSessionOwner).registry;
  const feed = yield* dashboard.feed;
  const historyRows = registry.get(historyRowsAtom);
  const feedRows = registry.get(feedRowsAtom);

  const listedRows = Match.value(route).pipe(
    Match.tag("inicio", () => feedRows),
    Match.tag("movimientos", () => historyRows),
    Match.orElse(() => [])
  );

  return {
    dashboard: yield* dashboard.state,
    feed,
    focusedBars: yield* dashboard.focusedBars,
    quickRecord: yield* quickRecord.state,
    history: yield* transactions.state,
    historyFilters: yield* transactions.filters,
    historyPanel: yield* transactions.panel,
    historyRows,
    feedRows,
    dayHeadings: feedDays({
      rows: listedRows,
      today: registry.get(todayAtom),
    }).map(({ label }) => label),
    corrections: yield* (yield* CorrectionModel).state,
    needsReview: yield* reviews.state,
    upload: yield* (yield* UploadModel).state,
    budgets: yield* budgets.state,
    budgetEditing: yield* budgets.editing,
    budgetView: registry.get(budgetViewAtom),
    budgetEditorView: registry.get(budgetEditorViewAtom),
    budgetGroupDraftView: registry.get(budgetGroupDraftViewAtom),
    recurring: yield* recurring.state,
    recurringEditing: yield* recurring.editing,
    recurringView: registry.get(recurringViewAtom),
    recurringFormView: registry.get(recurringFormViewAtom),
    recurringWindowView: registry.get(recurringWindowViewAtom),
    assistant: yield* assistant.state,
    assistantView: registry.get(assistantViewAtom),
    notices: yield* (yield* NoticesModel).state,
    noticesView: registry.get(noticesViewAtom),
    account: yield* (yield* AccountModel).state,
    accountView: registry.get(accountViewAtom),
  };
});

const authenticationActions = Effect.gen(function* () {
  const authentication = yield* AuthenticationModel;
  const account = yield* AccountModel;
  const dashboard = yield* DashboardModel;
  const whatsapp = yield* WhatsApp;
  const sheets = yield* ProviderSheets;
  const apples = yield* AppleSignIns;

  return {
    intent: ({ intent }: typeof ChooseIntent.Type): Effect.Effect<void> =>
      authentication.chooseIntent(intent),
    consent: ({ accepted }: typeof AcceptConsent.Type): Effect.Effect<void> =>
      authentication.acceptConsent(accepted),
    continue: ({ provider, as }: typeof Continue.Type): Effect.Effect<void> =>
      Effect.andThen(
        authentication.continueWith(provider, { sheet: sheets.as(as), apple: apples.as(as) }),
        dashboard.reload
      ),
    whatsapp: ({
      as,
    }: typeof ContinueWithWhatsApp.Type): Effect.Effect<void, never, LoginApproval | OpenedPage> =>
      Effect.andThen(withWhatsAppOf(as, authentication.continueWithWhatsApp), dashboard.reload),
    cancel: (): Effect.Effect<void> => Effect.andThen(authentication.cancel, account.cancel),
    saved: (): Effect.Effect<void> => authentication.acknowledgeRecoveryCode,
    "retry-disclosure": (): Effect.Effect<void> => authentication.loadDisclosure,
    "privacy-policy": (): Effect.Effect<void> =>
      Effect.andThen(authentication.openPolicy, account.openPolicy),
    recover: (): Effect.Effect<void> => authentication.openRecovery,
    "copy-recovery-code": (): Effect.Effect<void> => authentication.copyRecoveryCode,
    "reopen-whatsapp": (): Effect.Effect<void> =>
      Effect.andThen(authentication.reopenWhatsApp(whatsapp), account.reopenWhatsApp(whatsapp)),
  };
});

type FreshLoginAs = Omit<typeof EraseAccount.Type, "_tag">;

const accountActions = Effect.gen(function* () {
  const account = yield* AccountModel;
  const sheets = yield* ProviderSheets;
  const apples = yield* AppleSignIns;

  const loggingInAs = (
    { method, as }: FreshLoginAs,
    act: (login: ChosenLogin) => Effect.Effect<void>
  ): Effect.Effect<void, never, LoginApproval | OpenedPage> =>
    method === "whatsapp"
      ? withWhatsAppOf(as, (whatsapp) => act({ method, whatsapp }))
      : act({ method, surfaces: { sheet: sheets.as(as), apple: apples.as(as) } });

  return {
    "account-window": ({ window }: typeof OpenAccountWindow.Type): Effect.Effect<void> =>
      account.openWindow(window),
    "account-tick": ({ ticked }: typeof TickAccount.Type): Effect.Effect<void> =>
      account.tick(ticked),
    "withdraw-consent": (): Effect.Effect<void> => account.withdraw,
    "retry-withdrawal": (): Effect.Effect<void> => account.retryWithdrawal,
    "hide-withdrawal-failure": (): Effect.Effect<void> => account.hideWithdrawalFailure,
    "erase-account": (
      login: typeof EraseAccount.Type
    ): Effect.Effect<void, never, LoginApproval | OpenedPage> => loggingInAs(login, account.erase),
    "renew-consent": (
      login: typeof RenewConsent.Type
    ): Effect.Effect<void, never, LoginApproval | OpenedPage> => loggingInAs(login, account.renew),
    "acknowledge-erasure": (): Effect.Effect<void> => account.acknowledgeErasure,
    "write-to-fidy": (): Effect.Effect<void> => account.writeToFidy,
  };
});

const transactionActions = Effect.gen(function* () {
  const transactions = yield* TransactionsModel;
  const corrections = yield* CorrectionModel;

  return {
    filter: ({ changes }: typeof ChangeFilters.Type): Effect.Effect<void> =>
      transactions.changeFilters(changes),
    "clear-filters": (): Effect.Effect<void> => transactions.clearFilters,
    panel: ({ panel }: typeof OpenHistoryPanel.Type): Effect.Effect<void> =>
      transactions.openPanel(panel),
    correct: ({ id }: typeof OpenCorrection.Type): Effect.Effect<void> => corrections.open(id),
    save: (): Effect.Effect<void> => corrections.save,
    back: (): Effect.Effect<void> => corrections.back,
    delete: (): Effect.Effect<void> => corrections.askDeletion,
    answer: ({ accepted }: typeof AnswerQuestion.Type): Effect.Effect<void> =>
      corrections.answer(accepted),
    "retry-correction": (): Effect.Effect<void> => corrections.retry,
    "hide-correction-failure": ({ key }: typeof HideCorrectionFailure.Type): Effect.Effect<void> =>
      corrections.hideFailure(key),
  };
});

const reviewActions = Effect.map(NeedsReviewModel, (reviews) => ({
  review: ({ changes }: typeof EditReview.Type): Effect.Effect<void> => reviews.edit(changes),
  "review-fact": ({ fact }: typeof OpenReviewFact.Type): Effect.Effect<void> =>
    reviews.openFact(fact),
  "search-currency": ({ text }: typeof SearchCurrency.Type): Effect.Effect<void> =>
    reviews.searchCurrency(text),
  confirm: (): Effect.Effect<void> => reviews.confirm,
  skip: (): Effect.Effect<void> => reviews.skip,
  "undo-skip": (): Effect.Effect<void> => reviews.undoSkip,
  "retry-review": (): Effect.Effect<void> => reviews.retry,
  "hide-review-failure": ({ id }: typeof HideReviewFailure.Type): Effect.Effect<void> =>
    reviews.hideFailure(id),
}));

const uploadActions = Effect.map(UploadModel, (uploads) => ({
  upload: ({ source, answer }: typeof PickAndUpload.Type): Effect.Effect<void> =>
    uploads.choose(source, phoneAnswering(answer)),
  "upload-window": ({ window }: typeof OpenUploadWindow.Type): Effect.Effect<void> =>
    uploads.openWindow(window),
  "retry-upload": ({ id }: typeof RetryUpload.Type): Effect.Effect<void> => uploads.retry(id),
  "dismiss-upload": ({ id }: typeof DismissUpload.Type): Effect.Effect<void> => uploads.dismiss(id),
  "hide-upload-failure": ({ id }: typeof HideUploadFailure.Type): Effect.Effect<void> =>
    uploads.hideFailure(id),
}));

const budgetActions = Effect.map(BudgetsModel, (budgets) => ({
  "budget-month": ({ offset }: typeof ChangeBudgetMonth.Type): Effect.Effect<void> =>
    budgets.changeMonth(offset),
  "budget-group": ({ group }: typeof OpenBudgetGroup.Type): Effect.Effect<void> =>
    budgets.openGroup(group),
  budget: ({ budget }: typeof OpenBudget.Type): Effect.Effect<void> => budgets.openBudget(budget),
  "new-budget": ({ category, group }: typeof NewBudget.Type): Effect.Effect<void> =>
    budgets.startBudget({ category, group }),
  "budget-draft": ({ changes }: typeof EditBudget.Type): Effect.Effect<void> =>
    budgets.edit(changes),
  "budget-window": ({ window }: typeof OpenBudgetWindow.Type): Effect.Effect<void> =>
    budgets.openWindow(window),
  "save-budget": (): Effect.Effect<void> => budgets.save,
  "close-budget": (): Effect.Effect<void> => budgets.closeBudget,
  "budget-movements": (): Effect.Effect<void> => budgets.openMovements,
  "delete-budget": (): Effect.Effect<void> => budgets.removeBudget,
  "budget-group-draft": ({ changes }: typeof EditBudgetGroup.Type): Effect.Effect<void> =>
    budgets.editGroup(changes),
  "save-budget-group": (): Effect.Effect<void> => budgets.saveGroup,
  "delete-budget-group": (): Effect.Effect<void> => budgets.removeGroup,
  "retry-budget": (): Effect.Effect<void> => budgets.retry,
  "hide-budget-failure": ({ key }: typeof HideBudgetFailure.Type): Effect.Effect<void> =>
    budgets.hideFailure(key),
}));

const recurringActions = Effect.map(RecurringModel, (recurring) => ({
  "recurring-month": ({ offset }: typeof ChangeRecurringMonth.Type): Effect.Effect<void> =>
    recurring.changeMonth(offset),
  "recurring-window": ({ opened }: typeof OpenRecurringWindow.Type): Effect.Effect<void> =>
    recurring.openWindow(opened),
  "answer-detected": ({ series, confirmed }: typeof AnswerDetected.Type): Effect.Effect<void> =>
    recurring.answer({ series, confirmed }),
  "mark-payment": ({ key, transaction }: typeof MarkPayment.Type): Effect.Effect<void> =>
    recurring.mark({ key, transaction }),
  "unmark-payment": ({ key }: typeof UnmarkPayment.Type): Effect.Effect<void> =>
    recurring.unmark(key),
  "stop-recurring": ({ key }: typeof StopRecurring.Type): Effect.Effect<void> =>
    recurring.stop(key),
  "undo-recurring": (): Effect.Effect<void> => recurring.undo,
  "retry-recurring": (): Effect.Effect<void> => recurring.retry,
  "hide-recurring-failure": (): Effect.Effect<void> => recurring.hideFailure,
  "recurring-day": ({ day }: typeof PickRecurringDay.Type): Effect.Effect<void> =>
    recurring.pickDay(day),
  "recurring-form": ({ payment }: typeof OpenRecurringForm.Type): Effect.Effect<void> =>
    recurring.openForm(payment),
  "recurring-draft": ({ changes }: typeof EditRecurring.Type): Effect.Effect<void> =>
    recurring.edit(changes),
  "recurring-form-window": ({ window }: typeof OpenRecurringFormWindow.Type): Effect.Effect<void> =>
    recurring.openFormWindow(window),
  "save-recurring": ({ scope }: typeof SaveRecurring.Type): Effect.Effect<void> =>
    recurring.save(scope),
  "close-recurring": (): Effect.Effect<void> => recurring.closeForm,
}));

const assistantActions = Effect.map(AssistantModel, (assistant) => ({
  "message-draft": ({ text }: typeof DraftMessage.Type): Effect.Effect<void> =>
    assistant.write(text),
  "send-message": (): Effect.Effect<void> => assistant.send,
  "retry-message": (): Effect.Effect<void> => assistant.retry,
  "answer-change": ({ accepted }: typeof AnswerChange.Type): Effect.Effect<void> =>
    assistant.answerChange(accepted),
  conversation: ({ id }: typeof OpenConversation.Type): Effect.Effect<void> =>
    assistant.openConversation(id),
  conversations: ({ all }: typeof ListConversations.Type): Effect.Effect<void> =>
    assistant.listAll(all),
  "ask-forget-conversation": ({ id }: typeof AskToForget.Type): Effect.Effect<void> =>
    assistant.askToForget(id),
  "forget-conversation": (): Effect.Effect<void> => assistant.forget,
  "retry-forget-conversation": (): Effect.Effect<void> => assistant.retryForget,
  "hide-forget-failure": (): Effect.Effect<void> => assistant.hideForgetFailure,
  "open-card": ({ link }: typeof OpenCard.Type): Effect.Effect<void> => assistant.openCard(link),
  "follow-link": ({ link }: typeof FollowLink.Type): Effect.Effect<void> =>
    assistant.followLink(link),
  "hide-copy-failure": (): Effect.Effect<void> => assistant.hideCopyFailure,
}));

const showStart = Effect.fnUntraced(function* (assistant: AssistantModel["Service"]) {
  const { open } = yield* assistant.state;

  if (Option.isSome(open)) yield* assistant.openConversation(Option.none());
});

const noticeActions = Effect.zipWith(NoticesModel, AssistantModel, (notices, assistant) => ({
  notices: ({ open }: typeof OpenNotices.Type): Effect.Effect<void> =>
    open ? Effect.andThen(showStart(assistant), notices.open(true)) : notices.open(false),
}));

const enterRoute = Effect.fnUntraced(function* (route: AppRoute) {
  yield* (yield* AppLockModel).followRoute(route);
  yield* (yield* CorrectionModel).followRoute(route);
  yield* (yield* NeedsReviewModel).followRoute(route);
  yield* (yield* UploadModel).followRoute(route);
  yield* (yield* BudgetsModel).followRoute(route);
  yield* (yield* RecurringModel).followRoute(route);
  yield* (yield* AssistantModel).followRoute(route);
  yield* (yield* NoticesModel).reread;
  yield* (yield* AccountModel).followRoute;
});

const routeActions = {
  open: Effect.fnUntraced(function* ({ route }: typeof Open.Type) {
    yield* (yield* QuickRecordModel).openDetail(Option.none());
    yield* (yield* Navigator).open(route);
  }),
  "leave-reviews": Effect.fnUntraced(function* () {
    yield* (yield* NeedsReviewModel).leave;
  }),
  "follow-notice": Effect.fnUntraced(function* ({ action }: typeof FollowNotice.Type) {
    yield* (yield* NoticesModel).follow(action);
  }),
};

const refreshRoute = Effect.fnUntraced(function* (route: AppRoute) {
  const dashboard = yield* DashboardModel;
  const transactions = yield* TransactionsModel;
  const reviews = yield* NeedsReviewModel;
  const budgets = yield* BudgetsModel;
  const recurring = yield* RecurringModel;
  const assistant = yield* AssistantModel;
  const notices = yield* NoticesModel;
  const account = yield* AccountModel;

  if (Option.isSome((yield* (yield* WebSessionOwner).registry).get(pausedAtom))) {
    return yield* account.refresh;
  }

  yield* Match.value(route).pipe(
    Match.tag("tu-cuenta", "privacidad", "eliminar-cuenta", () => account.refresh),
    Match.tag("ajustes", () => Effect.andThen(dashboard.reload, account.refresh)),
    Match.tag("asistente", () => Effect.andThen(assistant.refresh, notices.refresh)),
    Match.tag("movimientos", () => Effect.andThen(transactions.refresh, reviews.refresh)),
    Match.tag("por-revisar", () => reviews.refresh),
    Match.tag("presupuestos", () => Effect.andThen(budgets.refresh, recurring.refresh)),
    Match.tag("recurrentes", () => recurring.refresh),
    Match.orElse(() => dashboard.reload)
  );
});

const loadMoreAt = Effect.fnUntraced(function* (route: AppRoute) {
  const uploads = yield* UploadModel;
  const { window } = yield* uploads.state;

  if (Option.exists(window, Predicate.isTagged("Recorded"))) return yield* uploads.loadMore;

  if (Predicate.isTagged(route, "asistente")) return yield* (yield* AssistantModel).loadMore;

  yield* Predicate.isTagged(route, "movimientos")
    ? (yield* TransactionsModel).loadMore
    : (yield* DashboardModel).loadMore;
});

const recordingActions = Effect.map(QuickRecordModel, (quickRecord) => ({
  record: (): Effect.Effect<void> => quickRecord.record,
  "retry-recording": (): Effect.Effect<void> => quickRecord.retry,
  "hide-failure": ({ retryKey }: typeof HideFailure.Type): Effect.Effect<void> =>
    quickRecord.hideFailure(retryKey),
}));

const enterReached = Effect.fnUntraced(function* (command: AppCommand, left: AppRoute) {
  const reached = yield* (yield* Navigator).current;

  if (Predicate.isTagged(command, "open") || !Equal.equals(reached, left)) {
    yield* enterRoute(reached);
  }
});

export const runCommand = Effect.fn("AppCommand.run")(function* (
  command: AppCommand
): Effect.fn.Return<AppState, SessionFailure, AppServices> {
  const owner = yield* WebSessionOwner;
  const approval = yield* LoginApproval;
  const navigator = yield* Navigator;
  const dashboard = yield* DashboardModel;
  const authentication = yield* AuthenticationModel;
  const sensor = yield* Sensor;
  const lock = yield* AppLockModel;
  const quickRecord = yield* QuickRecordModel;
  const transactions = yield* TransactionsModel;
  const corrections = yield* CorrectionModel;
  const corrects = Option.isSome((yield* corrections.state).open);
  const route = yield* navigator.current;

  yield* Match.value(command).pipe(
    Match.tagsExhaustive({
      login: ({ as }) =>
        Effect.andThen(
          owner.login(({ publicCode }) => approval.approve(publicCode, as), "final"),
          dashboard.reload
        ),
      logout: () => lock.logout,
      ...(yield* authenticationActions),
      state: () => Effect.andThen(lock.refresh, owner.state),
      sensor: ({ answer }) => Effect.andThen(sensor.answerWith(answer), lock.refresh),
      unlock: () => lock.unlock,
      protection: ({ enabled }) => lock.setProtection(enabled),
      offer: ({ accepted }) => (accepted ? lock.setProtection(true) : lock.declineOffer),
      presence: ({ presence }) => lock.changePresence(presence),
      period: ({ period }) => dashboard.selectPeriod(period),
      focus: ({ bar }) => dashboard.focusBar(bar),
      category: ({ category }) => dashboard.openCategory(category),
      more: () => loadMoreAt(route),
      refresh: () => refreshRoute(route),
      draft: ({ changes }) => (corrects ? corrections : quickRecord).edit(changes),
      detail: ({ detail }) => (corrects ? corrections : quickRecord).openDetail(detail),
      ...(yield* transactionActions),
      ...(yield* reviewActions),
      ...(yield* uploadActions),
      ...(yield* budgetActions),
      ...(yield* recurringActions),
      ...(yield* assistantActions),
      ...(yield* noticeActions),
      ...(yield* accountActions),
      ...routeActions,
      ...(yield* recordingActions),
    })
  );

  yield* enterReached(command, route);

  return {
    session: yield* owner.state,
    authentication: yield* authentication.state,
    lock: yield* lock.state,
    ...(yield* settle),
    route: yield* navigator.current,
    openedPage: yield* (yield* OpenedPage).latest,
  };
});
