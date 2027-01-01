import type { JSX } from "react";
import { AccountEndingFeature } from "@/features/account/feature";
import { AuthenticationFeature } from "@/features/authentication/feature";

export default function LoginRoute(): JSX.Element {
  return (
    <AccountEndingFeature>
      <AuthenticationFeature />
    </AccountEndingFeature>
  );
}
