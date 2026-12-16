"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import * as React from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";

import { FormDialog } from "@/components/forms";
import {
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";

import { scheduleAnnouncementAction } from "../actions";
import { LOCAL_DATETIME_PATTERN } from "../schemas";

/**
 * Schedule/reschedule dialog (admin approval intent, ADR-5 A): picks the
 * publish instant (+ optional expiry); the 5-minutely `dispatch-announcements`
 * publisher claims the row when due (accepted SLA — 08 §3.3).
 */

const scheduleFormSchema = z
  .object({
    publishAtLocal: z
      .string()
      .regex(LOCAL_DATETIME_PATTERN, "Pick a publish time"),
    expiresAtLocal: z.string(),
  })
  .superRefine((values, ctx) => {
    if (
      LOCAL_DATETIME_PATTERN.test(values.publishAtLocal) &&
      new Date(values.publishAtLocal).getTime() <= Date.now()
    ) {
      ctx.addIssue({
        code: "custom",
        message: "The publish time must be in the future",
        path: ["publishAtLocal"],
      });
    }
    if (
      values.expiresAtLocal !== "" &&
      (!LOCAL_DATETIME_PATTERN.test(values.expiresAtLocal) ||
        new Date(values.expiresAtLocal).getTime() <=
          new Date(values.publishAtLocal).getTime())
    ) {
      ctx.addIssue({
        code: "custom",
        message: "Expiry must be after the publish time",
        path: ["expiresAtLocal"],
      });
    }
  });
type ScheduleFormValues = z.infer<typeof scheduleFormSchema>;

export function ScheduleDialog({
  open,
  onOpenChange,
  announcementId,
  title,
  onScheduled,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  announcementId: string | null;
  title: string;
  onScheduled: () => void;
}) {
  const form = useForm<ScheduleFormValues>({
    resolver: zodResolver(scheduleFormSchema),
    defaultValues: { publishAtLocal: "", expiresAtLocal: "" },
  });

  React.useEffect(() => {
    if (open) form.reset({ publishAtLocal: "", expiresAtLocal: "" });
  }, [open, form]);

  return (
    <FormDialog
      open={open}
      onOpenChange={onOpenChange}
      title={`Schedule '${title}'`}
      description="The publisher sends it within 5 minutes of the chosen time."
      form={form}
      submitLabel="Schedule"
      onSubmit={async (values) => {
        if (announcementId === null) return undefined;
        const result = await scheduleAnnouncementAction({
          announcementId,
          publishAt: new Date(values.publishAtLocal).toISOString(),
          ...(values.expiresAtLocal !== ""
            ? { expiresAt: new Date(values.expiresAtLocal).toISOString() }
            : {}),
        });
        if (result.ok) {
          toast.success("Announcement scheduled.");
          onScheduled();
        }
        return result;
      }}
    >
      <FormField
        control={form.control}
        name="publishAtLocal"
        render={({ field }) => (
          <FormItem>
            <FormLabel>Publish at</FormLabel>
            <FormControl>
              <Input type="datetime-local" {...field} />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />
      <FormField
        control={form.control}
        name="expiresAtLocal"
        render={({ field }) => (
          <FormItem>
            <FormLabel>Expires at (optional)</FormLabel>
            <FormControl>
              <Input type="datetime-local" {...field} />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />
    </FormDialog>
  );
}
