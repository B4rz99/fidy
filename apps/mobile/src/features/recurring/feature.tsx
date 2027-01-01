import { useAtomMount, useAtomValue } from "@effect/atom-react";
import { Effect, Option, Predicate } from "effect";
import { Atom } from "effect/reactivity";
import { type JSX, useState } from "react";
import { View } from "react-native";
import { appLockAtom } from "@/features/app-lock/model";
import { todayAtom } from "@/features/quick-record/model";
import { run } from "@/native/app-runtime";
import { Navigator } from "@/navigation/navigator";
import { type AppRoute, Presupuestos, Recurrentes } from "@/navigation/routes";
import { CalendarIcon } from "@/ui/icon";
import { IconButton } from "@/ui/icon-button";
import { usePalette } from "@/ui/theme";
import { Toast } from "@/ui/toast";
import type {
  OpenedRecurring,
  RecurringEditing,
  RecurringForm,
  RecurringFormView,
  RecurringOutcome,
  RecurringScope,
  RecurringWindowView,
} from "./contract";
import { RecurringFormScreen, type RecurringFormScreenProps } from "./form-screen";
import { RecurringModel } from "./model";
import { recurringFormViewAtom, recurringViewAtom } from "./presentation";
import { RecurringScreen, type RecurringScreenProps } from "./screen";
import { latestRecurringEdit, recurringAtom, recurringEditingAtom } from "./state";
import { recurringWindowViewAtom } from "./window-view";
import { RecurringWindows } from "./windows";

const withModel = (
  use: (model: RecurringModel["Service"]) => Effect.Effect<void>
): Effect.Effect<void, never, RecurringModel> =>
  RecurringModel.pipe(Effect.service, Effect.flatMap(use));

const go = (route: AppRoute): void =>
  run(
    Navigator.pipe(
      Effect.service,
      Effect.flatMap((navigator) => navigator.open(route))
    )
  );

const changeMonth = (offset: number): void => run(withModel((model) => model.changeMonth(offset)));

const pickDay: RecurringScreenProps["onPick"] = (day) =>
  run(withModel((model) => model.pickDay(day)));

const openWindow = (opened: Option.Option<OpenedRecurring>): void =>
  run(withModel((model) => model.openWindow(opened)));

const openForm = (payment: Option.Option<string>): void =>
  run(withModel((model) => model.openForm(payment)));

const edit: RecurringFormScreenProps["onEdit"] = (changes) =>
  run(withModel((model) => model.edit(changes)));

const openFormWindow: RecurringFormScreenProps["onOpenWindow"] = (window) =>
  run(withModel((model) => model.openFormWindow(window)));

const save = (scope: Option.Option<RecurringScope>): void =>
  run(withModel((model) => model.save(scope)));

const closeForm = (): void => run(withModel((model) => model.closeForm));

const undo = (): void => run(withModel((model) => model.undo));

const retry = (): void => run(withModel((model) => model.retry));

const hideFailure = (): void => run(withModel((model) => model.hideFailure));

const followedMonthAtom = Atom.make((get): void => {
  get(todayAtom);
  run(withModel((model) => model.followMonth));
});

const dotSize = 9;

export const RecurringButton = (): JSX.Element => {
  const palette = usePalette();

  const hasDetected = Option.exists(useAtomValue(recurringViewAtom), (view) => view.hasDetected);

  return (
    <View>
      <IconButton
        testID="open-recurring"
        label={hasDetected ? "Recurrentes, hay detectados" : "Recurrentes"}
        icon={CalendarIcon}
        onPress={() => go(Recurrentes.make({}))}
      />
      {hasDetected ? (
        <View
          style={{
            position: "absolute",
            top: dotSize,
            right: dotSize,
            width: dotSize,
            height: dotSize,
            borderRadius: dotSize,
            borderWidth: 1,
            borderColor: palette.primaryBorder,
            backgroundColor: palette.primary,
            pointerEvents: "none",
          }}
        />
      ) : null}
    </View>
  );
};

const OpenedWindow = ({
  opened: { window, key },
  view,
}: Readonly<{ opened: OpenedRecurring; view: RecurringWindowView }>): JSX.Element => (
  <RecurringWindows
    {...{ window, view }}
    reading={useAtomValue(recurringEditingAtom).readingCandidates}
    today={useAtomValue(todayAtom)}
    covered={useAtomValue(appLockAtom).covered}
    onOpenWindow={(next) => openWindow(Option.some({ window: next, key }))}
    onAnswer={(confirmed) => run(withModel((model) => model.answer({ series: key, confirmed })))}
    onMark={(transaction) => run(withModel((model) => model.mark({ key, transaction })))}
    onUnmark={() => run(withModel((model) => model.unmark(key)))}
    onEdit={() => openForm(Option.some(key))}
    onStop={() => run(withModel((model) => model.stop(key)))}
    onClose={() => openWindow(Option.none())}
  />
);

const latestFailed = ({ sent }: RecurringEditing): ReturnType<typeof latestRecurringEdit> =>
  Option.orElse(latestRecurringEdit({ sent, status: "Failed" }), () =>
    latestRecurringEdit({ sent, status: "Refused" })
  );

export const RecurringFeature = (): JSX.Element => {
  const editing = useAtomValue(recurringEditingAtom);
  const [refreshing, setRefreshing] = useState(false);

  useAtomMount(followedMonthAtom);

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
      <RecurringScreen
        state={useAtomValue(recurringAtom)}
        view={useAtomValue(recurringViewAtom)}
        today={useAtomValue(todayAtom)}
        failing={Option.isSome(latestFailed(editing))}
        refreshing={refreshing}
        onBack={() => go(Presupuestos.make({}))}
        onRefresh={refresh}
        onChangeMonth={changeMonth}
        onPick={pickDay}
        onNew={() => openForm(Option.none())}
        onOpen={(opened) => openWindow(Option.some(opened))}
      />
      {Option.match(
        Option.all({ opened: editing.opened, view: useAtomValue(recurringWindowViewAtom) }),
        { onNone: () => null, onSome: (shown) => <OpenedWindow {...shown} /> }
      )}
    </>
  );
};

type ShownForm = Readonly<{ form: RecurringForm; view: RecurringFormView }>;

const shownFormAtom = Atom.make((get): Option.Option<ShownForm> =>
  Option.all({ form: get(recurringEditingAtom).form, view: get(recurringFormViewAtom) }).pipe(
    Option.orElse(() =>
      get.self<Option.Option<ShownForm>>().pipe(
        Option.flatten,
        Option.map(({ form, view }) => ({ form: { ...form, window: Option.none() }, view }))
      )
    )
  )
);

export const RecurringFormFeature = (): JSX.Element => {
  const state = useAtomValue(recurringAtom);
  const today = useAtomValue(todayAtom);
  const { covered } = useAtomValue(appLockAtom);

  return (
    <View style={{ flex: 1, backgroundColor: usePalette().canvas }}>
      {Option.match(useAtomValue(shownFormAtom), {
        onNone: () => null,
        onSome: ({ form: { payment, draft, window }, view }) => (
          <RecurringFormScreen
            {...{ draft, window, view, today, covered }}
            isNew={Option.isNone(payment)}
            categories={Predicate.isTagged(state, "Ready") ? state.categories : []}
            onEdit={edit}
            onOpenWindow={openFormWindow}
            onSave={save}
            onBack={closeForm}
          />
        ),
      })}
    </View>
  );
};

const outcomeTitles: Readonly<Record<RecurringOutcome, string>> = {
  Confirmed: "Recurrente confirmado",
  Dismissed: "Recurrente descartado",
  Paid: "Marcado como pagado",
  Received: "Marcado como recibido",
  Transferred: "Marcada como hecha",
  Unmarked: "Marca quitada",
  Stopped: "Recurrente detenido",
  Created: "Recurrente guardado",
  Edited: "Cambios guardados",
};

export const RecurringToastFeature = (): JSX.Element => {
  const editing = useAtomValue(recurringEditingAtom);
  const { sent, confirmed } = editing;

  return (
    <Toast
      confirmation={{
        kind: "recurring",
        count: confirmed.count,
        title: outcomeTitles[confirmed.outcome],
        body: Option.none(),
      }}
      undo={Option.map(latestRecurringEdit({ sent, status: "Undoable" }), ({ key, outcome }) => ({
        id: key,
        title: outcomeTitles[outcome],
        testID: "undo-recurring",
        onPress: undo,
      }))}
      failure={Option.map(latestFailed(editing), ({ key, status }) => ({
        id: key,
        title: "No pudimos guardarlo",
        body: Option.none(),
        retry: Option.liftPredicate(
          { testID: "retry-recurring", onPress: retry },
          () => status === "Failed"
        ),
        tone: "error",
        onHide: hideFailure,
      }))}
      hiddenFailures={sent.filter(({ status }) => status === "FailureHidden").length}
    />
  );
};
