import type { AppLockState } from "./contract";

export const logoutLabel = ({ loggingOut }: AppLockState): string =>
  loggingOut ? "Cerrando sesión…" : "Cerrar sesión";
