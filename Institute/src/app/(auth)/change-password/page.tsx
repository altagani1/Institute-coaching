import type { Metadata } from "next";
import { Suspense } from "react";

import { ChangePasswordForm } from "./change-password-form";

export const metadata: Metadata = {
  title: "Change password",
};

/**
 * Change-password page (04 §1.1). Serves two flows:
 * - forced: `users.must_change_password` — the proxy redirects every app
 *   route here until the password is rotated;
 * - voluntary: reached from the profile menu.
 * The proxy guarantees a session cookie exists before this renders.
 */
export default function ChangePasswordPage() {
  return (
    <Suspense fallback={null}>
      <ChangePasswordForm />
    </Suspense>
  );
}
