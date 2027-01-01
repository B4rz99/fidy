import { Array as Arr, Option } from "effect";
import type { JSX } from "react";
import { Toast } from "@/ui/toast";
import type { PendingRecording, QuickRecordState } from "./contract";
import { amountShown, latestFailed } from "./presentation";

const failedDetail = (
  { counterparty, category }: PendingRecording["draft"],
  categories: QuickRecordState["categories"]
): Option.Option<string> => {
  if (counterparty.trim() !== "") return Option.some(counterparty.trim());

  return Option.match(category, {
    onNone: () => Option.some("Automática"),
    onSome: (id) =>
      Option.map(
        Arr.findFirst(categories, (each) => each.id === id),
        ({ label }) => label
      ),
  });
};

export const RecordingToast = ({
  state,
  onRetry,
  onHide,
}: Readonly<{
  state: QuickRecordState;
  onRetry: () => void;
  onHide: (retryKey: string) => void;
}>): JSX.Element => (
  <Toast
    confirmation={{
      kind: "recorded",
      count: state.confirmations,
      title: "Movimiento registrado",
      body: Option.none(),
    }}
    undo={Option.none()}
    failure={Option.map(latestFailed(state), ({ retryKey, draft }) => ({
      id: retryKey,
      title: `No se registró ${amountShown({
        amount: draft.amount.replace(/,$/u, ""),
        currency: "COP",
      })}`,
      body: failedDetail(draft, state.categories),
      retry: Option.some({ testID: "retry-recording", onPress: onRetry }),
      tone: "error",
      onHide: () => onHide(retryKey),
    }))}
    hiddenFailures={state.hiddenFailures.length}
  />
);
