import type { Metadata } from "next";
import { Suspense } from "react";

import { LoginForm } from "./login-form";

export const metadata: Metadata = {
  title: "Sign in",
};

/**
 * Login page (04 §1.1). Static shell — the `?next=` redirect target is read
 * client-side via useSearchParams inside the Suspense boundary, so the page
 * prerenders under cacheComponents. Signed-in visitors are redirected away
 * by the proxy before this ever renders.
 */
export default function LoginPage() {
  return (
    <Suspense fallback={null}>
      <LoginForm />
    </Suspense>
  );
}
