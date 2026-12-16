"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { useForm } from "react-hook-form";
import { toast } from "sonner";

import { DatePicker, FormSheet, MoneyInput } from "@/components/forms";
import {
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { todayInZone } from "@/lib/dates";
import { useSyncContext } from "@/offline/use-sync";

import { applyDiscountAction } from "@/features/fees/actions";
import {
  applyDiscountSchema,
  DISCOUNT_REASON_LABEL,
  DISCOUNT_REASONS,
  FEE_ITEM_TYPE_LABEL,
  FEE_ITEM_TYPES,
  type ApplyDiscountInput,
} from "@/features/fees/schemas";

/**
 * Apply discount / scholarship (08 §1.3 — `fees:approve`, ONLINE-ONLY, sync
 * §10). Scholarships are the same machinery with `reason='scholarship'`
 * (typically 100%), so one sheet covers both. Percentages never compound;
 * fixed amounts subtract after percentages — the invoice explains itself.
 */
export function DiscountSheet({
  studentId,
  studentName,
  timezone,
  open,
  onOpenChange,
}: {
  studentId: string;
  studentName: string;
  timezone: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const sync = useSyncContext();
  const today = todayInZone(timezone);
  const form = useForm<ApplyDiscountInput>({
    resolver: zodResolver(applyDiscountSchema),
    defaultValues: {
      kind: "percent",
      studentId,
      percentBp: 10_000,
      appliesTo: null,
      reason: "scholarship",
      effectiveFrom: today,
      effectiveTo: null,
    } as ApplyDiscountInput,
  });
  const kind = form.watch("kind");

  return (
    <FormSheet<ApplyDiscountInput>
      open={open}
      onOpenChange={onOpenChange}
      title={`Discount — ${studentName}`}
      description="Applies to future invoice generations from the effective date. Admin approval is recorded."
      form={form}
      submitLabel="Apply discount"
      onSubmit={(values) => applyDiscountAction({ ...values, studentId })}
      onSuccess={() => {
        toast.success("Discount applied.");
        void sync?.client.syncNow();
      }}
    >
      <FormField
        control={form.control}
        name="kind"
        render={({ field }) => (
          <FormItem>
            <FormLabel>Type</FormLabel>
            <Select
              value={field.value}
              onValueChange={(value) => {
                field.onChange(value);
                if (value === "percent") {
                  form.setValue("percentBp", 10_000);
                } else {
                  form.setValue("amountPaisa", "");
                }
              }}
            >
              <FormControl>
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
              </FormControl>
              <SelectContent>
                <SelectItem value="percent">Percentage</SelectItem>
                <SelectItem value="fixed">Fixed amount</SelectItem>
              </SelectContent>
            </Select>
            <FormMessage />
          </FormItem>
        )}
      />

      {kind === "percent" ? (
        <FormField
          control={form.control}
          name="percentBp"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Percentage (100 = full waiver)</FormLabel>
              <FormControl>
                <Input
                  type="number"
                  min={0.01}
                  max={100}
                  step={0.25}
                  value={
                    typeof field.value === "number" ? field.value / 100 : ""
                  }
                  onChange={(event) => {
                    const percent = Number(event.target.value);
                    field.onChange(
                      Number.isFinite(percent) ? Math.round(percent * 100) : 0,
                    );
                  }}
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
      ) : (
        <FormField
          control={form.control}
          name="amountPaisa"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Amount per month</FormLabel>
              <FormControl>
                <MoneyInput
                  value={typeof field.value === "string" ? field.value : ""}
                  onValueChange={field.onChange}
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
      )}

      <FormField
        control={form.control}
        name="reason"
        render={({ field }) => (
          <FormItem>
            <FormLabel>Reason</FormLabel>
            <Select value={field.value} onValueChange={field.onChange}>
              <FormControl>
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
              </FormControl>
              <SelectContent>
                {DISCOUNT_REASONS.map((reason) => (
                  <SelectItem key={reason} value={reason}>
                    {DISCOUNT_REASON_LABEL[reason]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <FormMessage />
          </FormItem>
        )}
      />

      <FormField
        control={form.control}
        name="appliesTo"
        render={({ field }) => (
          <FormItem>
            <FormLabel>Applies to</FormLabel>
            <Select
              value={field.value ?? "all"}
              onValueChange={(value) =>
                field.onChange(value === "all" ? null : value)
              }
            >
              <FormControl>
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
              </FormControl>
              <SelectContent>
                <SelectItem value="all">All fee items</SelectItem>
                {FEE_ITEM_TYPES.map((type) => (
                  <SelectItem key={type} value={type}>
                    {FEE_ITEM_TYPE_LABEL[type]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <FormMessage />
          </FormItem>
        )}
      />

      <FormField
        control={form.control}
        name="reasonNote"
        render={({ field }) => (
          <FormItem>
            <FormLabel>Note (optional)</FormLabel>
            <FormControl>
              <Input
                value={field.value ?? ""}
                onChange={field.onChange}
                maxLength={500}
              />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />

      <FormField
        control={form.control}
        name="effectiveFrom"
        render={({ field }) => (
          <FormItem>
            <FormLabel>Effective from</FormLabel>
            <FormControl>
              <DatePicker
                value={field.value}
                onValueChange={(value) => field.onChange(value ?? "")}
              />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />
    </FormSheet>
  );
}
