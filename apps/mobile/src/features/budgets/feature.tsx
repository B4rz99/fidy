import { useAtomMount, useAtomValue } from "@effect/atom-react";
import { Effect, Match, Option, Predicate } from "effect";
import { Atom } from "effect/reactivity";
import { useIsFocused } from "expo-router";
import { type JSX, useState } from "react";
import { BackHandler, View } from "react-native";
import { appLockAtom } from "@/features/app-lock/model";
import { todayAtom } from "@/features/quick-record/model";
import { run } from "@/native/app-runtime";
import { usePalette } from "@/ui/theme";
import { Toast } from "@/ui/toast";
import type {
  BudgetChanges,
  BudgetEditor,
  BudgetEditorView,
  BudgetGroupChanges,
  BudgetGroupKey,
  BudgetKey,
  BudgetOutcome,
  BudgetWindow,
  GroupView,
  SentBudgetEdit,
} from "./contract";
import { BudgetEditorScreen } from "./editor-screen";
import { BudgetsModel } from "./model";
import { budgetEditorViewAtom, budgetGroupDraftViewAtom, budgetViewAtom } from "./presentation";
import { BudgetsScreen, type BudgetsScreenProps } from "./screen";
import { budgetEditingAtom, budgetsAtom, nextUnsavedBudget } from "./state";
import { OpenedGroupWindow } from "./windows";

export { Balance, Meter } from "./figures";

const withModel = (
  use: (model: BudgetsModel["Service"]) => Effect.Effect<void>
): Effect.Effect<void, never, BudgetsModel> =>
  BudgetsModel.pipe(Effect.service, Effect.flatMap(use));

const changeMonth = (offset: number): void => run(withModel((model) => model.changeMonth(offset)));

const openGroup = (group: Option.Option<BudgetGroupKey>): void =>
  run(withModel((model) => model.openGroup(group)));

const openBudget = (budget: BudgetKey): void => run(withModel((model) => model.openBudget(budget)));

const startBudget: BudgetsScreenProps["onNewBudget"] = (from) =>
  run(withModel((model) => model.startBudget(from)));

const edit = (changes: BudgetChanges): void => run(withModel((model) => model.edit(changes)));

const openWindow = (window: Option.Option<BudgetWindow>): void =>
  run(withModel((model) => model.openWindow(window)));

const openMovements = (): void => run(withModel((model) => model.openMovements));

const save = (): void => run(withModel((model) => model.save));

const removeBudget = (): void => run(withModel((model) => model.removeBudget));

const close = (): void => run(withModel((model) => model.closeBudget));

const editGroup = (changes: BudgetGroupChanges): void =>
  run(withModel((model) => model.editGroup(changes)));

const saveGroup = (): void => run(withModel((model) => model.saveGroup));

const removeGroup = (): void => run(withModel((model) => model.removeGroup));

const retry = (): void => run(withModel((model) => model.retry));

const hideFailure = (key: string): void => run(withModel((model) => model.hideFailure(key)));

const monthLength = 7;

const thisMonthAtom = Atom.map(todayAtom, (day) => day.slice(0, monthLength));

const followedMonthAtom = Atom.make((get): void => {
  get(thisMonthAtom);
  run(withModel((model) => model.followMonth));
});

const systemBackAtom = Atom.make((get): void => {
  const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
    openGroup(Option.none());

    return true;
  });

  get.addFinalizer(() => subscription.remove());
});

const SystemBack = (): JSX.Element => {
  useAtomMount(systemBackAtom);

  return <></>;
};

const OpenedGroup = ({ group }: Readonly<{ group: GroupView }>): JSX.Element => {
  const { window, editor, currencyChange } = useAtomValue(budgetEditingAtom);
  const drafted = useAtomValue(budgetGroupDraftViewAtom);
  const { covered } = useAtomValue(appLockAtom);
  const focused = useIsFocused();

  return (
    <>
      {focused ? <SystemBack /> : null}
      {Option.match(
        focused && Option.isNone(editor) ? Option.all({ window, drafted }) : Option.none(),
        {
          onNone: () => null,
          onSome: (opened) => (
            <OpenedGroupWindow
              {...opened}
              currencyChange={currencyChange}
              count={group.count}
              covered={covered}
              onEditGroup={editGroup}
              onSaveGroup={saveGroup}
              onDelete={removeGroup}
              onOpenWindow={(next) => openWindow(Option.some(next))}
              onClose={() => openWindow(Option.none())}
            />
          ),
        }
      )}
    </>
  );
};

export const BudgetsFeature = (): JSX.Element => {
  const view = useAtomValue(budgetViewAtom);

  useAtomMount(followedMonthAtom);

  const [refreshing, setRefreshing] = useState(false);

  const refresh = (): void => {
    setRefreshing(true);
    run(
      withModel((model) => model.refresh).pipe(
        Effect.ensuring(Effect.sync(() => setRefreshing(false)))
      )
    );
  };

  return (
    <>
      <BudgetsScreen
        state={useAtomValue(budgetsAtom)}
        view={view}
        failing={Option.isSome(nextUnsavedBudget(useAtomValue(budgetEditingAtom)))}
        refreshing={refreshing}
        onRefresh={refresh}
        onChangeMonth={changeMonth}
        onOpenGroup={openGroup}
        onEditGroup={() => openWindow(Option.some("group-settings"))}
        onOpenBudget={openBudget}
        onNewBudget={startBudget}
      />
      {view.pipe(
        Option.flatMap(({ opened }) => opened),
        Option.match({
          onNone: () => null,
          onSome: (group) => <OpenedGroup group={group} />,
        })
      )}
    </>
  );
};

type ShownEditor = Readonly<{
  editor: BudgetEditor;
  view: BudgetEditorView;
  window: Option.Option<BudgetWindow>;
}>;

const shownEditorAtom = Atom.make((get): Option.Option<ShownEditor> => {
  const { editor, window } = get(budgetEditingAtom);

  return Option.all({ editor, view: get(budgetEditorViewAtom) }).pipe(
    Option.map((opened) => ({ ...opened, window })),
    Option.orElse(() =>
      get.self<Option.Option<ShownEditor>>().pipe(
        Option.flatten,
        Option.map((last) => ({ ...last, window: Option.none() }))
      )
    )
  );
});

export const BudgetFeature = (): JSX.Element => {
  const shown = useAtomValue(shownEditorAtom);
  const budgets = useAtomValue(budgetsAtom);
  const drafted = useAtomValue(budgetGroupDraftViewAtom);
  const { covered } = useAtomValue(appLockAtom);

  return (
    <View style={{ flex: 1, backgroundColor: usePalette().canvas }}>
      {Option.match(shown, {
        onNone: () => null,
        onSome: (opened) => (
          <BudgetEditorScreen
            {...opened}
            drafted={drafted}
            categories={Predicate.isTagged(budgets, "Ready") ? budgets.categories : []}
            covered={covered}
            onEdit={edit}
            onOpenWindow={openWindow}
            onEditGroup={editGroup}
            onSaveGroup={saveGroup}
            onOpenMovements={openMovements}
            onSave={save}
            onDelete={removeBudget}
            onBack={close}
          />
        ),
      })}
    </View>
  );
};

const outcomeTitles: Readonly<Record<BudgetOutcome, string>> = {
  BudgetSaved: "Presupuesto guardado",
  BudgetDeleted: "Presupuesto eliminado",
  GroupSaved: "Grupo guardado",
  GroupDeleted: "Grupo eliminado",
};

const failureTitle = ({ edit: failed }: SentBudgetEdit): string =>
  Match.value(failed).pipe(
    Match.tagsExhaustive({
      Saved: () => "No pudimos guardar el presupuesto",
      GroupChanged: () => "No pudimos guardar el grupo",
      Removed: () => "No pudimos eliminarlo",
    })
  );

export const BudgetToastFeature = (): JSX.Element => {
  const editing = useAtomValue(budgetEditingAtom);
  const { outcome, count } = editing.confirmed;

  return (
    <Toast
      confirmation={{
        kind: "budgeted",
        count,
        title: outcomeTitles[outcome],
        body: Option.none(),
      }}
      undo={Option.none()}
      failure={Option.map(nextUnsavedBudget(editing), (failed) => ({
        id: failed.key,
        title: failureTitle(failed),
        body: Option.none(),
        retry: Option.some({ testID: "retry-budget", onPress: retry }),
        tone: "error",
        onHide: () => hideFailure(failed.key),
      }))}
      hiddenFailures={editing.sent.filter(({ status }) => status === "FailureHidden").length}
    />
  );
};
