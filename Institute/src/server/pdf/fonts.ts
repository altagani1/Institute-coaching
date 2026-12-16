import "server-only";

import path from "node:path";

import { Font } from "@react-pdf/renderer";

/**
 * Font registration for the single PDF engine (`@react-pdf/renderer`,
 * 03 §9.2 / 08 §0.3). Fonts are bundled as static TTFs in
 * `src/server/pdf/assets/` (Inter — the repo's UI font — regular + bold,
 * OFL-licensed; see `assets/OFL-Inter.txt`) so PDF output matches the app UI
 * and rendering never depends on a runtime CDN fetch.
 *
 * Static instances, not the variable font: fontkit embeds a variable TTF at
 * its default instance, so "bold" would silently render regular. The two
 * static weights below are the whole supported set — react-pdf resolves any
 * other `fontWeight` to the nearest registered weight.
 *
 * Serverless bundling: the `.ttf` assets are outside the JS module graph, so
 * `next.config.ts` carries an `outputFileTracingIncludes` entry pinning
 * `src/server/pdf/assets/**` into every server trace. If you move this
 * folder, move that config with it.
 */

/** The registered text family. Use via components.tsx, not raw styles. */
export const PDF_FONT_FAMILY = "Inter";

/**
 * Monospace for receipt/voucher numbers: Courier is one of the 14 standard
 * PDF fonts — always available, zero bytes embedded, no registration needed.
 */
export const PDF_FONT_FAMILY_MONO = "Courier-Bold";

/**
 * URDU SEAM (deliberately unimplemented — 03 §9.2, 08 §0.3).
 *
 * Urdu text (student/guardian names, report-card remarks) needs Noto Nastaliq
 * Urdu, and fontkit's Nastaliq shaping must pass the CI golden-sample visual
 * review before we commit to it. When that work lands:
 *
 *   1. add `NotoNastaliqUrdu-Regular.ttf` to `src/server/pdf/assets/`
 *      (OFL — include its license file),
 *   2. register it in {@link registerFonts} under this family name,
 *   3. templates opt in with `fontFamily: PDF_FONT_FAMILY_URDU` on the
 *      Urdu-bearing <Text> nodes only (never as the page default).
 *
 * If shaping fails visual review, the affected templates move to the named
 * Playwright + @sparticuz/chromium escape-hatch route (03 §9.2) — a template
 * swap, not a change to this module's API. Until then, rendering Urdu text
 * through the default family produces tofu/disconnected glyphs — do not ship
 * Urdu-bearing templates against this constant.
 */
export const PDF_FONT_FAMILY_URDU = "Noto Nastaliq Urdu";

const ASSETS_DIR = path.join(process.cwd(), "src", "server", "pdf", "assets");

let registered = false;

/**
 * Register the bundled fonts with react-pdf's global font store. Idempotent —
 * safe to call per render (render.ts does exactly that, so templates and
 * route handlers never need to remember it). Registration is cheap; the font
 * bytes are only parsed when a render first resolves the family.
 */
export function registerFonts(): void {
  if (registered) return;
  registered = true;

  Font.register({
    family: PDF_FONT_FAMILY,
    fonts: [
      {
        src: path.join(ASSETS_DIR, "Inter-Regular.ttf"),
        fontWeight: 400,
      },
      {
        src: path.join(ASSETS_DIR, "Inter-Bold.ttf"),
        fontWeight: 700,
      },
    ],
  });

  // Never hyphenate: amounts, receipt numbers, CNICs and names must wrap as
  // whole tokens on financial documents, not break mid-word.
  Font.registerHyphenationCallback((word) => [word]);
}
