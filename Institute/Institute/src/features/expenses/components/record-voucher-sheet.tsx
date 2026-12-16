"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { useForm } from "react-hook-form";
import { toast } from "sonner";

import {
  ComboBox,
  DatePicker,
  FormRow,
  FormSheet,
  MoneyInput,
} from "@/components/forms";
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
import { Textarea } from "@/components/ui/textarea";
import { todayInZone } from "@/lib/dates";
import { newId } from "@/lib/ids";
import { useOnlineStatus } from "@/hooks/use-online-status";
import type { OfflineDb } from "@/offline/db";

import { useExpenseCategories } from "../hooks";
import { enqueueCreateVoucher } from "../mutations.offline";
import {
  PAYMENT_METHOD_LABEL,
  PAYMENT_METHODS,
  voucherFormSchema,
  type VoucherFormValues,
} from "../schemas";

/**
 * Record-voucher sheet — THE quick daily flow (08 §2.2), fully offline:
 * the submit is the `expenses.createVoucher` outbox enqueue (single write
 * path even online); the list shows the new row instantly with a pending
 * chip and the provisional `PRV-…` reference until the ack lands.
 */
export function RecordVoucherSheet({
  db,
  open,
  onOpenChange,
}: {
  db: OfflineDb;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const online = useOnlineStatus();
  const categories = useExpenseCategories(db);

  const form = useForm<VoucherFormValues>({
    resolver: zodResolver(voucherFormSchema),
    defaultValues: {
      categoryId: "",
      amountPaisa: "",
      expenseDate: todayInZone("Asia/Karachi"),
      method: "cash",
      methodRef: "",
      payeeName: "",
      description: "",
    },
  });

  return (
    <FormSheet
      open={open}
      onOpenChange={onOpenChange}
      title="Record expense"
      description="Saved on this device instantly — the voucher number issues on sync."
      form={form}
      submitLabel="Record"
      stayOpenOnSuccess={false}
      onSubmit={async (values) => {
        const { provisionalNo } = await enqueueCreateVoucher(db, newId(), values);
        toast.success(
          online
            ? "Expense recorded — syncing now."
            : "Expense saved on this device.",
          {
            description:
              provisionalNo === undefined
                ? undefined
                : `Provisional reference ${provisionalNo}`,
          },
        );
      }}
    >
      <FormField
        control={form.control}
        name="categoryId"
        render={({ field }) => (
          <FormItem>
            <FormLabel>Category</FormLabel>
            <FormControl>
              <ComboBox
                options={(categories ?? []).map((category) => ({
                  value: category.id,
                  label: category.name,
                }))}
                value={field.value === "" ? undefined : field.value}
                onValueChange={(value) => field.onChange(value ?? "")}
                placeholder="Pick a category"
                searchPlaceholder="Search categories…"
              />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />
      <FormRow>
        <FormField
          control={form.control}
          name="amountPaisa"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Amount</FormLabel>
              <FormControl>
                <MoneyInput value={field.value} onValueChange={field.onChange} />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        <FormField
          control={form.control}
          name="expenseDate"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Date</FormLabel>
              <FormControl>
                <DatePicker value={field.value} onValueChange={(v) => field.onChange(v ?? "")} />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
      </FormRow>
      <FormRow>
        <FormField
          control={form.control}
          name="method"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Method</FormLabel>
              <Select value={field.value} onValueChange={field.onChange}>
                <FormControl>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                </FormControl>
                <SelectContent>
                  {PAYMENT_METHODS.map((method) => (
                    <SelectItem key={method} value={method}>
                      {PAYMENT_METHOD_LABEL[method]}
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
          name="methodRef"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Reference</FormLabel>
              <FormControl>
                <Input placeholder="Cheque / txn # (optional)" {...field} />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
      </FormRow>
      <FormField
        control={form.control}
        name="payeeName"
        render={({ field }) => (
          <FormItem>
            <FormLabel>Paid to</FormLabel>
            <FormControl>
              <Input placeholder="e.g. LESCO, landlord (optional)" {...field} />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />
      <FormField
        control={form.control}
        name="description"
        render={({ field }) => (
          <FormItem>
            <FormLabel>Note</FormLabel>
            <FormControl>
              <Textarea rows={2} placeholder="What was this for? (optional)" {...field} />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />
    </FormSheet>
  );
}
