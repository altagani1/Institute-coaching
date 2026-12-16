import type { Metadata } from "next";

import { ShellRouter } from "@/offline/shell/shell-router";

export const metadata: Metadata = {
  title: "Institute ERP",
  robots: { index: false, follow: false },
};

/**
 * The precached offline shell document (05 §1.4/§1.5 row 1, binding): a
 * fully static page — precached at SW install with `revision = SW_BUILD` —
 * that the service worker serves for ANY navigation that fails offline. The
 * root layout supplies the app providers; `<ShellRouter />` reads
 * `location.pathname` and renders the matching offline-capable screen from
 * the Dexie mirror (src/offline/shell/route-map.ts). It contains no
 * personal data and no server reads — the offline session snapshot governs
 * what it will render (05 §7).
 */
export default function ShellPage() {
  return <ShellRouter />;
}
