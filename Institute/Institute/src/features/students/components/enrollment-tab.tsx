"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import {
  ArrowRightLeftIcon,
  GraduationCapIcon,
  UserMinusIcon,
  UserPlusIcon,
} from "lucide-react";
import * as React from "react";
import { useForm, useWatch } from "react-hook-form";
import { toast } from "sonner";

import { RecordSyncChip } from "@/components/data-table";
import { ComboBox, DatePicker, FormDialog, FormRow } from "@/components/forms";
import { StatusBadge } from "@/components/detail-page";
import { EmptyState } from "@/components/states/empty-state";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { formatCivil, isValidCivilDate, toCivilDate } from "@/lib/dates";
import type { OfflineDb } from "@/offline/db";
import { useSyncContext } from "@/offline/use-sync";
import {
  useBatches,
  useClasses,
  useSections,
  useSubjects,
} from "@/features/students/structure-hooks";
import {
  changeEnrollmentAction,
  deactivateStudentAction,
} from "@/features/students/actions";
import { useSectionOccupancy } from "@/features/students/hooks";
import {
  changeEnrollmentSchema,
  deactivateStudentSchema,
  WITHDRAW_REASON_LABELS,
  WITHDRAW_REASONS,
  type ChangeEnrollmentInput,
  type DeactivateStudentInput,
} from "@/features/students/schemas";
import type {
  StudentEnrollmentRow,
  StudentRow,
  StudentSubjectRow,
} from "@/features/students/types";

/**
 * Enrollment tab (07 §3.2 state machine): history timeline from the mirror +
 * the ONLINE-ONLY transitions per 03 §10.2 — transfer / promote / re-admit
 * (`changeEnrollment`) and deactivate (`setStudentStatus`). Buttons disable
 * offline with a plain-language hint; a successful action triggers
 * `syncNow()` so the mirror converges immediately.
 */

const ENROLLMENT_STATUS_LABEL: Record<string, string> = {
  active: "Active",
  transferred: "Transferred",
  promoted: "Promoted",
  completed: "Completed",
  withdrawn: "Withdrawn",
  struck_off: "Struck off",
};

function localToday(): string {
  return toCivilDate(new Date(), Intl.DateTimeFormat().resolvedOptions().timeZone);
}

export function EnrollmentTab({
  db,
  student,
  enrollments,
  activeSubjects,
  canEdit,
  online,
}: {
  db: OfflineDb;
  student: StudentRow;
  enrollments: StudentEnrollmentRow[];
  activeSubjects: StudentSubjectRow[];
  canEdit: boolean;
  online: boolean;
}) {
  const classes = useClasses(db);
  const sections = useSections(db);
  const batches = useBatches(db);
  const subjects = useSubjects(db);
  const [changeDialog, setChangeDialog] = React.useState<{
    open: boolean;
    kind: "transfer" | "promote";
  }>({ open: false, kind: "transfer" });
  const [deactivateOpen, setDeactivateOpen] = React.useState(false);

  const className = (id: string) => classes?.find((c) => c.id === id)?.name ?? "…";
  const sectionName = (id: string) => sections?.find((s) => s.id === id)?.name ?? "…";
  const batchName = (id: string) => batches?.find((b) => b.id === id)?.name ?? "…";

  const active = enrollments.find((row) => row.status === "active");
  const subjectNames = (subjects ?? [])
    .filter((s) => activeSubjects.some((row) => row.subject_id === s.id))
    .map((s) => s.name);

  const offlineHint = online ? undefined : "Requires connection";

  return (
    <div className="flex flex-col gap-4">
      {canEdit ? (
        <div className="flex flex-wrap justify-end gap-2">
          {active !== undefined ? (
            <>
              <Button
                variant="outline"
                size="sm"
                disabled={!online}
                title={offlineHint}
                onClick={() => setChangeDialog({ open: true, kind: "transfer" })}
              >
                <ArrowRightLeftIcon />
                Transfer
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={!online}
                title={offlineHint}
                onClick={() => setChangeDialog({ open: true, kind: "promote" })}
              >
                <GraduationCapIcon />
                Promote
              </Button>
              <Button
                variant="outline"
                size="sm"
                className="text-destructive"
                disabled={!online}
                title={offlineHint}
                onClick={() => setDeactivateOpen(true)}
              >
                <UserMinusIcon />
                Deactivate
              </Button>
            </>
          ) : (
            <Button
              size="sm"
              disabled={!online}
              title={offlineHint}
              onClick={() => setChangeDialog({ open: true, kind: "transfer" })}
            >
              <UserPlusIcon />
              Re-admit
            </Button>
          )}
        </div>
      ) : null}

      {active !== undefined && subjectNames.length > 0 ? (
        <p className="text-sm text-muted-foreground">
          Subjects: <span className="text-foreground">{subjectNames.join(", ")}</span>
        </p>
      ) : null}

      {enrollments.length === 0 ? (
        <EmptyState
          title="No enrollment history"
          description="Re-admit the student to create an active enrollment."
        />
      ) : (
        <ol className="flex flex-col gap-3">
          {enrollments.map((enrollment) => (
            <li
              key={enrollment.id}
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border p-3"
            >
              <div className="flex flex-col gap-1">
                <span className="flex items-center gap-2 font-medium">
                  {className(enrollment.class_id)} – {sectionName(enrollment.section_id)}
                  <span className="text-muted-foreground">
                    · {batchName(enrollment.batch_id)}
                  </span>
                  <RecordSyncChip entityId={enrollment.id} row={enrollment} />
                </span>
                <span className="text-xs text-muted-foreground">
                  {isValidCivilDate(enrollment.enrolled_on)
                    ? formatCivil(enrollment.enrolled_on, "medium")
                    : enrollment.enrolled_on}
                  {enrollment.ended_on !== null
                    ? ` → ${
                        isValidCivilDate(enrollment.ended_on)
                          ? formatCivil(enrollment.ended_on, "medium")
                          : enrollment.ended_on
                      }`
                    : " → present"}
                  {enrollment.end_reason !== null
                    ? ` · ${WITHDRAW_REASON_LABELS[enrollment.end_reason as keyof typeof WITHDRAW_REASON_LABELS] ?? enrollment.end_reason}`
                    : ""}
                </span>
              </div>
              <div className="flex items-center gap-2">
                {enrollment.roll_no !== null ? (
                  <Badge variant="outline" className="font-mono">
                    Roll {enrollment.roll_no}
                  </Badge>
                ) : null}
                <StatusBadge
                  status={enrollment.status === "active" ? "present" : enrollment.status === "withdrawn" ? "absent" : enrollment.status}
                  label={ENROLLMENT_STATUS_LABEL[enrollment.status] ?? enrollment.status}
                />
              </div>
            </li>
          ))}
        </ol>
      )}

      <ChangeEnrollmentDialog
        db={db}
        student={student}
        active={active}
        kind={changeDialog.kind}
        open={changeDialog.open}
        onOpenChange={(open) => setChangeDialog((s) => ({ ...s, open }))}
      />
      <DeactivateDialog
        student={student}
        open={deactivateOpen}
        onOpenChange={setDeactivateOpen}
      />
    </div>
  );
}

/* -------------------------------------------------------------------------- *
 * Transfer / promote / re-admit — SA changeEnrollment (03 §10.2)
 * -------------------------------------------------------------------------- */

function ChangeEnrollmentDialog({
  db,
  student,
  active,
  kind,
  open,
  onOpenChange,
}: {
  db: OfflineDb;
  student: StudentRow;
  active: StudentEnrollmentRow | undefined;
  kind: "transfer" | "promote";
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const sync = useSyncContext();
  const classes = useClasses(db);
  const sections = useSections(db);
  const batches = useBatches(db);

  const form = useForm<ChangeEnrollmentInput>({
    resolver: zodResolver(changeEnrollmentSchema),
    defaultValues: {
      studentId: student.id,
      classId: "",
      sectionId: "",
      batchId: "",
      effectiveOn: localToday(),
      kind,
    },
  });

  React.useEffect(() => {
    if (open) {
      form.reset({
        studentId: student.id,
        classId: "",
        sectionId: "",
        batchId: active?.batch_id ?? "",
        effectiveOn: localToday(),
        kind,
      });
    }
  }, [open, kind, student.id, active?.batch_id, form]);

  const classId = useWatch({ control: form.control, name: "classId" });
  const sectionId = useWatch({ control: form.control, name: "sectionId" });
  const batchId = useWatch({ control: form.control, name: "batchId" });
  const occupancy = useSectionOccupancy({
    ...(classId === "" ? {} : { classId }),
    ...(sectionId === "" ? {} : { sectionId }),
    ...(batchId === "" ? {} : { batchId }),
  });
  const capacity = sections?.find((s) => s.id === sectionId)?.capacity;

  const title =
    active === undefined
      ? `Re-admit ${student.full_name}`
      : kind === "promote"
        ? `Promote ${student.full_name}`
        : `Transfer ${student.full_name}`;

  return (
    <FormDialog<ChangeEnrollmentInput, { enrollmentId: string; rollNo: string }>
      open={open}
      onOpenChange={onOpenChange}
      title={title}
      description={
        active === undefined
          ? "Creates a fresh active enrollment; the admission number stays the same."
          : "The current enrollment becomes history and a new one starts with a fresh roll number."
      }
      form={form}
      submitLabel={active === undefined ? "Re-admit" : kind === "promote" ? "Promote" : "Transfer"}
      onSubmit={(values) => changeEnrollmentAction(values)}
      onSuccess={(data) => {
        toast.success(
          data === undefined
            ? "Enrollment updated"
            : `Enrolled — roll number ${data.rollNo}`,
        );
        void sync?.client.syncNow();
      }}
    >
      <FormRow>
        <FormField
          control={form.control}
          name="batchId"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Batch</FormLabel>
              <FormControl>
                <ComboBox
                  options={(batches ?? [])
                    .filter((b) => b.status === "active")
                    .map((b) => ({ value: b.id, label: b.name }))}
                  value={field.value}
                  onValueChange={(value) => field.onChange(value ?? "")}
                  placeholder="Pick a batch"
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        <FormField
          control={form.control}
          name="effectiveOn"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Effective date</FormLabel>
              <FormControl>
                <DatePicker
                  value={field.value === "" ? undefined : field.value}
                  onValueChange={(civil) => field.onChange(civil ?? "")}
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
      </FormRow>
      <FormRow>
        <FormField
          control={form.control}
          name="classId"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Class</FormLabel>
              <FormControl>
                <ComboBox
                  options={(classes ?? []).map((c) => ({ value: c.id, label: c.name }))}
                  value={field.value}
                  onValueChange={(value) => {
                    field.onChange(value ?? "");
                    form.setValue("sectionId", "");
                  }}
                  placeholder="Pick a class"
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        <FormField
          control={form.control}
          name="sectionId"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Section</FormLabel>
              <FormControl>
                <ComboBox
                  options={(sections ?? [])
                    .filter((s) => classId === "" || s.class_id === classId)
                    .map((s) => ({ value: s.id, label: s.name }))}
                  value={field.value}
                  onValueChange={(value) => field.onChange(value ?? "")}
                  placeholder="Pick a section"
                  disabled={classId === ""}
                />
              </FormControl>
              {sectionId !== "" && capacity !== undefined ? (
                <p className="text-xs text-muted-foreground">
                  {occupancy ?? 0}/{capacity} seats taken
                </p>
              ) : null}
              <FormMessage />
            </FormItem>
          )}
        />
      </FormRow>
    </FormDialog>
  );
}

/* -------------------------------------------------------------------------- *
 * Deactivate — SA setStudentStatus (07 §3.2: withdrawn + reason)
 * -------------------------------------------------------------------------- */

function DeactivateDialog({
  student,
  open,
  onOpenChange,
}: {
  student: StudentRow;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const sync = useSyncContext();
  const form = useForm<DeactivateStudentInput>({
    resolver: zodResolver(deactivateStudentSchema),
    defaultValues: {
      studentId: student.id,
      reason: "left",
      endedOn: localToday(),
    },
  });

  React.useEffect(() => {
    if (open) {
      form.reset({ studentId: student.id, reason: "left", endedOn: localToday() });
    }
  }, [open, student.id, form]);

  return (
    <FormDialog<DeactivateStudentInput, { studentId: string }>
      open={open}
      onOpenChange={onOpenChange}
      title={`Deactivate ${student.full_name}?`}
      description="Ends the active enrollment and stops fee invoicing from the next cycle. The history stays."
      form={form}
      submitLabel="Deactivate"
      onSubmit={(values) => deactivateStudentAction(values)}
      onSuccess={() => {
        toast.success("Student deactivated");
        void sync?.client.syncNow();
      }}
    >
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
                {WITHDRAW_REASONS.map((reason) => (
                  <SelectItem key={reason} value={reason}>
                    {WITHDRAW_REASON_LABELS[reason]}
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
        name="endedOn"
        render={({ field }) => (
          <FormItem>
            <FormLabel>Leaving date</FormLabel>
            <FormControl>
              <DatePicker
                value={field.value === "" ? undefined : field.value}
                onValueChange={(civil) => field.onChange(civil ?? "")}
              />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />
    </FormDialog>
  );
}
