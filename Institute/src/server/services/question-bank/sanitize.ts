import sanitizeHtmlLib from "sanitize-html";

/**
 * Rich-text hygiene for question stems and answers (08 §4.1): Tiptap emits
 * HTML, the server re-sanitizes with `sanitize-html` (Zod alone cannot make
 * markup safe) and derives `stem_normalized` for pg_trgm dedupe.
 *
 * No `server-only` import: pure text transforms, unit-tested directly; only
 * server modules import it (ADR-1 boundaries keep it out of client bundles).
 */

/** Formatting-only allowlist — no links, media, or event-capable markup. */
const SANITIZE_OPTIONS: sanitizeHtmlLib.IOptions = {
  allowedTags: [
    "p",
    "br",
    "strong",
    "b",
    "em",
    "i",
    "u",
    "s",
    "sub",
    "sup",
    "ul",
    "ol",
    "li",
    "blockquote",
    "code",
    "pre",
    "span",
  ],
  // `class` only where KaTeX/Tiptap need it; never style/on* attributes.
  allowedAttributes: { span: ["class"], code: ["class"] },
  allowedSchemes: [],
  disallowedTagsMode: "discard",
};

/** Sanitize Tiptap HTML for storage. Scripts, styles and handlers vanish. */
export function sanitizeRichText(html: string): string {
  return sanitizeHtmlLib(html, SANITIZE_OPTIONS).trim();
}

/** Strip ALL markup to plain text (PDF rendering, previews, prompts). */
export function htmlToPlainText(html: string): string {
  const text = sanitizeHtmlLib(html, {
    allowedTags: [],
    allowedAttributes: {},
    // Block-level breaks become spaces so words never concatenate.
    textFilter: (t) => t,
  });
  return decodeEntities(text).replace(/\s+/g, " ").trim();
}

/** The handful of entities sanitize-html leaves encoded in text output. */
function decodeEntities(text: string): string {
  return text
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ");
}

/**
 * `questions.stem_normalized` (10 §5 rung 4): lowercased plain text with
 * digits and punctuation removed, whitespace collapsed — the trigram GIN
 * index key for near-duplicate detection. Unicode letters (Urdu stems)
 * survive normalization.
 */
export function normalizeStem(html: string): string {
  return htmlToPlainText(html)
    .toLowerCase()
    .replace(/[^\p{L}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Truncated plain-text preview for list rows and catalog lines. */
export function stemPreview(html: string, maxLength = 160): string {
  const text = htmlToPlainText(html);
  return text.length <= maxLength ? text : `${text.slice(0, maxLength - 1)}…`;
}
