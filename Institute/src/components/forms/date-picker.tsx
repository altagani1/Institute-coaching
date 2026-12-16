"use client";

import { CalendarIcon } from "lucide-react";
import * as React from "react";

import { Button } from "@/components/ui/button";
import { Calendar } from "@/components/ui/calendar";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { asCivilDate, formatCivil, isValidCivilDate, type CivilDate } from "@/lib/dates";
import { cn } from "@/lib/utils";

/**
 * Calendar-day picker with **civil `'YYYY-MM-DD'` strings in and out**
 * (ADR-8): the wire/form value is never a `Date`. Internally react-day-picker
 * works in LOCAL `Date`s constructed from calendar parts, so the selected
 * day can never shift across timezones.
 */

/** Civil string → local `Date` for react-day-picker (calendar parts only). */
export function civilToLocalDate(civil: CivilDate): Date {
  const value = asCivilDate(civil);
  return new Date(
    Number(value.slice(0, 4)),
    Number(value.slice(5, 7)) - 1,
    Number(value.slice(8, 10)),
  );
}

/** Local `Date` from react-day-picker → civil string (calendar parts only). */
export function localDateToCivil(date: Date): CivilDate {
  const y = String(date.getFullYear()).padStart(4, "0");
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return asCivilDate(`${y}-${m}-${d}`);
}

export function DatePicker({
  value,
  onValueChange,
  placeholder = "Pick a date",
  disabled,
  fromDate,
  toDate,
  className,
  id,
  "aria-invalid": ariaInvalid,
}: {
  /** Civil `'YYYY-MM-DD'` string; `undefined`/`""` for unset. */
  value: string | undefined;
  onValueChange: (value: CivilDate | undefined) => void;
  placeholder?: string;
  disabled?: boolean;
  /** Civil bounds (inclusive). */
  fromDate?: CivilDate;
  toDate?: CivilDate;
  className?: string;
  id?: string;
  "aria-invalid"?: React.AriaAttributes["aria-invalid"];
}) {
  const [open, setOpen] = React.useState(false);
  const civil =
    value !== undefined && value !== "" && isValidCivilDate(value)
      ? value
      : undefined;
  const selected = civil === undefined ? undefined : civilToLocalDate(civil);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          id={id}
          type="button"
          variant="outline"
          aria-invalid={ariaInvalid}
          disabled={disabled}
          className={cn(
            "w-full justify-start font-normal",
            civil === undefined && "text-muted-foreground",
            className,
          )}
        >
          <CalendarIcon className="opacity-50" />
          {civil === undefined ? placeholder : formatCivil(civil, "medium")}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-auto p-0">
        <Calendar
          mode="single"
          selected={selected}
          defaultMonth={selected}
          captionLayout="dropdown"
          disabled={[
            ...(fromDate === undefined
              ? []
              : [{ before: civilToLocalDate(fromDate) }]),
            ...(toDate === undefined
              ? []
              : [{ after: civilToLocalDate(toDate) }]),
          ]}
          onSelect={(date) => {
            onValueChange(date === undefined ? undefined : localDateToCivil(date));
            setOpen(false);
          }}
        />
      </PopoverContent>
    </Popover>
  );
}
