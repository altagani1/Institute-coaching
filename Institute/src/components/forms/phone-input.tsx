"use client";

import * as React from "react";

import { Input } from "@/components/ui/input";

/**
 * Pakistani phone input. The form value is the **normalized local form** —
 * digits only, leading `0` (`"03001234567"`, `"0423588007"`); international
 * prefixes (`+92`, `0092`, bare `92`) are folded to `0` as the user types.
 * Mobile numbers display grouped `0300 1234567` on blur. Validation depth
 * (lengths, allowed ranges) belongs to the module Zod schema.
 */

/** Fold `+92`/`0092`/`92…` to the local `0…` form; strip separators. */
export function normalizePkPhone(input: string): string {
  const digits = input.replace(/[\s\-().]/g, "");
  const stripped = digits.startsWith("+") ? digits.slice(1) : digits;
  if (!/^\d*$/.test(stripped)) return stripped.replace(/\D/g, "");
  if (stripped.startsWith("0092")) return `0${stripped.slice(4)}`;
  if (digits.startsWith("+92") || (stripped.startsWith("92") && stripped.length > 4)) {
    return `0${stripped.slice(2)}`;
  }
  return stripped;
}

/** Display grouping: mobiles as `0300 1234567`; anything else verbatim. */
export function formatPkPhone(normalized: string): string {
  if (/^03\d{9}$/.test(normalized)) {
    return `${normalized.slice(0, 4)} ${normalized.slice(4)}`;
  }
  return normalized;
}

export function PhoneInput({
  value,
  onValueChange,
  placeholder = "0300 1234567",
  ...props
}: Omit<
  React.ComponentProps<typeof Input>,
  "value" | "onChange" | "type" | "inputMode"
> & {
  /** Normalized local form (`"03001234567"`), or `""` for empty. */
  value: string;
  onValueChange: (normalized: string) => void;
}) {
  // Derived display, no effects (same pattern as MoneyInput): the user's
  // draft shows while it normalizes to the current value; external changes
  // derive the grouped display.
  const [draft, setDraft] = React.useState<{
    value: string;
    text: string;
  } | null>(null);
  const text =
    draft !== null && draft.value === value ? draft.text : formatPkPhone(value);

  return (
    <Input
      type="tel"
      inputMode="tel"
      autoComplete="tel"
      placeholder={placeholder}
      value={text}
      onChange={(event) => {
        const next = event.target.value;
        const normalized = normalizePkPhone(next);
        setDraft({ value: normalized, text: next });
        onValueChange(normalized);
      }}
      onBlur={(event) => {
        setDraft(null);
        props.onBlur?.(event);
      }}
      {...props}
    />
  );
}
