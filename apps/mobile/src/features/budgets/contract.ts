import {
  Budget,
  BudgetGroupName,
  BudgetMonth,
  Category,
  CategoryId,
  Currency,
} from "@fidy/server/client";
import { Schema, Struct } from "effect";
import { ChartTone } from "@/ui/category-tone";

const Money = Budget.fields.cap;

const BudgetId = Budget.fields.id;

export const PlannedBudget = Schema.Struct({
  id: BudgetId,
  category: CategoryId,
  group: BudgetGroupName,
  cap: Money,
  spent: Money,
});

export type PlannedBudget = typeof PlannedBudget.Type;

export const MonthPlan = Schema.Struct({
  budgets: Schema.Array(PlannedBudget),
  later: Schema.Array(PlannedBudget.mapFields(Struct.omit(["spent"]))),
  unplanned: Schema.Array(Schema.Struct({ category: CategoryId, spent: Money })),
  expenses: Schema.Array(Money),
});

export type MonthPlan = typeof MonthPlan.Type;

export const BudgetsSignedOut = Schema.TaggedStruct("SignedOut", {});

export const BudgetsLoading = Schema.TaggedStruct("Loading", { month: BudgetMonth });

export const BudgetsReady = Schema.TaggedStruct("Ready", {
  month: BudgetMonth,
  plan: Schema.toCodecJson(MonthPlan),
  categories: Schema.Array(Category),
  refreshFailed: Schema.Boolean,
});

export const BudgetsFailed = Schema.TaggedStruct("Failed", { month: BudgetMonth });

export const BudgetsState = Schema.Union([
  BudgetsSignedOut,
  BudgetsLoading,
  BudgetsReady,
  BudgetsFailed,
]);

export type BudgetsState = typeof BudgetsState.Type;

export const BudgetGroupKey = Schema.Struct({ name: BudgetGroupName, currency: Currency });

export type BudgetGroupKey = typeof BudgetGroupKey.Type;

export const BudgetKey = Schema.Struct({ category: CategoryId, currency: Currency });

export type BudgetKey = typeof BudgetKey.Type;

export const BudgetWindow = Schema.Literals([
  "category",
  "group",
  "new-group",
  "delete-budget",
  "group-settings",
  "currency",
  "confirm-currency",
  "delete-group",
]);

export type BudgetWindow = typeof BudgetWindow.Type;

const BudgetDraft = Schema.Struct({
  amount: Schema.String,
  group: Schema.OptionFromNullOr(BudgetGroupKey),
});

export const BudgetGroupDraft = Schema.Struct({ name: Schema.String, currency: Currency });

export type BudgetGroupDraft = typeof BudgetGroupDraft.Type;

export const BudgetEditor = Schema.Struct({
  id: BudgetId,
  month: BudgetMonth,
  currency: Currency,
  category: Schema.OptionFromNullOr(CategoryId),
  ...BudgetDraft.fields,
  groupChosen: Schema.Boolean,
  original: Schema.OptionFromNullOr(BudgetDraft),
});

export type BudgetEditor = typeof BudgetEditor.Type;

export const SavedBudget = Schema.TaggedStruct("Saved", {
  id: BudgetId,
  month: BudgetMonth,
  category: CategoryId,
  group: BudgetGroupName,
  cap: Money,
  created: Schema.Boolean,
  changed: Schema.Array(Schema.Literals(["cap", "groupName"])),
});

export type SavedBudget = typeof SavedBudget.Type;

export const ChangedGroup = Schema.TaggedStruct("GroupChanged", {
  month: BudgetMonth,
  group: BudgetGroupKey,
  to: BudgetGroupKey,
  members: Schema.NonEmptyArray(BudgetId),
});

export type ChangedGroup = typeof ChangedGroup.Type;

export const RemovedBudgets = Schema.TaggedStruct("Removed", {
  month: BudgetMonth,
  budgets: Schema.Array(BudgetId),
});

export type RemovedBudgets = typeof RemovedBudgets.Type;

export const BudgetEdit = Schema.Union([SavedBudget, ChangedGroup, RemovedBudgets]);

export type BudgetEdit = typeof BudgetEdit.Type;

export const SentBudgetEdit = Schema.Struct({
  key: Schema.String,
  edit: BudgetEdit,
  status: Schema.Literals(["Sending", "Failed", "FailureHidden"]),
  refused: Schema.Boolean,
});

export type SentBudgetEdit = typeof SentBudgetEdit.Type;

export const BudgetOutcome = Schema.Literals([
  "BudgetSaved",
  "BudgetDeleted",
  "GroupSaved",
  "GroupDeleted",
]);

export type BudgetOutcome = typeof BudgetOutcome.Type;

export const BudgetEditing = Schema.Struct({
  openedGroup: Schema.OptionFromNullOr(BudgetGroupKey),
  editor: Schema.OptionFromNullOr(BudgetEditor),
  window: Schema.OptionFromNullOr(BudgetWindow),
  groupDraft: Schema.OptionFromNullOr(BudgetGroupDraft),
  currencyChange: Schema.Literals(["Idle", "Sending", "Failed", "Refused"]),
  unanswered: Schema.OptionFromNullOr(SentBudgetEdit),
  sent: Schema.Array(SentBudgetEdit),
  confirmed: Schema.Struct({ outcome: BudgetOutcome, count: Schema.Int }),
});

export type BudgetEditing = typeof BudgetEditing.Type;

export const Figure = Schema.Struct({
  left: Schema.String,
  spent: Schema.String,
  rate: Schema.Finite,
  standing: Schema.Literals(["within", "near", "over"]),
});

export type Figure = typeof Figure.Type;

export const BudgetRow = Schema.Struct({
  category: Category,
  tone: ChartTone,
  currency: Currency,
  spent: Schema.String,
  figure: Figure,
  share: Schema.Finite,
});

export type BudgetRow = typeof BudgetRow.Type;

export const GroupView = Schema.Struct({
  ...BudgetGroupKey.fields,
  figure: Figure,
  budgets: Schema.Array(BudgetRow),
  count: Schema.Int,
});

export type GroupView = typeof GroupView.Type;

export const BudgetView = Schema.Struct({
  month: Schema.String,
  totals: Schema.Array(Schema.Struct({ currency: Currency, figure: Figure })),
  groups: Schema.Array(GroupView),
  unplanned: Schema.Array(
    Schema.Struct({ category: Category, currency: Currency, spent: Schema.String })
  ),
  opened: Schema.OptionFromNullOr(GroupView),
  hasLater: Schema.Boolean,
});

export type BudgetView = typeof BudgetView.Type;

export const BudgetEditorView = Schema.Struct({
  month: Schema.String,
  categories: Schema.Array(Category),
  groups: Schema.Array(BudgetGroupKey),
  spent: Schema.OptionFromNullOr(Schema.String),
  canSave: Schema.Boolean,
});

export type BudgetEditorView = typeof BudgetEditorView.Type;

export const BudgetGroupDraftView = Schema.Struct({
  ...BudgetGroupDraft.fields,
  unavailable: Schema.Array(Currency),
  usedIn: Schema.OptionFromNullOr(Currency),
  canSave: Schema.Boolean,
  change: Schema.String,
});

export type BudgetGroupDraftView = typeof BudgetGroupDraftView.Type;

export const ChangeBudgetMonth = Schema.TaggedStruct("budget-month", { offset: Schema.Int });

export const OpenBudgetGroup = Schema.TaggedStruct("budget-group", {
  group: Schema.OptionFromNullOr(BudgetGroupKey),
});

export const OpenBudget = Schema.TaggedStruct("budget", { budget: BudgetKey });

export const NewBudget = Schema.TaggedStruct("new-budget", {
  category: Schema.OptionFromNullOr(BudgetKey),
  group: Schema.OptionFromNullOr(BudgetGroupKey),
});

export type NewBudgetFrom = Omit<typeof NewBudget.Type, "_tag">;

export const BudgetChanges = Schema.Struct({
  amount: Schema.optionalKey(Schema.String),
  category: Schema.optionalKey(CategoryId),
  group: Schema.optionalKey(BudgetGroupKey),
});

export type BudgetChanges = typeof BudgetChanges.Type;

export const EditBudget = Schema.TaggedStruct("budget-draft", { changes: BudgetChanges });

export const OpenBudgetWindow = Schema.TaggedStruct("budget-window", {
  window: Schema.OptionFromNullOr(BudgetWindow),
});

export const SaveBudget = Schema.TaggedStruct("save-budget", {});

export const CloseBudget = Schema.TaggedStruct("close-budget", {});

export const OpenBudgetMovements = Schema.TaggedStruct("budget-movements", {});

export const DeleteBudget = Schema.TaggedStruct("delete-budget", {});

export const BudgetGroupChanges = Schema.Struct({
  name: Schema.optionalKey(Schema.String),
  currency: Schema.optionalKey(Currency),
});

export type BudgetGroupChanges = typeof BudgetGroupChanges.Type;

export const EditBudgetGroup = Schema.TaggedStruct("budget-group-draft", {
  changes: BudgetGroupChanges,
});

export const SaveBudgetGroup = Schema.TaggedStruct("save-budget-group", {});

export const DeleteBudgetGroup = Schema.TaggedStruct("delete-budget-group", {});

export const RetryBudgetEdit = Schema.TaggedStruct("retry-budget", {});

export const HideBudgetFailure = Schema.TaggedStruct("hide-budget-failure", {
  key: Schema.String,
});

export const BudgetsCommand = Schema.Union([
  ChangeBudgetMonth,
  OpenBudgetGroup,
  OpenBudget,
  NewBudget,
  EditBudget,
  OpenBudgetWindow,
  SaveBudget,
  CloseBudget,
  OpenBudgetMovements,
  DeleteBudget,
  EditBudgetGroup,
  SaveBudgetGroup,
  DeleteBudgetGroup,
  RetryBudgetEdit,
  HideBudgetFailure,
]);
