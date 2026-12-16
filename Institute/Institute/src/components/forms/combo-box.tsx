"use client";

import { CheckIcon, ChevronsUpDownIcon } from "lucide-react";
import * as React from "react";

import { Button } from "@/components/ui/button";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { cn } from "@/lib/utils";

/**
 * Searchable select over LOCAL data (06 §5 + UI doctrine: pickers filter
 * instantly against the Dexie mirror — build `options` from `useLiveData`).
 * Uses cmdk fuzzy matching over `label` + `keywords` (e.g. admission no,
 * guardian phone). Single value, string-keyed.
 */

export interface ComboBoxOption {
  value: string;
  label: string;
  /** Extra search terms (searched, not displayed). */
  keywords?: string[];
  disabled?: boolean;
}

export function ComboBox({
  options,
  value,
  onValueChange,
  placeholder = "Select…",
  searchPlaceholder = "Search…",
  emptyText = "No match found.",
  disabled,
  clearable = false,
  className,
  id,
  "aria-invalid": ariaInvalid,
}: {
  options: readonly ComboBoxOption[];
  /** Selected option `value`, or `undefined`/`""` for none. */
  value: string | undefined;
  onValueChange: (value: string | undefined) => void;
  placeholder?: string;
  searchPlaceholder?: string;
  emptyText?: string;
  disabled?: boolean;
  /** Selecting the selected option again clears it. */
  clearable?: boolean;
  className?: string;
  id?: string;
  "aria-invalid"?: React.AriaAttributes["aria-invalid"];
}) {
  const [open, setOpen] = React.useState(false);
  const selected = options.find((option) => option.value === value);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          id={id}
          type="button"
          variant="outline"
          role="combobox"
          aria-expanded={open}
          aria-invalid={ariaInvalid}
          disabled={disabled}
          className={cn(
            "w-full justify-between font-normal",
            selected === undefined && "text-muted-foreground",
            className,
          )}
        >
          <span className="truncate">{selected?.label ?? placeholder}</span>
          <ChevronsUpDownIcon className="opacity-50" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="w-(--radix-popover-trigger-width) p-0"
      >
        <Command>
          <CommandInput placeholder={searchPlaceholder} />
          <CommandList>
            <CommandEmpty>{emptyText}</CommandEmpty>
            <CommandGroup>
              {options.map((option) => (
                <CommandItem
                  key={option.value}
                  value={option.value}
                  keywords={[option.label, ...(option.keywords ?? [])]}
                  disabled={option.disabled}
                  onSelect={(next) => {
                    onValueChange(
                      clearable && next === value ? undefined : next,
                    );
                    setOpen(false);
                  }}
                >
                  <CheckIcon
                    className={cn(
                      option.value === value ? "opacity-100" : "opacity-0",
                    )}
                  />
                  {option.label}
                </CommandItem>
              ))}
            </CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
