import { Predicate } from "effect";
import { type JSX, type ReactNode, createContext, useCallback, useContext, useRef } from "react";
import {
  type LayoutChangeEvent,
  ScrollView,
  type ScrollViewInstance,
  type ScrollViewProps,
  View,
} from "react-native";
import { spacing } from "./tokens";

type Reveal = (event: LayoutChangeEvent) => void;

const RevealContext = createContext<Reveal>(() => {});

export const Revealed = ({ children }: Readonly<{ children: ReactNode }>): JSX.Element => (
  <View onLayout={useContext(RevealContext)}>{children}</View>
);

export const RevealingScroll = ({
  children,
  ...props
}: Readonly<Omit<ScrollViewProps, "onContentSizeChange">>): JSX.Element => {
  const scroll = useRef<ScrollViewInstance>(null);

  const reveal = useCallback<Reveal>(({ currentTarget }) => {
    const content = scroll.current?.getInnerViewRef();

    if (Predicate.isNumber(currentTarget) || !Predicate.isNotNullish(content)) return;

    currentTarget.measureLayout(content, (_left, top) =>
      scroll.current?.scrollTo({ y: Math.max(0, top - spacing.md), animated: false })
    );
  }, []);

  return (
    <ScrollView
      {...props}
      ref={scroll}
      onContentSizeChange={() => scroll.current?.flashScrollIndicators()}
    >
      <RevealContext value={reveal}>{children}</RevealContext>
    </ScrollView>
  );
};
