import { type Category, type TransactionId, maximumSearchLength } from "@fidy/server/client";
import { Equal, Match, Option, Predicate } from "effect";
import { type JSX, type ReactNode, memo, useState } from "react";
import { ActivityIndicator, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { periodChoices } from "@/features/dashboard/contract";
import { CategoryPills } from "@/features/quick-record/feature";
import { AnnouncedOnIos } from "@/ui/announced-on-ios";
import { FittedHeading } from "@/ui/brand-screen";
import { Link } from "@/ui/button";
import { Control } from "@/ui/control";
import { decorative } from "@/ui/decorative";
import { focusInput } from "@/ui/focus-input";
import { CancelIcon, FilterIcon, SearchIcon } from "@/ui/icon";
import { IconButton } from "@/ui/icon-button";
import { NoticeView } from "@/ui/notice";
import { Pill } from "@/ui/pill";
import { Popup } from "@/ui/popup";
import { Retry } from "@/ui/retry";
import { Text } from "@/ui/text";
import { usePalette } from "@/ui/theme";
import { control, largestFontScale, rounded, spacing, typography } from "@/ui/tokens";
import {
  type FeedRow,
  type FilterChanges,
  type HistoryFilters,
  type HistoryPanel,
  type HistoryState,
  noFilters,
} from "./contract";
import { DayList, TransactionFacts } from "./day-list";
import { type ActiveFilter, activeFilters, directionChoices, signedAmount } from "./presentation";

export type HistoryScreenProps = Readonly<{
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

const focusRing = 2;

const Pending = ({ label }: Readonly<{ label: string }>): JSX.Element => (
  <ActivityIndicator accessibilityLabel={label} color={usePalette().text} />
);

const updating = "Actualizando movimientos";

const searchFieldFrame = {
  flex: 1,
  flexDirection: "row",
  alignItems: "center",
  gap: spacing.sm,
  minHeight: control.minimumHeight + 2,
  paddingLeft: spacing.sm + spacing.xs,
  borderRadius: rounded.control,
  borderWidth: 1,
} as const;

const searchTextStyle = {
  flex: 1,
  paddingVertical: spacing.sm,
  fontFamily: typography.body.fontFamily,
  fontSize: typography.body.fontSize,
} as const;

const SearchMark = ({ pending }: Readonly<{ pending: boolean }>): JSX.Element => {
  const { text } = usePalette();

  return (
    <View style={{ width: smallIconSize, height: smallIconSize }}>
      {pending ? <Pending label={updating} /> : <SearchIcon size={smallIconSize} color={text} />}
    </View>
  );
};

const SearchField = ({
  text,
  searching,
  pending,
  onSearch,
  onClear,
  onFocusChange,
}: Readonly<{
  text: string;
  searching: boolean;
  pending: boolean;
  onSearch: (text: string) => void;
  onClear: () => void;
  onFocusChange: (focused: boolean) => void;
}>): JSX.Element => {
  const palette = usePalette();
  const [focused, setFocused] = useState(false);

  return (
    <View
      style={{
        borderColor: palette.borderControl,
        outlineColor: palette.focus,
        outlineStyle: "solid",
        outlineWidth: focused ? focusRing : 0,
        outlineOffset: focusRing,
        backgroundColor: palette.surface,
        ...searchFieldFrame,
      }}
    >
      <SearchMark pending={pending} />
      <TextInput
        testID="search"
        accessibilityLabel="Buscar"
        ref={searching ? focusInput : null}
        autoCorrect={false}
        placeholder="Contraparte o nota"
        placeholderTextColor={palette.textSecondary}
        returnKeyType="search"
        selectionColor={palette.primaryPressed}
        maxLength={maximumSearchLength}
        value={text}
        onChangeText={onSearch}
        maxFontSizeMultiplier={largestFontScale.body}
        onFocus={() => {
          setFocused(true);
          onFocusChange(true);
        }}
        onBlur={() => {
          setFocused(false);
          onFocusChange(false);
        }}
        style={[searchTextStyle, { color: palette.text }]}
      />
      {text === "" ? null : (
        <IconButton label="Borrar búsqueda" icon={CancelIcon} onPress={onClear} />
      )}
    </View>
  );
};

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
    <Popup title="Filtros" covered={covered} onClose={onClose}>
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
        text={filters.text}
        searching={searching}
        onSearch={(text) => onFilter({ text })}
        pending={isPending(history)}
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
  Readonly<{ active: ReadonlyArray<ActiveFilter> }>): JSX.Element => {
  const insets = useSafeAreaInsets();

  return (
    <View
      style={{
        gap: spacing.sm,
        paddingTop: insets.top + spacing.sm,
        paddingHorizontal: spacing.md,
        paddingBottom: spacing.sm,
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
};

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

  return (
    <View style={{ flex: 1, backgroundColor: usePalette().canvas }}>
      <Head {...{ history, filters, active, panel, onFilter, onOpenPanel }} />
      <DayList
        {...list}
        testID="movimientos"
        rows={rows}
        paddingTop={0}
        header={<RefreshNotice history={history} onRefresh={list.onRefresh} />}
        empty={
          <Empty history={history} onRefresh={list.onRefresh} onClearFilters={onClearFilters} />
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
