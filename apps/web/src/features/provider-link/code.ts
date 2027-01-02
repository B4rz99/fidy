import type { Atom } from "effect/reactivity";
import { providerCredentialStanding } from "./state";

export const providerLinkInitialValue = (
  standing: "established" | "missing"
): readonly [Atom.Atom<unknown>, unknown] => [providerCredentialStanding, standing];
