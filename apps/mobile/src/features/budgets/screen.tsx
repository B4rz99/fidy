import { Option, Predicate } from "effect";
import type { JSX, ReactNode } from "react";
import { ActivityIndicator, RefreshControl, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { monthLabel } from "@/features/quick-record/contract";
import { AnnouncedOnIos } from "@/ui/announced-on-ios";
import { FittedHeading } from "@/ui/brand-screen";
import { Button, Link } from "@/ui/button";
import { CategoryTile } from "@/ui/category-tile";
import { Control } from "@/ui/control";
import { AddIcon, ArrowLeftIcon, ArrowRightIcon, PencilIcon } from "@/ui/icon";
import { IconButton } from "@/ui/icon-button";
import { Overline } from "@/ui/overline";
import { takeReaderFocus } from "@/ui/reader-focus";
import { Retry } from "@/ui/retry";
import { Amount, Text } from "@/ui/text";
import { usePalette } from "@/ui/theme";
import { RoomForToast, ScreenHeader } from "@/ui/toast-host";
import { control, fontFamily, spacing } from "@/ui/tokens";
import type {
  BudgetGroupKey,
  BudgetKey,
  BudgetRow,
  BudgetView,
  BudgetsState,
  GroupView,
  NewBudgetFrom,
} from "./contract";
import { Balance, CategoryParts, Meter } from "./figures";
import { balanceWord, figureLabel } from "./presentation";
import { monthOf } from "./state";

export type BudgetsScreenProps = Readonly<{
  state: BudgetsState;
  view: Option.Option<BudgetView>;
  failing: boolean;
  refreshing: boolean;
  onRefresh: () => void;
  onChangeMonth: (offset: number) => void;
  onOpenGroup: (group: Option.Option<BudgetGroupKey>) => void;
  onEditGroup: () => void;
  onOpenBudget: (budget: BudgetKey) => void;
  onNewBudget: (from: NewBudgetFrom) => void;
}>;

const fromNothing: NewBudgetFrom = { category: Option.none(), group: Option.none() };

const Line = ({ children }: Readonly<{ children: ReactNode }>): JSX.Element => (
  <View style={{ flexDirection: "row", alignItems: "center", minHeight: control.minimumHeight }}>
    {children}
  </View>
);

const MonthLine = ({
  month,
  onChangeMonth,
}: Pick<BudgetsScreenProps, "onChangeMonth"> & Readonly<{ month: string }>): JSX.Element => (
  <Line>
    <IconButton
      testID="previous-month"
      label="Mes anterior"
      icon={ArrowLeftIcon}
      onPress={() => onChangeMonth(-1)}
    />
    <AnnouncedOnIos message={monthLabel(`${month}-01`)} style={{ flex: 1 }}>
      <Text
        variant="body"
        tone="primary"
        accessibilityLiveRegion="polite"
        style={{ textAlign: "center", fontFamily: fontFamily.semibold }}
      >
        {monthLabel(`${month}-01`)}
      </Text>
    </AnnouncedOnIos>
    <IconButton
      testID="next-month"
      label="Mes siguiente"
      icon={ArrowRightIcon}
      onPress={() => onChangeMonth(1)}
    />
  </Line>
);

const MonthHead = ({
  state,
  onChangeMonth,
  onNewBudget,
}: Pick<BudgetsScreenProps, "state" | "onChangeMonth" | "onNewBudget">): JSX.Element => (
  <>
    <Line>
      <View style={{ flex: 1 }}>
        <FittedHeading title="Presupuestos" />
      </View>
      {Predicate.isTagged(state, "Ready") ? (
        <IconButton
          testID="new-budget"
          label="Nuevo presupuesto"
          icon={AddIcon}
          onPress={() => onNewBudget(fromNothing)}
        />
      ) : null}
    </Line>
    {Option.match(monthOf(state), {
      onNone: () => null,
      onSome: (month) => <MonthLine {...{ month, onChangeMonth }} />,
    })}
  </>
);

const keyOf = ({ name, currency }: GroupView): BudgetGroupKey => ({ name, currency });

const GroupHead = ({
  group,
  onOpenGroup,
  onEditGroup,
  onNewBudget,
}: Pick<BudgetsScreenProps, "onOpenGroup" | "onEditGroup" | "onNewBudget"> &
  Readonly<{ group: GroupView }>): JSX.Element => (
  <Line>
    <IconButton
      testID="close-group"
      label="Volver a Presupuestos"
      icon={ArrowLeftIcon}
      onPress={() => onOpenGroup(Option.none())}
    />
    <Text
      variant="sectionTitle"
      tone="primary"
      accessibilityRole="header"
      onLayout={takeReaderFocus}
      style={{ flex: 1, paddingLeft: spacing.xs }}
    >
      {group.name}
    </Text>
    <IconButton testID="edit-group" label="Editar grupo" icon={PencilIcon} onPress={onEditGroup} />
    <IconButton
      testID="new-budget"
      label="Nuevo presupuesto"
      icon={AddIcon}
      onPress={() => onNewBudget({ category: Option.none(), group: Option.some(keyOf(group)) })}
    />
  </Line>
);

const Row = ({
  testID,
  label,
  onPress,
  children,
}: Readonly<{
  testID: string;
  label: string;
  onPress: () => void;
  children: ReactNode;
}>): JSX.Element => {
  const palette = usePalette();

  return (
    <Control
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      style={({ pressed }) => ({
        borderTopWidth: 1,
        borderColor: palette.border,
        backgroundColor: pressed ? palette.secondaryPressed : "transparent",
      })}
    >
      {children}
    </Control>
  );
};

const partsLabel = ({ budgets }: GroupView): string =>
  budgets.map(({ category, spent }) => `${category.label}: ${spent}`).join(", ");

const GroupRow = ({
  group,
  onOpenGroup,
}: Pick<BudgetsScreenProps, "onOpenGroup"> & Readonly<{ group: GroupView }>): JSX.Element => (
  <Row
    testID="budget-group"
    label={`${figureLabel(group)}. ${partsLabel(group)}`}
    onPress={() => onOpenGroup(Option.some(keyOf(group)))}
  >
    <View style={{ gap: spacing.sm, paddingVertical: spacing.md }}>
      <Balance name={group.name} variant="sectionTitle" figure={group.figure} />
      <CategoryParts budgets={group.budgets} />
    </View>
  </Row>
);

const rowMeter = 8;

const rowPadding = 12;

const BudgetLine = ({
  row: { category, currency, figure },
  onOpenBudget,
}: Pick<BudgetsScreenProps, "onOpenBudget"> & Readonly<{ row: BudgetRow }>): JSX.Element => (
  <Row
    testID="budget"
    label={figureLabel({ name: category.label, figure })}
    onPress={() => onOpenBudget({ category: category.id, currency })}
  >
    <View style={{ flexDirection: "row", gap: rowPadding, paddingVertical: rowPadding }}>
      <CategoryTile category={category.id} />
      <View style={{ flex: 1 }}>
        <Balance name={category.label} variant="label" figure={figure} />
        <View style={{ paddingTop: rowPadding }}>
          <Meter figure={figure} height={rowMeter} />
        </View>
      </View>
    </View>
  </Row>
);

const heroMeter = 14;

const quiet = { fontFamily: fontFamily.regular } as const;

const Hero = ({ figure }: Pick<GroupView, "figure">): JSX.Element => {
  const palette = usePalette();
  const word = balanceWord(figure);

  return (
    <View style={{ alignItems: "center", gap: spacing.sm, paddingVertical: spacing.md }}>
      <Text variant="label" tone="secondary" style={quiet}>
        {`${word.slice(0, 1).toUpperCase()}${word.slice(1)}`}
      </Text>
      <Amount
        variant="amount"
        tone="primary"
        numberOfLines={1}
        adjustsFontSizeToFit
        style={figure.standing === "over" ? { color: palette.errorForeground } : null}
      >
        {figure.left}
      </Amount>
      <Meter figure={figure} height={heroMeter} />
      <Amount variant="label" tone="secondary" style={[quiet, { textAlign: "center" }]}>
        {figure.spent}
      </Amount>
    </View>
  );
};

const Unplanned = ({
  unplanned,
  onNewBudget,
}: Pick<BudgetView, "unplanned"> & Pick<BudgetsScreenProps, "onNewBudget">): JSX.Element => {
  const { border } = usePalette();

  if (unplanned.length === 0) return <></>;

  return (
    <View>
      <View
        accessible
        accessibilityRole="header"
        style={{ paddingTop: spacing.md, paddingBottom: spacing.sm }}
      >
        <Overline>Sin presupuesto</Overline>
      </View>
      {unplanned.map(({ category, currency, spent }) => (
        <View
          key={`${category.id} ${currency}`}
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: rowPadding,
            minHeight: control.recordRowHeight,
            paddingVertical: spacing.sm,
            borderTopWidth: 1,
            borderColor: border,
          }}
        >
          <CategoryTile category={category.id} />
          <View accessible style={{ flex: 1 }}>
            <Text variant="label" tone="primary">
              {category.label}
            </Text>
            <Amount variant="caption" tone="secondary">
              {spent}
            </Amount>
          </View>
          <Link
            accessibilityRole="button"
            accessibilityLabel={`Asignar presupuesto a ${category.label}`}
            onPress={() =>
              onNewBudget({
                category: Option.some({ category: category.id, currency }),
                group: Option.none(),
              })
            }
          >
            Asignar
          </Link>
        </View>
      ))}
    </View>
  );
};

const NoBudgets = ({
  hasLater,
  onNewBudget,
}: Pick<BudgetView, "hasLater"> & Pick<BudgetsScreenProps, "onNewBudget">): JSX.Element => (
  <View style={{ alignItems: "flex-start", gap: spacing.md, paddingVertical: spacing.md }}>
    <Text variant="body" tone="secondary">
      {hasLater ? "No tienes presupuestos en este mes." : "Aún no tienes presupuestos."}
    </Text>
    <Button kind="primary" label="Crear presupuesto" onPress={() => onNewBudget(fromNothing)} />
  </View>
);

const Month = ({
  view: { totals, groups, unplanned, hasLater },
  onOpenGroup,
  onNewBudget,
}: Pick<BudgetsScreenProps, "onOpenGroup" | "onNewBudget"> &
  Readonly<{ view: BudgetView }>): JSX.Element => (
  <>
    {groups.length === 0 ? <NoBudgets {...{ hasLater, onNewBudget }} /> : null}
    {totals.map(({ currency, figure }) => (
      <View
        key={currency}
        accessible
        accessibilityLabel={figureLabel({ name: "Total del mes", figure })}
        style={{ gap: spacing.sm, paddingVertical: spacing.md }}
      >
        <Balance name="Total del mes" variant="label" figure={figure} />
      </View>
    ))}
    {groups.map((group) => (
      <GroupRow key={`${group.name} ${group.currency}`} {...{ group, onOpenGroup }} />
    ))}
    <Unplanned unplanned={unplanned} onNewBudget={onNewBudget} />
  </>
);

const Group = ({
  group,
  onOpenBudget,
}: Pick<BudgetsScreenProps, "onOpenBudget"> & Readonly<{ group: GroupView }>): JSX.Element => (
  <>
    <Hero figure={group.figure} />
    {group.budgets.map((row) => (
      <BudgetLine key={row.category.id} {...{ row, onOpenBudget }} />
    ))}
  </>
);

const Status = ({
  state,
  failing,
  onRefresh,
}: Pick<BudgetsScreenProps, "state" | "failing" | "onRefresh">): JSX.Element => {
  const { text } = usePalette();

  if (Predicate.isTagged(state, "Failed")) {
    return <Retry title="No pudimos cargar tus presupuestos." onRetry={onRefresh} />;
  }

  if (Predicate.isTagged(state, "Loading")) {
    return <ActivityIndicator accessibilityLabel="Cargando presupuestos" color={text} />;
  }

  return Predicate.isTagged(state, "Ready") && state.refreshFailed && !failing ? (
    <Retry title="No pudimos actualizar tus presupuestos." onRetry={onRefresh} />
  ) : (
    <></>
  );
};

export const BudgetsScreen = (props: BudgetsScreenProps): JSX.Element => {
  const { state, view, failing, refreshing, onRefresh } = props;
  const opened = Option.flatMap(view, (each) => each.opened);

  return (
    <View style={{ flex: 1, backgroundColor: usePalette().canvas }}>
      <View style={{ paddingTop: useSafeAreaInsets().top }}>
        <ScreenHeader screen="presupuestos" above={0}>
          <View
            style={{
              gap: spacing.sm,
              paddingVertical: spacing.sm,
              paddingLeft: Option.isSome(opened) ? spacing.sm : spacing.md,
              paddingRight: spacing.md,
            }}
          >
            {Option.match(opened, {
              onNone: () => <MonthHead {...props} />,
              onSome: (group) => <GroupHead {...props} group={group} />,
            })}
          </View>
        </ScreenHeader>
      </View>
      <ScrollView
        key={Option.match(opened, { onNone: () => "month", onSome: ({ name }) => name })}
        testID="presupuestos"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={{ paddingHorizontal: spacing.md, paddingBottom: spacing.md }}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} />}
      >
        {failing ? (
          <View style={{ paddingBottom: spacing.md }}>
            <RoomForToast />
          </View>
        ) : null}
        <Status {...{ state, failing, onRefresh }} />
        {Option.match(view, {
          onNone: () => null,
          onSome: (shown) =>
            Option.match(opened, {
              onNone: () => <Month {...props} view={shown} />,
              onSome: (group) => <Group {...props} group={group} />,
            }),
        })}
      </ScrollView>
    </View>
  );
};
