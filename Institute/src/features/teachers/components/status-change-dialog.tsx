"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";

import { DatePicker, FormDialog } from "@/components/forms";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import {
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { useSyncContext } from "@/offline/use-sync";

import { setEmploymentStatusAction } from "../actions";
import {
  EMPLOYMENT_STATUS_LABEL,
  employmentStatusChangeSchema,
  type EmploymentStatus,
} from "../schemas";

const formSchema = employmentStatusChangeSchema.omit({ teacherId: true });
type FormValues = z.infer<typeof formSchema>;

/**
 * Employment-status transition (07 §4.2 offboard, ONLINE-ONLY): resign/
 * terminate confirm with the effective date; the action ends live subject
 * assignments and vacates timetable slots in the same transaction (07 §4.7 —
 * no dangling forward references).
 */
export function StatusChangeDialog({
  open,
  onOpenChange,
  teacherId,
  teacherName,
  target,
  assignmentCount,
  today,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  teacherId: string;
  teacherName: string;
  target: EmploymentStatus;
  assignmentCount: number;
  /** Civil 'YYYY-MM-DD' default effective date. */
  today: string;
}) {
  const sync = useSyncContext();
  const leaving = target === "resigned" || target === "terminated";

  const form = useForm<FormValues>({
    resolver: zodResolver(formSchema),
    values: { status: target, effectiveFrom: today },
  });

  return (
    <FormDialog
      open={open}
      onOpenChange={onOpenChange}
      title={`Mark ${teacherName} as ${EMPLOYMENT_STATUS_LABEL[target].toLowerCase()}`}
      description={
        leaving
          ? "This cannot be undone from this screen. Attendance and marks history keep the teacher's name."
          : "The teacher stays assigned to their subjects."
      }
      form={form}
      submitLabel={EMPLOYMENT_STATUS_LABEL[target]}
      onSubmit={async (values) => {
        const result = await setEmploymentStatusAction({
          teacherId,
          status: values.status,
          effectiveFrom: values.effectiveFrom,
        });
        if (result.ok) {
          toast.success(
            `${teacherName} is now ${EMPLOYMENT_STATUS_LABEL[values.status].toLowerCase()}`,
            {
              description:
                result.data.endedAssignments > 0
                  ? `${result.data.endedAssignments} subject assignment(s) ended; ${result.data.vacatedScheduleSlots} timetable slot(s) need a replacement.`
                  : undefined,
            },
          );
          void sync?.client.syncNow();
        }
        return result;
      }}
    >
      {leaving && assignmentCount > 0 ? (
        <Alert>
          <AlertTitle>
            {assignmentCount} active subject assignment
            {assignmentCount === 1 ? "" : "s"} will end
          </AlertTitle>
          <AlertDescription>
            Their timetable slots become unassigned gaps — pick replacements in
            the Subjects module afterwards.
          </AlertDescription>
        </Alert>
      ) : null}
      <FormField
        control={form.control}
        name="effectiveFrom"
        render={({ field }) => (
          <FormItem>
            <FormLabel>Effective date</FormLabel>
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
    </FormDialog>
  );
}
