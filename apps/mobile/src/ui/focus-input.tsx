import type { RefCallback } from "react";

export const focusInput: RefCallback<Readonly<{ focus: () => void }>> = (input) => {
  input?.focus();
};
