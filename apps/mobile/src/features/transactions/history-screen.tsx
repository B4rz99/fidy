import { useAtomSubscribe } from "@effect/atom-react";
import { type Category, type TransactionId, maximumSearchLength } from "@fidy/server/client";
import { Equal, Match, Option, Predicate } from "effect";
import type { Atom } from "effect/reactivity";
import { type JSX, type ReactNode, memo, useRef } from "react";
import { ActivityIndicator, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { periodChoices } from "@/features/dashboard/contract";
import { CategoryPills } from "@/features/quick-record/feature";
import { AnnouncedOnIos } from "@/ui/announced-on-ios";
import { FittedHeading } from "@/ui/brand-screen";
import { Link } from "@/ui/button";
import { Control } from "@/ui/control";
import { decorative } from "@/ui/decorative";
import { CancelIcon, FilterIcon, SearchIcon } from "@/ui/icon";
import { IconButton } from "@/ui/icon-button";
import { NoticeView } from "@/ui/notice";
import { Pill } from "@/ui/pill";
import { Popup } from "@/ui/popup";
import { Retry } from "@/ui/retry";
import { SearchField } from "@/ui/search-field";
import { Text } from "@/ui/text";
import { usePalette } from "@/ui/theme";
import { ScreenHeader } from "@/ui/toast-host";
import { control, rounded, spacing } from "@/ui/tokens";
import {
  type FeedRow,
  type FilterChanges,
  type HistoryFilters,
  type HistoryPanel,
  type HistoryState,
  noFilters,
  signedAmount,
} from "./contract";
import { DayList, type DayListInstance, TransactionFacts } from "./day-list";
import { type ActiveFilter, activeFilters, directionChoices } from "./presentation";

export type HistoryScreenProps = Readonly<{
  notice: ReactNode;
  noticesAddedAtom: Atom.Atom<number>;
  history: HistoryState;
  rows: ReadonlyArray<FeedRow>;
  filters: HistoryFilters;
  categories: ReadonlyArray<Category>;
  categoriesFailed: boolean;
  panel: Option.Option<HistoryPanel>;
  covered: boolean;
  refreshing: boolean;
  onRefresh: () => void;
  onLoadMore: () => void;
  onOpenPanel: (panel: Option.Option<HistoryPanel>) => void;
  onFilter: (changes: FilterChanges) => void;
  onClearFilters: () => void;
  onOpen: (id: TransactionId) => void;
}>;

const smallIconSize = 20;

const removeIconSize = 16;

const Pending = ({ label }: Readonly<{ label: string }>): JSX.Element => (
  <ActivityIndicator accessibilityLabel={label} color={usePalette().text} />
);

const updating = "Actualizando movimientos";

const dotSize = 9;

const FilterButton = ({
  active,
  onPress,
}: Readonly<{ active: number; onPress: () => void }>): JSX.Element => {
  const palette = usePalette();

  return (
    <View>
      <IconButton
        testID="open-filters"
        label={active === 0 ? "Filtros" : `Filtros activos: ${active}`}
        icon={FilterIcon}
        onPress={onPress}
      />
      {active === 0 ? null : (
        <View
          {...decorative}
          style={{
            pointerEvents: "none",
            position: "absolute",
            top: dotSize,
            right: dotSize,
            width: dotSize,
            height: dotSize,
            borderRadius: rounded.full,
            borderWidth: 1,
            borderColor: palette.primaryBorder,
            backgroundColor: palette.primary,
          }}
        />
      )}
    </View>
  );
};

const RemovablePill = ({
  label,
  onRemove,
}: Readonly<{ label: string; onRemove: () => void }>): JSX.Element => {
  const palette = usePalette();

  return (
    <Control
      accessibilityRole="button"
      accessibilityLabel={`Quitar filtro ${label}`}
      onPress={onRemove}
      style={({ pressed }) => ({
        flexShrink: 1,
        flexDirection: "row",
        alignItems: "center",
        gap: spacing.xs,
        minHeight: control.minimumHeight,
        paddingHorizontal: spacing.sm + spacing.xs,
        borderRadius: rounded.full,
        borderWidth: 1,
        borderColor: palette.border,
        backgroundColor: pressed ? palette.secondaryPressed : palette.canvas,
      })}
    >
      <Text variant="body" tone="primary" style={{ flexShrink: 1, fontSize: 14, lineHeight: 20 }}>
        {label}
      </Text>
      <CancelIcon size={removeIconSize} color={palette.text} />
    </Control>
  );
};

const FilterGroup = ({
  title,
  children,
}: Readonly<{ title: string; children: ReactNode }>): JSX.Element => (
  <View style={{ gap: spacing.sm }}>
    <Text variant="label" tone="primary" accessibilityRole="header">
      {title}
    </Text>
    {children}
  </View>
);

const PillRow = ({ children }: Readonly<{ children: ReactNode }>): JSX.Element => (
  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: spacing.sm }}>{children}</View>
);

const CategoryFilter = ({
  category,
  categories,
  categoriesFailed,
  onFilter,
}: Pick<HistoryScreenProps, "categories" | "categoriesFailed" | "onFilter"> &
  Pick<HistoryFilters, "category">): JSX.Element => (
  <FilterGroup title="Categoría">
    <CategoryPills
      none={Option.some({ text: "Todas", tone: "peach" })}
      chosen={category}
      categories={categories}
      onChoose={(chosen) => onFilter({ category: chosen })}
    />
    {categories.length === 0 && !categoriesFailed ? <Pending label="Cargando categorías" /> : null}
    {categoriesFailed ? (
      <NoticeView
        tone="error"
        title="No pudimos cargar las categorías"
        body="Revisa tu conexión y vuelve a abrir esta ventana."
      />
    ) : null}
  </FilterGroup>
);

const FiltersPopup = ({
  filters: { period, direction, category },
  categories,
  categoriesFailed,
  covered,
  onFilter,
  onClose,
}: Pick<
  HistoryScreenProps,
  "filters" | "categories" | "categoriesFailed" | "covered" | "onFilter"
> &
  Readonly<{ onClose: () => void }>): JSX.Element => {
  const { chart } = usePalette();

  return (
    <Popup title="Filtros" covered={covered} onDone={onClose} onClose={onClose}>
      <View style={{ gap: spacing.md }}>
        <FilterGroup title="Periodo">
          <PillRow>
            <Pill
              text="Todo"
              fill={chart.peach}
              selected={Option.isNone(period)}
              onPress={() => onFilter({ period: Option.none() })}
            />
            {periodChoices.map((choice) => (
              <Pill
                key={choice.period}
                text={choice.label}
                fill={chart.peach}
                selected={Option.contains(period, choice.period)}
                onPress={() => onFilter({ period: Option.some(choice.period) })}
              />
            ))}
          </PillRow>
        </FilterGroup>
        <FilterGroup title="Tipo">
          <PillRow>
            {directionChoices.map((choice) => (
              <Pill
                key={choice.label}
                text={choice.label}
                fill={chart.peach}
                selected={Equal.equals(direction, choice.direction)}
                onPress={() => onFilter({ direction: choice.direction })}
              />
            ))}
          </PillRow>
        </FilterGroup>
        <CategoryFilter {...{ category, categories, categoriesFailed, onFilter }} />
      </View>
    </Popup>
  );
};

const isPending = (history: HistoryState): boolean =>
  Predicate.isTagged(history, "Ready") && history.reloading;

const TitleLine = ({
  pending,
  active,
  onSearch,
  onOpenFilters,
}: Readonly<{
  pending: boolean;
  active: number;
  onSearch: () => void;
  onOpenFilters: () => void;
}>): JSX.Element => (
  <View style={{ flexDirection: "row", alignItems: "center", minHeight: control.minimumHeight }}>
    <View style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: spacing.sm }}>
      <View style={{ flexShrink: 1 }}>
        <FittedHeading title="Movimientos" />
      </View>
      <View style={{ width: smallIconSize }}>{pending ? <Pending label={updating} /> : null}</View>
    </View>
    <IconButton testID="open-search" label="Buscar" icon={SearchIcon} onPress={onSearch} />
    <FilterButton active={active} onPress={onOpenFilters} />
  </View>
);

const SearchLine = ({
  history,
  filters,
  panel,
  onFilter,
  onOpenPanel,
}: Pick<
  HistoryScreenProps,
  "history" | "filters" | "panel" | "onFilter" | "onOpenPanel"
>): JSX.Element => {
  const searching = Option.contains(panel, "search");

  const showSearch = (shown: boolean): void =>
    onOpenPanel(shown ? Option.some("search") : Option.none());

  const clear = (): void => {
    showSearch(true);
    onFilter({ text: "" });
  };

  const cancel = (): void => {
    onFilter({ text: "" });
    showSearch(false);
  };

  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: spacing.md }}>
      <SearchField
        testID="search"
        label="Buscar"
        placeholder="Contraparte o nota"
        maxLength={maximumSearchLength}
        text={filters.text}
        wantsFocus={searching}
        mark={isPending(history) ? <Pending label={updating} /> : null}
        onSearch={(text) => onFilter({ text })}
        onClear={clear}
        onFocusChange={(focused) => {
          if (focused || searching) showSearch(focused);
        }}
      />
      <Link accessibilityRole="button" onPress={cancel}>
        Cancelar
      </Link>
    </View>
  );
};

const Head = ({
  history,
  filters,
  active,
  panel,
  onFilter,
  onOpenPanel,
}: Pick<HistoryScreenProps, "history" | "filters" | "panel" | "onFilter" | "onOpenPanel"> &
  Readonly<{ active: ReadonlyArray<ActiveFilter> }>): JSX.Element => (
  <View
    style={{
      gap: spacing.sm,
      paddingVertical: spacing.sm,
      paddingHorizontal: spacing.md,
    }}
  >
    {Option.contains(panel, "search") || filters.text !== "" ? (
      <SearchLine {...{ history, filters, panel, onFilter, onOpenPanel }} />
    ) : (
      <TitleLine
        pending={isPending(history)}
        active={active.length}
        onSearch={() => onOpenPanel(Option.some("search"))}
        onOpenFilters={() => onOpenPanel(Option.some("filters"))}
      />
    )}
    {active.length === 0 ? null : (
      <PillRow>
        {active.map(({ label, removal }) => (
          <RemovablePill key={label} label={label} onRemove={() => onFilter(removal)} />
        ))}
      </PillRow>
    )}
  </View>
);

const HistoryRow = memo(
  ({
    row,
    isLast,
    onOpen,
  }: Readonly<{
    row: FeedRow;
    isLast: boolean;
    onOpen: (id: TransactionId) => void;
  }>): JSX.Element => {
    const palette = usePalette();
    const counterparty = Option.toArray(row.counterparty);

    return (
      <Control
        testID="history-transaction"
        accessibilityRole="button"
        accessibilityLabel={[...counterparty, row.categoryLabel, signedAmount(row)].join(", ")}
        onPress={() => onOpen(row.id)}
        style={({ pressed }) => ({
          minHeight: control.recordRowHeight,
          flexDirection: "row",
          alignItems: "center",
          gap: spacing.sm,
          paddingVertical: spacing.sm,
          borderTopWidth: 1,
          borderBottomWidth: isLast ? 1 : 0,
          borderColor: palette.border,
          backgroundColor: pressed ? palette.secondaryPressed : "transparent",
        })}
      >
        <TransactionFacts row={row} />
      </Control>
    );
  }
);

HistoryRow.displayName = "HistoryRow";

const noMatch = "Ningún movimiento coincide.";

const Empty = ({
  history,
  onRefresh,
  onClearFilters,
}: Pick<HistoryScreenProps, "history" | "onRefresh" | "onClearFilters">): JSX.Element =>
  Match.value(history).pipe(
    Match.tagsExhaustive({
      SignedOut: () => <></>,
      Loading: () => <Pending label="Cargando movimientos" />,
      Failed: () => <Retry title="No pudimos cargar tus movimientos." onRetry={onRefresh} />,
      Ready: ({ filters }) =>
        Equal.equals(filters, noFilters) ? (
          <Text variant="body" tone="secondary">
            Aún no hay movimientos.
          </Text>
        ) : (
          <View style={{ alignItems: "flex-start", gap: spacing.md }}>
            <AnnouncedOnIos message={noMatch}>
              <Text variant="body" tone="secondary" accessibilityLiveRegion="polite">
                {noMatch}
              </Text>
            </AnnouncedOnIos>
            <Link accessibilityRole="button" onPress={onClearFilters}>
              Quitar filtros
            </Link>
          </View>
        ),
    })
  );

const RefreshNotice = ({
  history,
  onRefresh,
}: Pick<HistoryScreenProps, "history" | "onRefresh">): JSX.Element =>
  Predicate.isTagged(history, "Ready") && history.refreshFailed ? (
    <Retry title="No pudimos actualizar tus movimientos." onRetry={onRefresh} />
  ) : (
    <></>
  );

export const HistoryScreen = ({
  notice,
  noticesAddedAtom,
  history,
  rows,
  filters,
  categories,
  categoriesFailed,
  panel,
  covered,
  onOpenPanel,
  onFilter,
  onClearFilters,
  onOpen,
  ...list
}: HistoryScreenProps): JSX.Element => {
  const active = activeFilters({ filters, categories });
  const movements = useRef<DayListInstance>(null);

  useAtomSubscribe(noticesAddedAtom, () =>
    movements.current?.getScrollResponder()?.scrollTo({ y: 0, animated: false })
  );

  return (
    <View style={{ flex: 1, backgroundColor: usePalette().canvas }}>
      <View style={{ paddingTop: useSafeAreaInsets().top }}>
        <ScreenHeader screen="movimientos" above={0}>
          <Head {...{ history, filters, active, panel, onFilter, onOpenPanel }} />
        </ScreenHeader>
      </View>
      <DayList
        {...list}
        ref={movements}
        testID="movimientos"
        rows={rows}
        paddingTop={0}
        header={
          <View style={{ gap: spacing.sm }}>
            {notice}
            <RefreshNotice history={history} onRefresh={list.onRefresh} />
          </View>
        }
        empty={
          <View style={{ paddingTop: spacing.sm }}>
            <Empty history={history} onRefresh={list.onRefresh} onClearFilters={onClearFilters} />
          </View>
        }
        separator={Option.none()}
        renderRow={(row, isLast) => <HistoryRow {...{ row, isLast, onOpen }} />}
      />
      {Option.contains(panel, "filters") ? (
        <FiltersPopup
          {...{ filters, categories, categoriesFailed, covered, onFilter }}
          onClose={() => onOpenPanel(Option.none())}
        />
      ) : null}
    </View>
  );
};
