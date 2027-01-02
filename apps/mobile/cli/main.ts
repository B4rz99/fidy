#!/usr/bin/env bun
import { BunRuntime, BunServices } from "@effect/platform-bun";
import {
  Array as Arr,
  Config,
  Console,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Predicate,
  Schema,
  Struct,
} from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import {
  CategoryId,
  DashboardPeriod,
  HostedAgentSessionId,
  NeedsReviewItemId,
  RecurringDate,
  RecurringMonth,
  StatementSubmissionId,
  TransactionId,
} from "@fidy/server/client";
import {
  type AppCommand,
  Continue,
  ContinueWithWhatsApp,
  EraseAccount,
  Login,
  Logout,
  Open,
  PickAndUpload,
  RecoveryCodeSaved,
  RenewConsent,
  SensorAnswers,
  State,
} from "@/commands/catalog";
import { bridgePort } from "@/bridge/protocol";
import { SensorAnswer } from "@/commands/biometrics.fixture";
import { FixtureName, postToFixture } from "@/commands/login-approval.fixture";
import {
  CancelPicking,
  DenyCamera,
  FailPicking,
  type PickAnswer,
  PickFile,
} from "@/commands/phone-files.fixture";
import {
  AccountWindow,
  AcknowledgeErasure,
  HideWithdrawalFailure,
  OpenAccountWindow,
  RetryWithdrawal,
  TickAccount,
  WithdrawConsent,
  WriteToFidy,
} from "@/features/account/contract";
import {
  AnswerOffer,
  ChangePresence,
  Presence,
  SetProtection,
  Unlock,
} from "@/features/app-lock/contract";
import {
  AcceptConsent,
  Cancel,
  ChooseIntent,
  CopyRecoveryCode,
  Intent,
  LoginMethod,
  OpenPrivacyPolicy,
  OpenRecovery,
  ReopenWhatsApp,
  RetryDisclosure,
} from "@/features/authentication/contract";
import {
  BudgetChanges,
  BudgetGroupChanges,
  BudgetGroupKey,
  BudgetKey,
  BudgetWindow,
  ChangeBudgetMonth,
  CloseBudget,
  DeleteBudget,
  DeleteBudgetGroup,
  EditBudget,
  EditBudgetGroup,
  HideBudgetFailure,
  NewBudget,
  OpenBudget,
  OpenBudgetGroup,
  OpenBudgetMovements,
  OpenBudgetWindow,
  RetryBudgetEdit,
  SaveBudget,
  SaveBudgetGroup,
} from "@/features/budgets/contract";
import {
  FocusBar,
  FocusedBar,
  MoreTransactions,
  OpenCategory,
  RefreshDashboard,
  SelectPeriod,
} from "@/features/dashboard/contract";
import {
  ConfirmReview,
  EditReview,
  FactChanges,
  HideReviewFailure,
  LeaveReviews,
  OpenReviewFact,
  RetryReview,
  ReviewFact,
  SearchCurrency,
  SkipReview,
  UndoSkip,
} from "@/features/needs-review/contract";
import {
  Detail,
  DraftChanges,
  EditDraft,
  HideFailure,
  OpenDetail,
  RecordDraft,
  RetryRecording,
} from "@/features/quick-record/contract";
import {
  AnswerQuestion,
  AskDeletion,
  ChangeFilters,
  ClearFilters,
  FilterChanges,
  HideCorrectionFailure,
  HistoryPanel,
  LeaveCorrection,
  OpenCorrection,
  OpenHistoryPanel,
  RetryCorrection,
  SaveCorrection,
} from "@/features/transactions/contract";
import {
  AnswerDetected,
  ChangeRecurringMonth,
  CloseRecurringForm,
  EditRecurring,
  HideRecurringFailure,
  MarkPayment,
  OpenRecurringForm,
  OpenRecurringFormWindow,
  OpenRecurringWindow,
  OpenedRecurring,
  PickRecurringDay,
  RecurringDraft,
  RecurringDraftChanges,
  RecurringFormWindow,
  RecurringScope,
  RetryRecurringEdit,
  SaveRecurring,
  StopRecurring,
  UndoRecurringEdit,
  UnmarkPayment,
} from "@/features/recurring/contract";
import {
  AnswerChange,
  AskToForget,
  BudgetsLink,
  type CardLink,
  DraftMessage,
  FollowLink,
  ForgetConversation,
  HideCopyFailure,
  HideForgetFailure,
  ListConversations,
  OpenCard,
  OpenConversation,
  RecurringLink,
  RetryForget,
  RetryMessage,
  SendMessage,
  SpendingLink,
  TransactionLink,
} from "@/features/assistant/contract";
import { FollowNotice, NoticeAction, OpenNotices } from "@/features/notices/contract";
import {
  CameraDeniedWindow,
  DismissUpload,
  FileSource,
  HideUploadFailure,
  OpenUploadWindow,
  RecordedWindow,
  RetryUpload,
  SourcesWindow,
} from "@/features/upload/contract";
import { RouteName, routeNamed } from "@/navigation/routes";
import { nativeHttpClient } from "@/runtime";
import { failureDiagnostic } from "@/transport/diagnostics";
import { TextLink } from "@/ui/links";
import { CommandReply, defaultSocket, sendCommand, serveHost } from "./host";
import { sendRemoteCommand } from "./remote";

const usage = `Usage:
  fidy-app host [--platform <ios|android>] [--socket <path>]
  fidy-app [--remote] login --as <alice|bob> [--socket <path>]
  fidy-app [--remote] state [--socket <path>]
  fidy-app [--remote] logout [--socket <path>]
  fidy-app [--remote] intent <login|signup>
  fidy-app [--remote] consent <accept|decline>
  fidy-app [--remote] continue <apple|google|microsoft> --as <alice|bob|new name|dismiss|deny>
  fidy-app [--remote] continue whatsapp --as <alice|bob|dismiss>
  fidy-app [--remote] cancel
  fidy-app [--remote] reopen-whatsapp
  fidy-app [--remote] retry-disclosure
  fidy-app [--remote] privacy-policy
  fidy-app [--remote] recover
  fidy-app [--remote] copy-recovery-code
  fidy-app [--remote] saved
  fidy-app [--remote] open <inicio|movimientos|registrar|presupuestos|asistente|ajustes|tu-cuenta|
    privacidad|eliminar-cuenta|por-revisar|recurrentes>
  fidy-app [--remote] period <this-week|this-month|last-week|last-month|last-7-days|last-30-days>
  fidy-app [--remote] focus <Currency> <CategoryId>
  fidy-app [--remote] category <CategoryId>
  fidy-app [--remote] more
  fidy-app [--remote] refresh
  fidy-app [--remote] filter [--text <text>] [--period <period|YYYY-MM|all>]
    [--direction <outflow|inflow|all>] [--category <CategoryId|all>]
  fidy-app [--remote] clear-filters
  fidy-app [--remote] panel <filters|search|close>
  fidy-app [--remote] correct <TransactionId>
  fidy-app [--remote] save
  fidy-app [--remote] back
  fidy-app [--remote] delete
  fidy-app [--remote] answer <accept|cancel>
  fidy-app [--remote] retry-correction
  fidy-app [--remote] hide-correction-failure <key>
  fidy-app [--remote] draft [--direction <outflow|inflow>] [--amount <45.000,50>]
    [--day <YYYY-MM-DD|today>] [--category <CategoryId|automatic>]
    [--counterparty <text>] [--notes <text>]
  fidy-app [--remote] detail <day|category|counterparty|notes|close>
  fidy-app [--remote] record
  fidy-app [--remote] retry-recording
  fidy-app [--remote] hide-failure <retryKey>
  fidy-app [--remote] review [--amount <45.000,50>] [--currency <Currency>]
    [--direction <outflow|inflow>] [--day <YYYY-MM-DD>] [--category <CategoryId|automatic>]
    [--counterparty <text>]
  fidy-app [--remote] review-fact <amount|currency|direction|day|category|counterparty|close>
  fidy-app [--remote] search-currency <text>
  fidy-app [--remote] confirm
  fidy-app [--remote] skip
  fidy-app [--remote] undo-skip
  fidy-app [--remote] leave-reviews
  fidy-app [--remote] retry-review
  fidy-app [--remote] hide-review-failure <NeedsReviewItemId>
  fidy-app [--remote] upload <statement|camera|photo> --file <path|cancel|deny|fail>
  fidy-app [--remote] upload-window <sources|camera-denied|StatementSubmissionId|close>
  fidy-app [--remote] retry-upload <StatementSubmissionId>
  fidy-app [--remote] dismiss-upload <StatementSubmissionId>
  fidy-app [--remote] hide-upload-failure <StatementSubmissionId>
  fidy-app [--remote] budget-month <previous|next>
  fidy-app [--remote] budget-group <name> <Currency>
  fidy-app [--remote] budget-group close
  fidy-app [--remote] budget <CategoryId> <Currency>
  fidy-app [--remote] new-budget [--category <CategoryId>] [--group <name>]
    [--currency <Currency>, needed with --category or --group]
  fidy-app [--remote] budget-draft [--amount <45.000,50>] [--category <CategoryId>]
    [--group <name> --currency <Currency>]
  fidy-app [--remote] budget-window
    <category|group|new-group|currency|delete-budget|close>
  fidy-app [--remote] budget-window
    <group-settings|currency|confirm-currency|delete-group|close>
  fidy-app [--remote] save-budget
  fidy-app [--remote] close-budget
  fidy-app [--remote] budget-movements
  fidy-app [--remote] delete-budget
  fidy-app [--remote] budget-group-draft [--name <text>] [--currency <Currency>]
  fidy-app [--remote] save-budget-group
  fidy-app [--remote] delete-budget-group
  fidy-app [--remote] retry-budget
  fidy-app [--remote] hide-budget-failure <key>
  fidy-app [--remote] recurring-month <previous|next>
  fidy-app [--remote] recurring-window <detected|payment|mark|stop> <key>
  fidy-app [--remote] recurring-window close
  fidy-app [--remote] answer-detected <key> <confirm|dismiss>
  fidy-app [--remote] mark-payment <key> <TransactionId|none>
  fidy-app [--remote] unmark-payment <key>
  fidy-app [--remote] stop-recurring <key>
  fidy-app [--remote] undo-recurring
  fidy-app [--remote] retry-recurring
  fidy-app [--remote] hide-recurring-failure
  fidy-app [--remote] recurring-day <YYYY-MM-DD|all>
  fidy-app [--remote] recurring-form <new|key>
  fidy-app [--remote] recurring-draft [--name <text>] [--kind <expense|income|transfer>]
    [--category <CategoryId|none>] [--amount-mode <fixed|estimated|unknown>]
    [--amount <45.000,50>] [--currency <Currency>] [--frequency <weekly|fortnightly|
    twice-monthly|monthly|quarterly|half-yearly|yearly>] [--month-days <1-31|last>,<1-31|last>]
    [--day <YYYY-MM-DD>] [--end <YYYY-MM-DD|never>]
  fidy-app [--remote] recurring-form-window
    <name|kind|category|money|frequency|month-days|day|end|scope|close>
  fidy-app [--remote] save-recurring [--scope <once|forward>]
  fidy-app [--remote] close-recurring
  fidy-app [--remote] message-draft <text>
  fidy-app [--remote] send-message
  fidy-app [--remote] retry-message
  fidy-app [--remote] answer-change <accept|decline>
  fidy-app [--remote] conversation <HostedAgentSessionId|new>
  fidy-app [--remote] conversations <all|recent>
  fidy-app [--remote] ask-forget-conversation <HostedAgentSessionId|close>
  fidy-app [--remote] forget-conversation
  fidy-app [--remote] retry-forget-conversation
  fidy-app [--remote] hide-forget-failure
  fidy-app [--remote] open-card <spending|budgets|recurring> <YYYY-MM>
  fidy-app [--remote] open-card transaction <TransactionId>
  fidy-app [--remote] follow-link <link of an answer>
  fidy-app [--remote] hide-copy-failure
  fidy-app [--remote] notices <open|close>
  fidy-app [--remote] follow-notice <Review|GmailGuide|SupportedBanks>
  fidy-app [--remote] account-window <authorization|withdraw|renew|close>
  fidy-app [--remote] account-tick <on|off>
  fidy-app [--remote] withdraw-consent
  fidy-app [--remote] retry-withdrawal
  fidy-app [--remote] hide-withdrawal-failure
  fidy-app [--remote] erase-account <apple|google|microsoft|whatsapp> --as <alice|bob|dismiss|deny>
  fidy-app [--remote] renew-consent <apple|google|microsoft|whatsapp> --as <alice|bob|dismiss|deny>
  fidy-app [--remote] acknowledge-erasure
  fidy-app [--remote] write-to-fidy
  fidy-app [--remote] unlock
  fidy-app [--remote] offer <accept|decline>
  fidy-app [--remote] protection <on|off>
  fidy-app [--remote] presence <active|inactive|background>
  fidy-app sensor <match|mismatch|cancel|wait|unenrolled>
  fidy-app seed --as <alice|bob> --ledger <full|worst-case|history>
  fidy-app seed --as <alice|bob> --reviews <full|worst-case|many>
  fidy-app seed --as <alice|bob> --recurring <full|worst-case>
  fidy-app seed --as <alice|bob> --notices <full|worst-case>
  fidy-app seed --receipt <read|incomplete|several|unreadable>

--remote drives the development build running in a simulator instead of the headless host.`;

const CommandOutput = Schema.fromJsonString(CommandReply);

const flagValue = (args: ReadonlyArray<string>, name: string): Option.Option<string> => {
  const index = args.indexOf(name);

  return index === -1 ? Option.none() : Option.fromNullishOr(args[index + 1]);
};

const argv = Bun.argv.slice(2);

const remote = argv.includes("--remote");

const args = argv.filter((arg) => arg !== "--remote");

const [verb] = args;

const fixtureOrigin = Config.String("FIDY_APP_FIXTURE_ORIGIN").pipe(
  Config.withDefault("http://127.0.0.1:4177")
);

const apiOrigin = Config.String("FIDY_APP_API_ORIGIN").pipe(
  Config.withDefault("http://127.0.0.1:4176")
);

const socket = Option.match(flagValue(args, "--socket"), {
  onNone: () => defaultSocket,
  onSome: Effect.succeed,
});

const Platform = Schema.Literals(["ios", "android"]);

const host = Effect.gen(function* () {
  const platform = yield* Schema.decodeUnknownEffect(Platform)(
    flagValue(args, "--platform").pipe(Option.getOrElse(() => "ios"))
  );

  const path = yield* socket;

  yield* serveHost(path, {
    apiOrigin: yield* apiOrigin,
    fixtureOrigin: yield* fixtureOrigin,
    signsInWithApple: platform === "ios",
  });
  yield* Console.error(`fidy-app host listening on ${path}`);

  return yield* Effect.never;
}).pipe(Effect.scoped);

const argument = <A>(schema: Schema.Decoder<A>, value: unknown): Option.Option<A> =>
  Schema.decodeUnknownOption(schema)(value);

const Acceptance = Schema.Literals(["accept", "decline"]);

const Toggle = Schema.Literals(["on", "off"]);

type CommandParser = (input: ReadonlyArray<string>) => Option.Option<AppCommand>;

const always =
  (command: AppCommand): CommandParser =>
  () =>
    Option.some(command);

const conversationNamed = (
  value: unknown,
  none: string
): Option.Option<Option.Option<HostedAgentSessionId>> =>
  value === none
    ? Option.some(Option.none())
    : Option.map(argument(HostedAgentSessionId, value), Option.some);

const monthLink =
  (
    link: typeof SpendingLink | typeof BudgetsLink | typeof RecurringLink
  ): ((value: unknown) => Option.Option<CardLink>) =>
  (value) =>
    Option.map(argument(RecurringMonth, value), (month) => link.make({ month }));

const cardLinks = new Map<string, (value: unknown) => Option.Option<CardLink>>([
  ["spending", monthLink(SpendingLink)],
  ["budgets", monthLink(BudgetsLink)],
  ["recurring", monthLink(RecurringLink)],
  [
    "transaction",
    (value): Option.Option<CardLink> =>
      Option.map(argument(TransactionId, value), (id) => TransactionLink.make({ id })),
  ],
]);

const commandParsers = new Map<string, CommandParser>([
  [
    "message-draft",
    ([, value]): Option.Option<AppCommand> =>
      Option.map(Option.fromUndefinedOr(value), (text) => DraftMessage.make({ text })),
  ],
  ["send-message", always(SendMessage.make({}))],
  ["retry-message", always(RetryMessage.make({}))],
  [
    "answer-change",
    ([, value]): Option.Option<AppCommand> =>
      Option.map(argument(Acceptance, value), (answer) =>
        AnswerChange.make({ accepted: answer === "accept" })
      ),
  ],
  [
    "conversation",
    ([, value]): Option.Option<AppCommand> =>
      Option.map(conversationNamed(value, "new"), (id) => OpenConversation.make({ id })),
  ],
  [
    "conversations",
    ([, value]): Option.Option<AppCommand> =>
      Option.map(argument(Schema.Literals(["all", "recent"]), value), (shown) =>
        ListConversations.make({ all: shown === "all" })
      ),
  ],
  [
    "ask-forget-conversation",
    ([, value]): Option.Option<AppCommand> =>
      Option.map(conversationNamed(value, "close"), (id) => AskToForget.make({ id })),
  ],
  ["forget-conversation", always(ForgetConversation.make({}))],
  ["retry-forget-conversation", always(RetryForget.make({}))],
  ["hide-forget-failure", always(HideForgetFailure.make({}))],
  [
    "open-card",
    ([, kind = "", target]): Option.Option<AppCommand> =>
      Option.map(cardLinks.get(kind)?.(target) ?? Option.none(), (link) => OpenCard.make({ link })),
  ],
  [
    "follow-link",
    ([, value]): Option.Option<AppCommand> =>
      Option.map(argument(TextLink, value), (link) => FollowLink.make({ link })),
  ],
  ["hide-copy-failure", always(HideCopyFailure.make({}))],
  [
    "notices",
    ([, value]): Option.Option<AppCommand> =>
      Option.map(argument(Schema.Literals(["open", "close"]), value), (shown) =>
        OpenNotices.make({ open: shown === "open" })
      ),
  ],
  [
    "follow-notice",
    ([, value]): Option.Option<AppCommand> =>
      Option.map(argument(NoticeAction, value), (action) => FollowNotice.make({ action })),
  ],
  ["state", always(State.make({}))],
  ["logout", always(Logout.make({}))],
  ["more", always(MoreTransactions.make({}))],
  ["cancel", always(Cancel.make({}))],
  ["saved", always(RecoveryCodeSaved.make({}))],
  ["reopen-whatsapp", always(ReopenWhatsApp.make({}))],
  ["retry-disclosure", always(RetryDisclosure.make({}))],
  ["privacy-policy", always(OpenPrivacyPolicy.make({}))],
  ["recover", always(OpenRecovery.make({}))],
  ["copy-recovery-code", always(CopyRecoveryCode.make({}))],
  ["refresh", always(RefreshDashboard.make({}))],
  ["clear-filters", always(ClearFilters.make({}))],
  ["save", always(SaveCorrection.make({}))],
  ["back", always(LeaveCorrection.make({}))],
  ["delete", always(AskDeletion.make({}))],
  ["retry-correction", always(RetryCorrection.make({}))],
  [
    "correct",
    ([, value]): Option.Option<AppCommand> =>
      Option.map(argument(TransactionId, value), (id) => OpenCorrection.make({ id })),
  ],
  [
    "hide-correction-failure",
    ([, value]): Option.Option<AppCommand> =>
      Option.map(Option.fromUndefinedOr(value), (key) => HideCorrectionFailure.make({ key })),
  ],
  [
    "panel",
    ([, value]): Option.Option<AppCommand> =>
      value === "close"
        ? Option.some(OpenHistoryPanel.make({ panel: Option.none() }))
        : Option.map(argument(HistoryPanel, value), (panel) =>
            OpenHistoryPanel.make({ panel: Option.some(panel) })
          ),
  ],
  [
    "answer",
    ([, value]): Option.Option<AppCommand> =>
      Option.map(argument(Schema.Literals(["accept", "cancel"]), value), (answer) =>
        AnswerQuestion.make({ accepted: answer === "accept" })
      ),
  ],
  ["confirm", always(ConfirmReview.make({}))],
  ["skip", always(SkipReview.make({}))],
  ["undo-skip", always(UndoSkip.make({}))],
  ["leave-reviews", always(LeaveReviews.make({}))],
  ["retry-review", always(RetryReview.make({}))],
  [
    "hide-review-failure",
    ([, value]): Option.Option<AppCommand> =>
      Option.map(argument(NeedsReviewItemId, value), (id) => HideReviewFailure.make({ id })),
  ],
  [
    "review-fact",
    ([, value]): Option.Option<AppCommand> =>
      value === "close"
        ? Option.some(OpenReviewFact.make({ fact: Option.none() }))
        : Option.map(argument(ReviewFact, value), (fact) =>
            OpenReviewFact.make({ fact: Option.some(fact) })
          ),
  ],
  [
    "search-currency",
    ([, value]): Option.Option<AppCommand> =>
      Option.map(Option.fromUndefinedOr(value), (text) => SearchCurrency.make({ text })),
  ],
  [
    "retry-upload",
    ([, value]): Option.Option<AppCommand> =>
      Option.map(argument(StatementSubmissionId, value), (id) => RetryUpload.make({ id })),
  ],
  [
    "dismiss-upload",
    ([, value]): Option.Option<AppCommand> =>
      Option.map(argument(StatementSubmissionId, value), (id) => DismissUpload.make({ id })),
  ],
  [
    "hide-upload-failure",
    ([, value]): Option.Option<AppCommand> =>
      Option.map(argument(StatementSubmissionId, value), (id) => HideUploadFailure.make({ id })),
  ],
  [
    "upload-window",
    ([, value]): Option.Option<AppCommand> => {
      if (value === "close") return Option.some(OpenUploadWindow.make({ window: Option.none() }));

      if (value === "sources") {
        return Option.some(OpenUploadWindow.make({ window: Option.some(SourcesWindow.make({})) }));
      }

      if (value === "camera-denied") {
        return Option.some(
          OpenUploadWindow.make({ window: Option.some(CameraDeniedWindow.make({})) })
        );
      }

      return Option.map(argument(StatementSubmissionId, value), (id) =>
        OpenUploadWindow.make({ window: Option.some(RecordedWindow.make({ id })) })
      );
    },
  ],
  ["record", always(RecordDraft.make({}))],
  ["retry-recording", always(RetryRecording.make({}))],
  [
    "hide-failure",
    ([, value]): Option.Option<AppCommand> =>
      Option.fromUndefinedOr(value).pipe(Option.map((retryKey) => HideFailure.make({ retryKey }))),
  ],
  [
    "detail",
    ([, value]): Option.Option<AppCommand> =>
      value === "close"
        ? Option.some(OpenDetail.make({ detail: Option.none() }))
        : argument(Detail, value).pipe(
            Option.map((detail) => OpenDetail.make({ detail: Option.some(detail) }))
          ),
  ],
  [
    "open",
    ([, value]): Option.Option<AppCommand> =>
      argument(RouteName, value).pipe(Option.map((name) => Open.make({ route: routeNamed(name) }))),
  ],
  [
    "period",
    ([, value]): Option.Option<AppCommand> =>
      Option.map(argument(DashboardPeriod, value), (period) => SelectPeriod.make({ period })),
  ],
  [
    "focus",
    ([, currency, category]): Option.Option<AppCommand> =>
      Option.map(argument(FocusedBar, { currency, category }), (bar) => FocusBar.make({ bar })),
  ],
  [
    "category",
    ([, value]): Option.Option<AppCommand> =>
      Option.map(argument(CategoryId, value), (category) => OpenCategory.make({ category })),
  ],
  [
    "intent",
    ([, value]): Option.Option<AppCommand> =>
      Option.map(argument(Intent, value), (intent) => ChooseIntent.make({ intent })),
  ],
  [
    "consent",
    ([, value]): Option.Option<AppCommand> =>
      Option.map(argument(Acceptance, value), (answer) =>
        AcceptConsent.make({ accepted: answer === "accept" })
      ),
  ],
  ["unlock", always(Unlock.make({}))],
  [
    "offer",
    ([, value]): Option.Option<AppCommand> =>
      Option.map(argument(Acceptance, value), (answer) =>
        AnswerOffer.make({ accepted: answer === "accept" })
      ),
  ],
  [
    "protection",
    ([, value]): Option.Option<AppCommand> =>
      Option.map(argument(Toggle, value), (toggle) =>
        SetProtection.make({ enabled: toggle === "on" })
      ),
  ],
  [
    "presence",
    ([, value]): Option.Option<AppCommand> =>
      Option.map(argument(Presence, value), (presence) => ChangePresence.make({ presence })),
  ],
  [
    "sensor",
    ([, value]): Option.Option<AppCommand> =>
      Option.map(argument(SensorAnswer, value), (answer) => SensorAnswers.make({ answer })),
  ],
  [
    "continue",
    (input): Option.Option<AppCommand> =>
      Option.all({
        method: argument(LoginMethod, input[1]),
        as: Option.flatMap(flagValue(input, "--as"), Schema.decodeUnknownOption(FixtureName)),
      }).pipe(
        Option.map(({ method, as }) =>
          method === "whatsapp"
            ? ContinueWithWhatsApp.make({ as })
            : Continue.make({ provider: method, as })
        )
      ),
  ],
  [
    "login",
    (input): Option.Option<AppCommand> =>
      flagValue(input, "--as").pipe(
        Option.flatMap(Schema.decodeUnknownOption(FixtureName)),
        Option.map((as) => Login.make({ as }))
      ),
  ],
]);

const draftFlags = new Map<string, keyof DraftChanges>([
  ["--direction", "direction"],
  ["--amount", "amount"],
  ["--day", "day"],
  ["--category", "category"],
  ["--counterparty", "counterparty"],
  ["--notes", "notes"],
]);

const unsetDraftValues: Readonly<Partial<Record<keyof DraftChanges, string>>> = {
  day: "today",
  category: "automatic",
};

const factFlags = new Map<string, keyof FactChanges>([
  ["--amount", "amount"],
  ["--currency", "currency"],
  ["--direction", "direction"],
  ["--day", "day"],
  ["--category", "category"],
  ["--counterparty", "counterparty"],
]);

const filterFlags = new Map<string, keyof FilterChanges>([
  ["--text", "text"],
  ["--period", "period"],
  ["--direction", "direction"],
  ["--category", "category"],
]);

const unsetFilterValues: Readonly<Partial<Record<keyof FilterChanges, string>>> = {
  period: "all",
  direction: "all",
  category: "all",
};

const parseChanges = <Changes, Field extends string>(
  [, ...flags]: ReadonlyArray<string>,
  {
    schema,
    fields,
    unset,
  }: Readonly<{
    schema: Schema.Decoder<Changes>;
    fields: ReadonlyMap<string, Field>;
    unset: Readonly<Partial<Record<Field, string>>>;
  }>
): Option.Option<Changes> => {
  const pairs = Arr.chunksOf(flags, 2)
    .filter(([flag]) => flag !== "--socket")
    .map(([flag, value]) => ({ field: fields.get(flag), value }));

  const changes = pairs.flatMap(({ field, value }) =>
    field === undefined || value === undefined
      ? []
      : [[field, value === unset[field] ? null : value] as const]
  );

  return changes.length === pairs.length
    ? argument(schema, Object.fromEntries(changes))
    : Option.none();
};

commandParsers.set("draft", (input) =>
  parseChanges(input, { schema: DraftChanges, fields: draftFlags, unset: unsetDraftValues }).pipe(
    Option.map((changes) => EditDraft.make({ changes }))
  )
);

commandParsers.set("review", (input) =>
  parseChanges(input, {
    schema: FactChanges,
    fields: factFlags,
    unset: { category: "automatic" },
  }).pipe(Option.map((changes) => EditReview.make({ changes })))
);

commandParsers.set("filter", (input) =>
  parseChanges(input, {
    schema: FilterChanges,
    fields: filterFlags,
    unset: unsetFilterValues,
  }).pipe(Option.map((changes) => ChangeFilters.make({ changes })))
);

const groupNamed = (input: ReadonlyArray<string>): Option.Option<BudgetGroupKey> =>
  Option.all({ name: flagValue(input, "--group"), currency: flagValue(input, "--currency") }).pipe(
    Option.flatMap((group) => argument(BudgetGroupKey, group))
  );

const hasOnlyFlags = ([, ...flags]: ReadonlyArray<string>, known: ReadonlyArray<string>): boolean =>
  Arr.chunksOf(flags, 2).every(
    ([flag = "", value]) => value !== undefined && [...known, "--socket"].includes(flag)
  );

const whenGiven = <A>(
  input: ReadonlyArray<string>,
  flag: string,
  parsed: Option.Option<A>
): Option.Option<Option.Option<A>> =>
  Option.isNone(flagValue(input, flag))
    ? Option.some(Option.none())
    : Option.map(parsed, Option.some);

const groupFlags = new Map<string, keyof BudgetGroupChanges>([
  ["--name", "name"],
  ["--currency", "currency"],
]);

const monthOffset = (value: Parameters<typeof argument>[1]): Option.Option<number> =>
  Option.map(argument(Schema.Literals(["previous", "next"]), value), (month) =>
    month === "next" ? 1 : -1
  );

const budgetParsers: ReadonlyArray<readonly [string, CommandParser]> = [
  ["save-budget", always(SaveBudget.make({}))],
  ["close-budget", always(CloseBudget.make({}))],
  ["budget-movements", always(OpenBudgetMovements.make({}))],
  ["delete-budget", always(DeleteBudget.make({}))],
  ["delete-budget-group", always(DeleteBudgetGroup.make({}))],
  ["retry-budget", always(RetryBudgetEdit.make({}))],
  [
    "hide-budget-failure",
    ([, value]): Option.Option<AppCommand> =>
      Option.map(Option.fromUndefinedOr(value), (key) => HideBudgetFailure.make({ key })),
  ],
  ["save-budget-group", always(SaveBudgetGroup.make({}))],
  [
    "budget-group-draft",
    (input): Option.Option<AppCommand> =>
      parseChanges(input, {
        schema: BudgetGroupChanges,
        fields: groupFlags,
        unset: {},
      }).pipe(Option.map((changes) => EditBudgetGroup.make({ changes }))),
  ],
  [
    "budget-month",
    ([, value]): Option.Option<AppCommand> =>
      Option.map(monthOffset(value), (offset) => ChangeBudgetMonth.make({ offset })),
  ],
  [
    "budget-group",
    ([, name, currency]): Option.Option<AppCommand> =>
      name === "close"
        ? Option.some(OpenBudgetGroup.make({ group: Option.none() }))
        : Option.map(argument(BudgetGroupKey, { name, currency }), (group) =>
            OpenBudgetGroup.make({ group: Option.some(group) })
          ),
  ],
  [
    "budget",
    ([, category, currency]): Option.Option<AppCommand> =>
      Option.map(argument(BudgetKey, { category, currency }), (budget) =>
        OpenBudget.make({ budget })
      ),
  ],
  [
    "budget-window",
    ([, value]): Option.Option<AppCommand> =>
      value === "close"
        ? Option.some(OpenBudgetWindow.make({ window: Option.none() }))
        : Option.map(argument(BudgetWindow, value), (window) =>
            OpenBudgetWindow.make({ window: Option.some(window) })
          ),
  ],
  [
    "new-budget",
    (input): Option.Option<AppCommand> =>
      Option.all({
        group: whenGiven(input, "--group", groupNamed(input)),
        category: whenGiven(
          input,
          "--category",
          Option.all({
            category: flagValue(input, "--category"),
            currency: flagValue(input, "--currency"),
          }).pipe(Option.flatMap((budget) => argument(BudgetKey, budget)))
        ),
      }).pipe(
        Option.filter(() => hasOnlyFlags(input, ["--group", "--category", "--currency"])),
        Option.map((from) => NewBudget.make(from))
      ),
  ],
  [
    "budget-draft",
    (input): Option.Option<AppCommand> =>
      whenGiven(input, "--group", groupNamed(input)).pipe(
        Option.filter(() =>
          hasOnlyFlags(input, ["--amount", "--category", "--group", "--currency"])
        ),
        Option.flatMap((named) =>
          argument(
            BudgetChanges,
            Object.fromEntries([
              ...Option.toArray(flagValue(input, "--amount")).map((amount) => ["amount", amount]),
              ...Option.toArray(flagValue(input, "--category")).map((id) => ["category", id]),
              ...Option.toArray(named).map((group) => ["group", group]),
            ])
          )
        ),
        Option.map((changes) => EditBudget.make({ changes }))
      ),
  ],
];

budgetParsers.forEach(([name, parse]) => commandParsers.set(name, parse));

const keyed =
  (make: (key: string) => AppCommand): CommandParser =>
  ([, value]) =>
    Option.map(Option.fromUndefinedOr(value), make);

const recurringFlags = new Map<string, keyof RecurringDraftChanges>([
  ["--name", "name"],
  ["--kind", "kind"],
  ["--category", "category"],
  ["--amount-mode", "amountMode"],
  ["--amount", "amount"],
  ["--currency", "currency"],
  ["--frequency", "frequency"],
  ["--day", "day"],
  ["--end", "end"],
]);

const monthDaysFlag = "--month-days";

const MonthDays = Schema.Struct({ monthDays: RecurringDraft.fields.monthDays });

const parseRecurringDraft: CommandParser = (input) => {
  const at = input.indexOf(monthDaysFlag);
  const others = at === -1 ? input : input.toSpliced(at, 2);

  const days = Option.map(flagValue(input, monthDaysFlag), (text) => ({
    monthDays: text.split(",").map((day) => (day === "last" ? day : Number(day))),
  }));

  return Option.all({
    changes: parseChanges(others, {
      schema: RecurringDraftChanges,
      fields: recurringFlags,
      unset: { category: "none", end: "never" },
    }),
    monthDays:
      at === -1 ? Option.some({}) : Option.flatMap(days, (each) => argument(MonthDays, each)),
  }).pipe(
    Option.map(({ changes, monthDays }) =>
      EditRecurring.make({ changes: { ...changes, ...monthDays } })
    )
  );
};

const unless = <A>(
  value: Parameters<typeof argument>[1],
  { none, schema }: Readonly<{ none: string; schema: Schema.Decoder<A> }>
): Option.Option<Option.Option<A>> =>
  value === none ? Option.some(Option.none()) : Option.map(argument(schema, value), Option.some);

const recurringParsers: ReadonlyArray<readonly [string, CommandParser]> = [
  ["close-recurring", always(CloseRecurringForm.make({}))],
  ["recurring-draft", parseRecurringDraft],
  [
    "recurring-day",
    ([, value]): Option.Option<AppCommand> =>
      Option.map(unless(value, { none: "all", schema: RecurringDate }), (day) =>
        PickRecurringDay.make({ day })
      ),
  ],
  [
    "recurring-form",
    ([, value]): Option.Option<AppCommand> =>
      Option.map(unless(value, { none: "new", schema: Schema.String }), (payment) =>
        OpenRecurringForm.make({ payment })
      ),
  ],
  [
    "recurring-form-window",
    ([, value]): Option.Option<AppCommand> =>
      Option.map(unless(value, { none: "close", schema: RecurringFormWindow }), (window) =>
        OpenRecurringFormWindow.make({ window })
      ),
  ],
  [
    "save-recurring",
    (input): Option.Option<AppCommand> =>
      whenGiven(
        input,
        "--scope",
        Option.flatMap(flagValue(input, "--scope"), (scope) => argument(RecurringScope, scope))
      ).pipe(
        Option.filter(() => hasOnlyFlags(input, ["--scope"])),
        Option.map((scope) => SaveRecurring.make({ scope }))
      ),
  ],
  ["undo-recurring", always(UndoRecurringEdit.make({}))],
  ["retry-recurring", always(RetryRecurringEdit.make({}))],
  ["unmark-payment", keyed((key) => UnmarkPayment.make({ key }))],
  ["stop-recurring", keyed((key) => StopRecurring.make({ key }))],
  ["hide-recurring-failure", always(HideRecurringFailure.make({}))],
  [
    "recurring-month",
    ([, value]): Option.Option<AppCommand> =>
      Option.map(monthOffset(value), (offset) => ChangeRecurringMonth.make({ offset })),
  ],
  [
    "recurring-window",
    ([, window, key]): Option.Option<AppCommand> =>
      window === "close"
        ? Option.some(OpenRecurringWindow.make({ opened: Option.none() }))
        : Option.map(argument(OpenedRecurring, { window, key }), (opened) =>
            OpenRecurringWindow.make({ opened: Option.some(opened) })
          ),
  ],
  [
    "answer-detected",
    ([, series = "", answer]): Option.Option<AppCommand> =>
      Option.map(argument(Schema.Literals(["confirm", "dismiss"]), answer), (given) =>
        AnswerDetected.make({ series, confirmed: given === "confirm" })
      ),
  ],
  [
    "mark-payment",
    ([, key, transaction]): Option.Option<AppCommand> =>
      argument(MarkPayment.mapFields(Struct.omit(["_tag"])), {
        key,
        transaction: transaction === "none" ? null : transaction,
      }).pipe(Option.map((marked) => MarkPayment.make(marked))),
  ],
];

recurringParsers.forEach(([name, parse]) => commandParsers.set(name, parse));

const loggingInWith =
  (command: typeof EraseAccount | typeof RenewConsent): CommandParser =>
  (input) =>
    Option.map(
      Option.all({
        method: argument(LoginMethod, input[1]),
        as: Option.flatMap(flagValue(input, "--as"), Schema.decodeUnknownOption(FixtureName)),
      }),
      (login) => command.make(login)
    );

const accountParsers: ReadonlyArray<readonly [string, CommandParser]> = [
  [
    "account-window",
    ([, value]): Option.Option<AppCommand> =>
      Option.map(unless(value, { none: "close", schema: AccountWindow }), (window) =>
        OpenAccountWindow.make({ window })
      ),
  ],
  [
    "account-tick",
    ([, value]): Option.Option<AppCommand> =>
      Option.map(argument(Toggle, value), (toggle) =>
        TickAccount.make({ ticked: toggle === "on" })
      ),
  ],
  ["withdraw-consent", always(WithdrawConsent.make({}))],
  ["retry-withdrawal", always(RetryWithdrawal.make({}))],
  ["hide-withdrawal-failure", always(HideWithdrawalFailure.make({}))],
  ["erase-account", loggingInWith(EraseAccount)],
  ["renew-consent", loggingInWith(RenewConsent)],
  ["acknowledge-erasure", always(AcknowledgeErasure.make({}))],
  ["write-to-fidy", always(WriteToFidy.make({}))],
];

accountParsers.forEach(([name, parse]) => commandParsers.set(name, parse));

const parseCommand = (input: ReadonlyArray<string>): Option.Option<AppCommand> =>
  Option.fromUndefinedOr(commandParsers.get(input[0] ?? "")).pipe(
    Option.flatMap((parse) => parse(input))
  );

const pickAnswer = Effect.fnUntraced(function* (file: string) {
  if (file === "cancel") return CancelPicking.make({});

  if (file === "deny") return DenyCamera.make({});

  if (file === "fail") return FailPicking.make({});

  const files = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  return PickFile.make({
    file: { name: path.basename(file), bytes: yield* files.readFile(file) },
  });
});

const parseUpload = Effect.fnUntraced(function* (input: ReadonlyArray<string>) {
  const source = argument(FileSource, input[1]);
  const file = flagValue(input, "--file");

  if (Option.isNone(source) || Option.isNone(file)) return Option.none<AppCommand>();

  const answer = yield* pickAnswer(file.value).pipe(
    Effect.tapError(() => Console.error(`The file could not be read: ${file.value}`)),
    Effect.option
  );

  return Option.map(answer, (picked: PickAnswer): AppCommand =>
    PickAndUpload.make({ source: source.value, answer: picked })
  );
});

const Seeding = Schema.Union([
  Schema.Struct({ receipt: Schema.NonEmptyString }),
  Schema.Struct({ as: FixtureName, ledger: Schema.NonEmptyString }),
  Schema.Struct({ as: FixtureName, reviews: Schema.NonEmptyString }),
  Schema.Struct({ as: FixtureName, recurring: Schema.NonEmptyString }),
  Schema.Struct({ as: FixtureName, notices: Schema.NonEmptyString }),
]);

const SeedOutput = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({ seeded: Seeding }),
    Schema.Struct({ error: Schema.Literal("Unavailable") }),
  ])
);

const seed = Effect.gen(function* () {
  const request = argument(Seeding, {
    as: Option.getOrUndefined(flagValue(args, "--as")),
    receipt: Option.getOrUndefined(flagValue(args, "--receipt")),
    reviews: Option.getOrUndefined(flagValue(args, "--reviews")),
    recurring: Option.getOrUndefined(flagValue(args, "--recurring")),
    notices: Option.getOrUndefined(flagValue(args, "--notices")),
    ledger: Option.getOrUndefined(flagValue(args, "--ledger")),
  });

  if (Option.isNone(request)) {
    yield* Console.error(usage);
    process.exitCode = 2;

    return;
  }

  const seeded = yield* postToFixture({
    client: yield* HttpClient.HttpClient,
    url: new URL("/seed", yield* fixtureOrigin),
    body: request.value,
  }).pipe(
    Effect.tapErrorTag("FixtureRefused", ({ status }) =>
      Effect.logWarning("The fixture refused to seed", { status })
    ),
    Effect.tapErrorTag("HttpClientError", (failure) =>
      Effect.logWarning("The fixture was not seeded", failureDiagnostic(failure))
    ),
    Effect.as(true),
    Effect.orElseSucceed(() => false)
  );

  if (!seeded) process.exitCode = 1;

  yield* Console.log(
    yield* Schema.encodeEffect(SeedOutput)(
      seeded ? { seeded: request.value } : { error: "Unavailable" }
    )
  );
});

const headlessOnly = (command: AppCommand): boolean => Predicate.isTagged(command, "sensor");

const client = Effect.gen(function* () {
  const command = verb === "upload" ? yield* parseUpload(args) : parseCommand(args);

  if (Option.isNone(command) || (remote && headlessOnly(command.value))) {
    yield* Console.error(usage);
    process.exitCode = 2;

    return;
  }

  const output = yield* (
    remote
      ? sendRemoteCommand(command.value, { fixtureOrigin: yield* fixtureOrigin, port: bridgePort })
      : sendCommand(command.value)
  ).pipe(
    Effect.catchTag("HostFailure", ({ reason }) =>
      Effect.sync(() => {
        process.exitCode = 1;

        return { error: reason };
      })
    )
  );

  yield* Console.log(yield* Schema.encodeEffect(CommandOutput)(output));
});

const hostTransport = socket.pipe(
  Effect.map((unix) => {
    const init: BunFetchRequestInit = { unix };

    return FetchHttpClient.layer.pipe(
      Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, init))
    );
  }),
  Layer.unwrap
);

const program = Effect.gen(function* () {
  if (verb === "host") return yield* host;

  if (verb === "seed") return yield* seed;

  return yield* client;
});

BunRuntime.runMain(
  program.pipe(
    Effect.provide(
      (verb === "host" || verb === "seed" || remote ? nativeHttpClient : hostTransport).pipe(
        Layer.provideMerge(BunServices.layer)
      )
    )
  )
);
