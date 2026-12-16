"use client";

import * as React from "react";

import { Input } from "@/components/ui/input";
import { paisaFromJSON, paisaToJSON, parsePKRInput } from "@/lib/money";
import { cn } from "@/lib/utils";

/**
 * PKR amount input with **integer-paisa strings in and out** (ADR-7: money
 * is integer paisa; the string form is the JSON/form transport). The user
 * types rupees (`"3,500"`, `"1234.56"`); the form value is the paisa string
 * (`"350000"`), or `""` while empty/invalid — module Zod schemas
 * (`PaisaStringSchema`) reject `""` with their own message.
 */

/** Paisa string → user-facing rupee text (`"350000"` → `"3,500"`). */
export function paisaStringToDisplay(paisaString: string): string {
  if (paisaString === "") return "";
  const paisa = paisaFromJSON(paisaString);
  const negative = paisa < 0n;
  const abs = negative ? -paisa : paisa;
  const rupees = abs / 100n;
  const fraction = abs % 100n;
  const grouped = new Intl.NumberFormat("en-PK", {
    useGrouping: true,
  }).format(rupees);
  const sign = negative ? "-" : "";
  return fraction === 0n
    ? `${sign}${grouped}`
    : `${sign}${grouped}.${fraction.toString().padStart(2, "0")}`;
}

/** User rupee text → paisa string, or `""` when empty/unparseable. */
export function displayToPaisaString(text: string): string {
  if (text.trim() === "") return "";
  const paisa = parsePKRInput(text);
  return paisa === null ? "" : paisaToJSON(paisa);
}

export function MoneyInput({
  value,
  onValueChange,
  className,
  placeholder = "0",
  ...props
}: Omit<
  React.ComponentProps<typeof Input>,
  "value" | "onChange" | "type" | "inputMode"
> & {
  /** Integer paisa as a decimal string (`"350000"`), or `""` for empty. */
  value: string;
  onValueChange: (paisaString: string) => void;
}) {
  // Derived display, no effects: while the user's draft parses to the
  // current form value, show the draft verbatim; otherwise (external change
  // — form.reset, server refresh) derive the display from the value.
  const [draft, setDraft] = React.useState<{
    value: string;
    text: string;
  } | null>(null);
  const text =
    draft !== null && draft.value === value
      ? draft.text
      : paisaStringToDisplay(value);

  return (
    <div className={cn("relative", className)}>
      <span
        aria-hidden="true"
        className="pointer-events-none absolute inset-y-0 left-3 flex items-center text-sm text-muted-foreground"
      >
        Rs
      </span>
      <Input
        type="text"
        inputMode="decimal"
        autoComplete="off"
        placeholder={placeholder}
        className="pl-9 text-right tabular-nums"
        value={text}
        onChange={(event) => {
          const next = event.target.value;
          const paisaString = displayToPaisaString(next);
          setDraft({ value: paisaString, text: next });
          onValueChange(paisaString);
        }}
        onBlur={(event) => {
          // Tidy display on blur: "3500.5" → "3,500.50".
          setDraft(null);
          props.onBlur?.(event);
        }}
        {...props}
      />
    </div>
  );
}
