import { Alert, AlertDescription } from "@/ui/components/alert";
import { BudgetWriteFeedback } from "./write-feedback";
import { BudgetDeletion } from "./deletion";
import { AmountInput } from "@/ui/components/amount-input";
import { SearchableChoiceDropdown } from "@/ui/components/searchable-choice-dropdown";
import { Option, Schema } from "effect";
import { type FormEvent, type JSX, type RefCallback, useCallback, useRef, useState } from "react";
import { Currency, defaultBudgetGroup } from "@/transport/client";
import { formatMoneyInput, moneyInputError } from "@/transport/money-input";
import { Button } from "@/ui/components/button";
import { Input } from "@/ui/components/input";
import { Label } from "@/ui/components/label";
import { ChoiceDropdown } from "@/ui/components/choice-dropdown";
import { type BudgetDraft, type BudgetEdit, type GroupRecovery, type SaveState } from "./model";
import { currencyChoices } from "@/ui/currency-choices";

type EditorProps = Readonly<{
  draft: BudgetDraft;
  month: string;
  groups: ReadonlyArray<string>;
  groupCurrencies: ReadonlyArray<Readonly<{ group: string; currency: string }>>;
  disabled: boolean;
  onSubmit: (edit: BudgetEdit) => void;
  onClose: () => void;
  onRemove: () => void;
  onRefresh: () => void;
  groupRecovery: GroupRecovery;
  saveState: SaveState;
  writeAction: "save" | "delete";
}>;

const AmountField = ({
  amount,
  currency,
  onAmount,
  invalid,
  field,
}: Readonly<{
  amount: string;
  currency: string;
  onAmount: (value: string) => void;
  invalid: boolean;
  field: React.Ref<HTMLInputElement>;
}>): JSX.Element => {
  const error = invalid ? amountError({ amount, currency }) : Option.none();

  return (
    <div className="flex flex-col gap-2">
      <Label htmlFor="budget-cap">Presupuesto</Label>
      <AmountInput
        width="full"
        id="budget-cap"
        ref={field}
        validation="semantic"
        aria-invalid={Option.isSome(error) || undefined}
        aria-describedby={Option.isSome(error) ? "budget-cap-error" : undefined}
        required
        value={amount}
        onValueChange={onAmount}
      />
      {Option.match(error, {
        onNone: () => null,
        onSome: (message) => (
          <p id="budget-cap-error" role="alert" className="text-sm text-error-foreground">
            {message}
          </p>
        ),
      })}
    </div>
  );
};

const amountError = ({
  amount,
  currency,
}: Readonly<{ amount: string; currency: string }>): Option.Option<string> =>
  Option.match(Schema.decodeUnknownOption(Currency)(currency), {
    onNone: () => Option.some("Elige la moneda del grupo para validar el importe."),
    onSome: (code) => moneyInputError({ text: amount, currency: code }),
  });

const groupError = ({
  draft: { wholeGroup },
  groupCurrencies,
  group,
  currency,
}: Pick<EditorProps, "draft" | "groupCurrencies"> &
  Pick<EditorForm, "group" | "currency">): Option.Option<string> => {
  const name = group.trim();

  if (name.length === 0) return Option.some("Ingresa un nombre para el grupo.");

  if (Option.isNone(wholeGroup) || wholeGroup.value === name) return Option.none();

  return Option.map(
    Option.fromUndefinedOr(groupCurrencies.find((entry) => entry.group === name)),
    (used) =>
      `Ya tienes un grupo ${name}${used.currency === currency ? "" : ` en ${used.currency}`}.`
  );
};

const GroupCurrencyField = ({
  currency,
  disabled,
  onCurrency,
}: Readonly<{
  currency: string;
  disabled: boolean;
  onCurrency: (value: string) => void;
}>): JSX.Element => (
  <div className="flex flex-col gap-2">
    <Label htmlFor="budget-group-currency">Moneda del grupo</Label>
    <SearchableChoiceDropdown
      id="budget-group-currency"
      label="Moneda del grupo"
      value={currency}
      options={currencyChoices(Currency.literals)}
      disabled={disabled}
      width="full"
      onChange={onCurrency}
    />
  </div>
);

const GroupField = ({
  group,
  groups,
  disabled,
  onGroup,
  error,
  field,
  readOnly,
}: Readonly<{
  group: string;
  groups: ReadonlyArray<string>;
  disabled: boolean;
  onGroup: (value: string) => void;
  error: Option.Option<string>;
  field: React.Ref<HTMLInputElement>;
  readOnly: boolean;
}>): JSX.Element => (
  <>
    <div className="flex flex-col gap-2">
      <Label htmlFor="budget-group">Grupo</Label>
      <Input
        id="budget-group"
        ref={field}
        validation="semantic"
        aria-invalid={Option.isSome(error) || undefined}
        aria-describedby={Option.isSome(error) ? "budget-group-error" : undefined}
        required
        maxLength={64}
        readOnly={readOnly}
        value={group}
        onChange={(event) => onGroup(event.target.value)}
      />
      {Option.match(error, {
        onNone: () => null,
        onSome: (message) => (
          <p id="budget-group-error" role="alert" className="text-sm text-error-foreground">
            {message}
          </p>
        ),
      })}
    </div>
    {groups.length > 0 ? (
      <ChoiceDropdown
        id="existing-budget-group"
        label="Elegir un grupo existente"
        value={group}
        options={groups.map((value) => ({ value, label: value }))}
        disabled={disabled}
        width="full"
        leading={null}
        triggerLabel={Option.some("Elegir un grupo existente")}
        onChange={onGroup}
      />
    ) : null}
  </>
);

type EditorForm = Readonly<{
  amount: string;
  invalid: "amount" | "group" | "none";
  amountField: React.Ref<HTMLInputElement>;
  groupField: React.Ref<HTMLInputElement>;
  setAmount: (value: string) => void;
  currency: string;
  setCurrency: (value: string) => void;
  group: string;
  groupIssue: Option.Option<string>;
  onGroup: (value: string) => void;
  submit: (event: FormEvent<HTMLFormElement>) => void;
}>;

const useEditorCurrency = (
  draft: BudgetDraft,
  groupCurrencies: EditorProps["groupCurrencies"]
): Pick<EditorForm, "currency" | "setCurrency"> => {
  const savedCurrency = Option.map(draft.budget, (budget) => budget.cap.currency);

  const [currencyDraft, setCurrencyDraft] = useState(() => ({
    target: draft,
    value: Option.getOrElse(
      savedCurrency,
      () =>
        groupCurrencies.find((entry) => entry.group === defaultBudgetGroup(draft.category.id))
          ?.currency ?? "COP"
    ),
  }));

  const currency =
    Option.isSome(draft.wholeGroup) && currencyDraft.target !== draft
      ? Option.getOrElse(savedCurrency, () => currencyDraft.value)
      : currencyDraft.value;

  const setCurrency = (value: string): void => {
    setCurrencyDraft({ target: draft, value });
  };

  return { currency, setCurrency };
};

const invalidEditorField = ({
  amount,
  ...grouped
}: Parameters<typeof groupError>[0] & Pick<EditorForm, "amount">): EditorForm["invalid"] => {
  const { draft, currency } = grouped;

  if (Option.isNone(draft.wholeGroup) && Option.isSome(amountError({ amount, currency }))) {
    return "amount";
  }

  return Option.isSome(groupError(grouped)) ? "group" : "none";
};

const budgetEdit = ({
  draft,
  amount,
  currency,
  group,
}: Pick<EditorForm, "amount" | "currency" | "group"> &
  Readonly<{ draft: BudgetDraft }>): BudgetEdit => ({
  target: draft,
  amount,
  currency,
  groupName: group.trim(),
});

const useEditor = ({
  draft,
  groupCurrencies,
  disabled,
  onSubmit,
}: Pick<EditorProps, "draft" | "groupCurrencies" | "disabled" | "onSubmit">): EditorForm => {
  const amountField = useRef<HTMLInputElement>(null);
  const groupField = useRef<HTMLInputElement>(null);
  const [invalid, setInvalid] = useState<EditorForm["invalid"]>("none");

  const [amount, setAmount] = useState(() =>
    Option.match(draft.budget, {
      onNone: () => "",
      onSome: (budget) => formatMoneyInput(budget.cap),
    })
  );

  const [group, setGroup] = useState(() =>
    Option.match(draft.budget, {
      onNone: () => defaultBudgetGroup(draft.category.id),
      onSome: (budget) => budget.groupName,
    })
  );

  const { currency, setCurrency } = useEditorCurrency(draft, groupCurrencies);

  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();

    if (disabled) return;

    const issue = invalidEditorField({ draft, groupCurrencies, amount, currency, group });
    setInvalid(issue);

    if (issue === "none") onSubmit(budgetEdit({ draft, amount, currency, group }));
    else (issue === "amount" ? amountField : groupField).current?.focus();
  };

  const onGroup = (next: string): void => {
    setGroup(next);

    if (invalid === "group") setInvalid("none");

    if (Option.isSome(draft.wholeGroup)) return;

    const inherited = groupCurrencies.find((entry) => entry.group === next);

    if (inherited !== undefined) setCurrency(inherited.currency);
  };

  return {
    amount,
    invalid,
    amountField,
    groupField,
    currency,
    setCurrency,
    group,
    groupIssue:
      invalid === "group" ? groupError({ draft, groupCurrencies, group, currency }) : Option.none(),
    onGroup,
    submit,
    setAmount: (value): void => {
      setAmount(value);

      if (invalid === "amount") setInvalid("none");
    },
  };
};

export const BudgetEditor = (props: EditorProps): JSX.Element => {
  const { draft, disabled, onSubmit, onRemove, onRefresh, groupRecovery, saveState, writeAction } =
    props;

  const [deletionStep, setDeletionStep] = useState<"editing" | "reviewing" | "returning">(
    "editing"
  );

  const focusRemoval = useCallback<RefCallback<HTMLButtonElement>>(
    (button): void => {
      if (deletionStep === "returning") button?.focus();
    },
    [deletionStep]
  );

  const editor = useEditor({
    draft,
    groupCurrencies: props.groupCurrencies,
    disabled: disabled || blocksEditor(groupRecovery),
    onSubmit,
  });

  if (deletionStep === "reviewing") {
    return (
      <BudgetDeletion
        draft={draft}
        disabled={disabled}
        onCancel={() => setDeletionStep("returning")}
        onRemove={onRemove}
        onRefresh={onRefresh}
        saveState={writeAction === "delete" ? saveState : "idle"}
      />
    );
  }

  return (
    <EditorForm
      {...props}
      editor={editor}
      onDelete={() => setDeletionStep("reviewing")}
      onRemovalMount={focusRemoval}
    />
  );
};

const BudgetEditorFeedback = ({
  saveState,
  writeAction,
  onRefresh,
}: Pick<EditorProps, "saveState" | "writeAction" | "onRefresh">): JSX.Element => (
  <>
    {writeAction === "save" ? (
      <BudgetWriteFeedback inline={false} saveState={saveState} writeAction={writeAction} />
    ) : null}
    {saveState === "uncertain" ? (
      <Button type="button" variant="outline" onClick={onRefresh}>
        Actualizar presupuestos
      </Button>
    ) : null}
  </>
);

const groupRecoveryCopy = {
  required: "No pudimos guardar los cambios. Actualiza para comprobar la moneda guardada.",
  conflict: "El presupuesto cambió desde que abriste este editor.",
  refreshing: "Actualizando presupuestos…",
  retry: "No pudimos actualizar los presupuestos. Vuelve a intentarlo.",
  unavailable:
    "El grupo cambió o ya no está disponible. Tu nombre sigue en el campo Grupo para que puedas copiarlo antes de cerrar.",
} as const;

const focusGroupReview: RefCallback<HTMLOutputElement> = (node) => {
  const currency = node
    ?.closest("form")
    ?.querySelector<HTMLButtonElement>("#budget-group-currency");

  if (Option.exists(Option.fromNullishOr(currency), (trigger) => !trigger.disabled)) {
    currency?.focus();
  } else node?.focus();
};

const GroupRecoveryFeedback = ({
  state,
  saveState,
  currency,
  onRefresh,
}: Readonly<{
  state: Exclude<GroupRecovery, "idle">;
  saveState: SaveState;
  currency: Option.Option<string>;
  onRefresh: () => void;
}>): JSX.Element =>
  state === "review" ? (
    <Alert role="presentation" variant="information">
      <output ref={focusGroupReview} tabIndex={-1}>
        Moneda guardada: {Option.getOrElse(currency, () => "")}. Revisa el grupo antes de guardar.
      </output>
    </Alert>
  ) : (
    <Alert role="alert" variant="warning">
      <AlertDescription>
        <strong>
          {state === "required" && saveState === "uncertain"
            ? "No pudimos confirmar el guardado. Actualiza para comprobar el plan."
            : groupRecoveryCopy[state]}
        </strong>
      </AlertDescription>
      {state === "conflict" ? (
        <AlertDescription>
          Actualiza para ver la moneda guardada antes de volver a guardar. Conservaremos el nombre
          que escribiste.
        </AlertDescription>
      ) : null}
      {state === "unavailable" ? null : (
        <Button
          type="button"
          variant="outline"
          contentLayout="wrap"
          className="mt-2 justify-self-start"
          disabled={state === "refreshing"}
          onClick={onRefresh}
        >
          Actualizar presupuestos
        </Button>
      )}
    </Alert>
  );

type EditorFormProps = EditorProps &
  Readonly<{
    editor: EditorForm;
    onDelete: () => void;
    onRemovalMount: RefCallback<HTMLButtonElement>;
  }>;

const blocksEditor = (state: GroupRecovery): boolean => state !== "idle" && state !== "review";

const groupCurrencyAvailable = (
  props: Pick<EditorProps, "draft" | "groupCurrencies">,
  group: string
): boolean =>
  Option.isSome(props.draft.wholeGroup) ||
  !props.groupCurrencies.some((entry) => entry.group === group);

const GroupCurrencyGuidance = (): JSX.Element => (
  <p className="text-sm text-muted-foreground">
    Aplica desde este mes; los importes no se convierten.
  </p>
);

const EditorFields = ({
  draft,
  groups,
  groupCurrencies,
  disabled,
  groupRecovery,
  saveState,
  editor,
}: EditorFormProps): JSX.Element => {
  const {
    amount,
    setAmount,
    currency,
    setCurrency,
    group,
    groupIssue,
    onGroup,
    invalid,
    amountField,
    groupField,
  } = editor;

  const groupEditor = Option.isSome(draft.wholeGroup);
  const unavailable = groupRecovery === "unavailable";
  const updatingGroup = blocksEditor(groupRecovery) && !unavailable;
  const locked = disabled || unavailable;
  const showCurrency = groupCurrencyAvailable({ draft, groupCurrencies }, group);

  return (
    <fieldset disabled={disabled || updatingGroup} className="flex flex-col gap-4">
      {!groupEditor ? (
        <AmountField
          amount={amount}
          currency={currency}
          onAmount={setAmount}
          invalid={invalid === "amount"}
          field={amountField}
        />
      ) : null}
      <GroupField
        group={group}
        groups={groups}
        disabled={locked}
        onGroup={onGroup}
        error={groupIssue}
        field={groupField}
        readOnly={unavailable}
      />
      {showCurrency ? (
        <GroupCurrencyField currency={currency} disabled={locked} onCurrency={setCurrency} />
      ) : (
        <p className="text-sm text-muted-foreground">Moneda del grupo: {currency}</p>
      )}
      {groupEditor ? <GroupCurrencyGuidance /> : null}
      <Button type="submit" disabled={unavailable}>
        {saveState === "saving" ? "Guardando…" : "Guardar presupuesto"}
      </Button>
    </fieldset>
  );
};

const EditorForm = (props: EditorFormProps): JSX.Element => {
  const {
    draft,
    disabled,
    editor,
    groupRecovery,
    saveState,
    writeAction,
    onRefresh,
    onDelete,
    onRemovalMount,
  } = props;

  const removable = Option.isSome(draft.budget) && Option.isNone(draft.wholeGroup);

  return (
    <form
      noValidate
      onSubmit={editor.submit}
      className="flex flex-col gap-5"
      aria-label={`Configurar presupuesto de ${draft.category.label}`}
    >
      <EditorHeading {...props} />
      {groupRecovery === "idle" ? null : (
        <GroupRecoveryFeedback
          state={groupRecovery}
          saveState={saveState}
          currency={Option.map(draft.budget, (budget) => budget.cap.currency)}
          onRefresh={onRefresh}
        />
      )}
      <EditorFields {...props} />

      {groupRecovery === "idle" && editor.invalid === "none" ? (
        <BudgetEditorFeedback {...{ saveState, writeAction, onRefresh }} />
      ) : null}
      {removable ? (
        <Button
          ref={onRemovalMount}
          type="button"
          variant="destructive"
          contentLayout="wrap"
          disabled={disabled}
          onClick={onDelete}
        >
          Eliminar presupuesto
        </Button>
      ) : null}
    </form>
  );
};

const EditorHeading = ({
  draft,
  month,
  disabled,
  onClose,
}: Pick<EditorProps, "draft" | "month" | "disabled" | "onClose">): JSX.Element => (
  <>
    <div className="flex items-center justify-between gap-3">
      <h2 className="text-lg font-semibold">
        {Option.isNone(draft.wholeGroup) ? draft.category.label : "Configurar grupo"}
      </h2>
      <Button type="button" variant="ghost" onClick={onClose} disabled={disabled}>
        Cerrar
      </Button>
    </div>
    <p className="text-sm text-muted-foreground">Plan de {month}</p>
  </>
);
