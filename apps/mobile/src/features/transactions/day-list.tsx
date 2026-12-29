import { useAtomValue } from "@effect/atom-react";
import { Option } from "effect";
import type { ComponentType, JSX, ReactElement, Ref } from "react";
import { type NativeScrollEvent, RefreshControl, SectionList, View } from "react-native";
import { todayAtom } from "@/features/quick-record/model";
import { categoryEmoji } from "@/ui/category-tone";
import { decorative } from "@/ui/decorative";
import { Overline } from "@/ui/overline";
import { useStacked } from "@/ui/stacked";
import { Amount, Text } from "@/ui/text";
import { usePalette } from "@/ui/theme";
import { rounded, spacing } from "@/ui/tokens";
import { type FeedRow, feedDays } from "./contract";
import { signedAmount } from "./presentation";

const CategoryTile = ({ row }: Readonly<{ row: FeedRow }>): JSX.Element => {
  const palette = usePalette();

  return (
    <View
      {...decorative}
      style={{
        width: 40,
        height: 40,
        borderRadius: rounded.control,
        backgroundColor: palette.chart[row.tone],
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <Text variant="body" tone="primary" maxFontSizeMultiplier={1}>
        {categoryEmoji(row.categoryId)}
      </Text>
    </View>
  );
};

const wideAmountLength = 18;

export const TransactionFacts = ({ row }: Readonly<{ row: FeedRow }>): JSX.Element => {
  const stacked = useStacked() || row.amount.length >= wideAmountLength;

  const amount = (
    <Amount variant="label" tone="primary">
      {signedAmount(row)}
    </Amount>
  );

  return (
    <>
      <CategoryTile row={row} />
      <View style={{ flex: 1, gap: stacked ? spacing.xs : 0 }}>
        <Text variant="label" tone="primary">
          {Option.getOrElse(row.counterparty, () => row.categoryLabel)}
        </Text>
        {Option.isSome(row.counterparty) ? (
          <Text variant="caption" tone="secondary">
            {row.categoryLabel}
          </Text>
        ) : null}
        {stacked ? amount : null}
      </View>
      {stacked ? null : amount}
    </>
  );
};

const prefetchScreens = 3;

const nearEnd = ({ layoutMeasurement, contentOffset, contentSize }: NativeScrollEvent): boolean =>
  contentSize.height - contentOffset.y - layoutMeasurement.height <
  layoutMeasurement.height * prefetchScreens;

const DayHeader = ({ label }: Readonly<{ label: string }>): JSX.Element => (
  <View
    accessible
    accessibilityRole="header"
    style={{ paddingTop: spacing.md, paddingBottom: spacing.sm }}
  >
    <Overline>{label}</Overline>
  </View>
);

export type DayListInstance = SectionList<
  FeedRow,
  Readonly<{ label: string; data: ReadonlyArray<FeedRow> }>
>;

export const DayList = ({
  ref,
  testID,
  rows,
  paddingTop,
  refreshing,
  onRefresh,
  onLoadMore,
  header,
  empty,
  renderRow,
  separator,
}: Readonly<{
  ref: Ref<DayListInstance>;
  testID: string;
  rows: ReadonlyArray<FeedRow>;
  paddingTop: number;
  refreshing: boolean;
  onRefresh: () => void;
  onLoadMore: () => void;
  header: ReactElement;
  empty: ReactElement;
  renderRow: (row: FeedRow, isLast: boolean) => ReactElement;
  separator: Option.Option<ComponentType>;
}>): JSX.Element => (
  <SectionList
    ref={ref}
    testID={testID}
    sections={feedDays({ rows, today: useAtomValue(todayAtom) }).map(({ label, rows: data }) => ({
      label,
      data,
    }))}
    keyExtractor={(row) => row.id}
    stickySectionHeadersEnabled={false}
    contentInsetAdjustmentBehavior="automatic"
    keyboardDismissMode="on-drag"
    keyboardShouldPersistTaps="handled"
    contentContainerStyle={{ padding: spacing.md, paddingTop }}
    refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} />}
    onEndReached={onLoadMore}
    onEndReachedThreshold={prefetchScreens}
    onMomentumScrollEnd={({ nativeEvent }) => {
      if (nearEnd(nativeEvent)) onLoadMore();
    }}
    ListHeaderComponent={header}
    ListEmptyComponent={empty}
    renderSectionHeader={({ section }) => <DayHeader label={section.label} />}
    renderItem={({ item, index, section }) => renderRow(item, index === section.data.length - 1)}
    ItemSeparatorComponent={Option.getOrUndefined(separator)}
  />
);
