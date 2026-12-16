"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import {
  CheckCircle2Icon,
  ChevronLeftIcon,
  ChevronRightIcon,
  PlusIcon,
  Trash2Icon,
  TriangleAlertIcon,
  UserPlusIcon,
} from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import * as React from "react";
import { useFieldArray, useForm, useWatch, type UseFormReturn } from "react-hook-form";
import { toast } from "sonner";

import {
  ComboBox,
  DatePicker,
  FormRow,
  FormSection,
  PhoneInput,
  SubmitButton,
} from "@/components/forms";
import { PageHeader } from "@/components/layout/page-header";
import { PageSkeleton } from "@/components/states/page-skeleton";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Form,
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
import { Separator } from "@/components/ui/separator";
import { Textarea } from "@/components/ui/textarea";
import { toCivilDate } from "@/lib/dates";
import { applyActionError, AppError } from "@/lib/errors";
import {
  useBatches,
  useClasses,
  useOfflineDb,
  useSections,
  useSubjects,
} from "@/features/students/structure-hooks";
import {
  useCan,
  useDuplicateSuspects,
  useSectionOccupancy,
} from "@/features/students/hooks";
import { enqueueAdmitStudent } from "@/features/students/mutations.offline";
import {
  admissionFormSchema,
  enrollmentStepSchema,
  GENDERS,
  GUARDIAN_RELATIONSHIPS,
  guardiansStepSchema,
  personalStepSchema,
  type AdmissionFormValues,
} from "@/features/students/schemas";

/**
 * Admission wizard (07 §3.2, 06 §5.4): one `useForm` for all steps (values
 * survive navigation), step sub-schema validation on “Next”, and ONE
 * aggregate `students.admit` outbox mutation on save — fully offline-capable
 * with a provisional `PRV-…` reference until the ack swaps in the official
 * admission number.
 */

const STEPS = [
  { key: "student", label: "Student" },
  { key: "guardians", label: "Guardians" },
  { key: "enrollment", label: "Enrollment" },
  { key: "review", label: "Review" },
] as const;

const RELATIONSHIP_LABELS: Record<string, string> = {
  father: "Father",
  mother: "Mother",
  brother: "Brother",
  sister: "Sister",
  grandparent: "Grandparent",
  uncle: "Uncle",
  aunt: "Aunt",
  other: "Other",
};

function localToday(): string {
  return toCivilDate(new Date(), Intl.DateTimeFormat().resolvedOptions().timeZone);
}

function defaultValues(): AdmissionFormValues {
  const today = localToday();
  return {
    student: {
      fullName: "",
      fatherName: "",
      gender: "male",
      dateOfBirth: "",
      bFormCnic: "",
      address: "",
      city: "",
      admissionDate: today,
      emergencyNotes: "",
    },
    guardians: [
      {
        fullName: "",
        relationship: "father",
        cnic: "",
        occupation: "",
        isPrimary: true,
        isEmergencyContact: true,
        phones: [{ phone: "", label: "", isPrimary: true, smsEnabled: true }],
      },
    ],
    enrollment: {
      batchId: "",
      classId: "",
      sectionId: "",
      subjectIds: [],
      enrolledOn: today,
    },
    note: "",
  };
}

interface Admitted {
  studentId: string;
  provisionalNo: string | undefined;
  name: string;
}

export function AdmissionWizard() {
  const router = useRouter();
  const db = useOfflineDb();
  const canAdmit = useCan("students:create");
  const [step, setStep] = React.useState(0);
  const [admitted, setAdmitted] = React.useState<Admitted | null>(null);

  const form = useForm<AdmissionFormValues>({
    resolver: zodResolver(admissionFormSchema),
    defaultValues: defaultValues(),
    mode: "onTouched",
  });

  const goNext = async (): Promise<void> => {
    const values = form.getValues();
    // Step sub-schema on “Next” (06 §5.4): field errors via trigger, then
    // the cross-field step rules.
    if (step === 0) {
      const ok = await form.trigger("student");
      if (!ok) return;
      const parsed = personalStepSchema.safeParse(values.student);
      if (!parsed.success) return;
    }
    if (step === 1) {
      const ok = await form.trigger("guardians");
      if (!ok) return;
      const parsed = guardiansStepSchema.safeParse({ guardians: values.guardians });
      if (!parsed.success) {
        const message = parsed.error.issues[0]?.message ?? "Check the guardians";
        form.setError("guardians", { type: "custom", message });
        return;
      }
      form.clearErrors("guardians");
    }
    if (step === 2) {
      const ok = await form.trigger("enrollment");
      if (!ok) return;
      const parsed = enrollmentStepSchema.safeParse(values.enrollment);
      if (!parsed.success) return;
    }
    setStep((current) => Math.min(current + 1, STEPS.length - 1));
  };

  const submit = form.handleSubmit(async (values) => {
    if (db === null) {
      toast.error("Offline storage is still starting up — try again.");
      return;
    }
    try {
      const result = await enqueueAdmitStudent(db, values);
      setAdmitted({
        studentId: result.studentId,
        provisionalNo: result.provisionalNo,
        name: values.student.fullName,
      });
      toast.success("Admission saved on this device", {
        description: "It syncs automatically — the official number follows.",
      });
    } catch (error) {
      const presentation = applyActionError(
        form,
        error instanceof AppError
          ? { code: error.code, message: error.message, requestId: "local" }
          : {
              code: "INT_UNEXPECTED",
              message: "Could not save the admission — try again.",
              requestId: "local",
            },
      );
      if (presentation.kind !== "fields") {
        toast.error(presentation.message, { description: presentation.code });
      }
    }
  });

  if (db === null) return <PageSkeleton />;
  if (!canAdmit) {
    return (
      <Alert variant="destructive">
        <AlertTitle>You cannot admit students</AlertTitle>
        <AlertDescription>
          Your role does not include the students:create permission.
        </AlertDescription>
      </Alert>
    );
  }

  if (admitted !== null) {
    return (
      <Card className="mx-auto max-w-lg">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <CheckCircle2Icon className="size-5 text-status-present" />
            {admitted.name} admitted
          </CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <p className="text-sm text-muted-foreground">
            Saved on this device and queued to sync. Provisional reference{" "}
            <span className="font-mono font-medium text-foreground">
              {admitted.provisionalNo ?? "—"}
            </span>{" "}
            — the official admission number replaces it as soon as the sync
            completes.
          </p>
          <div className="flex gap-2">
            <Button onClick={() => router.push(`/students/${admitted.studentId}`)}>
              Open profile
            </Button>
            <Button
              variant="outline"
              onClick={() => {
                form.reset(defaultValues());
                setAdmitted(null);
                setStep(0);
              }}
            >
              <UserPlusIcon />
              Admit another
            </Button>
          </div>
        </CardContent>
      </Card>
    );
  }

  return (
    <>
      <PageHeader
        title="New admission"
        description="Works offline — the admission queues and syncs automatically."
      />

      {/* Stepper */}
      <ol className="mb-6 flex flex-wrap items-center gap-2 text-sm">
        {STEPS.map((s, index) => (
          <li key={s.key} className="flex items-center gap-2">
            <span
              className={
                index === step
                  ? "flex size-6 items-center justify-center rounded-full bg-primary text-xs font-semibold text-primary-foreground"
                  : index < step
                    ? "flex size-6 items-center justify-center rounded-full bg-primary/15 text-xs font-semibold text-primary"
                    : "flex size-6 items-center justify-center rounded-full bg-muted text-xs font-semibold text-muted-foreground"
              }
            >
              {index + 1}
            </span>
            <span className={index === step ? "font-medium" : "text-muted-foreground"}>
              {s.label}
            </span>
            {index < STEPS.length - 1 ? (
              <ChevronRightIcon className="size-4 text-muted-foreground" />
            ) : null}
          </li>
        ))}
      </ol>

      <Form {...form}>
        <form onSubmit={(event) => void submit(event)} noValidate className="max-w-3xl">
          {step === 0 ? <StudentStep form={form} /> : null}
          {step === 1 ? <GuardiansStep form={form} /> : null}
          {step === 2 ? <EnrollmentStep form={form} /> : null}
          {step === 3 ? <ReviewStep form={form} /> : null}

          <div className="mt-6 flex items-center justify-between gap-2">
            <Button asChild variant="ghost" type="button">
              <Link href="/students">Cancel</Link>
            </Button>
            <div className="flex gap-2">
              {step > 0 ? (
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setStep((s) => Math.max(0, s - 1))}
                >
                  <ChevronLeftIcon />
                  Back
                </Button>
              ) : null}
              {step < STEPS.length - 1 ? (
                <Button type="button" onClick={() => void goNext()}>
                  Next
                  <ChevronRightIcon />
                </Button>
              ) : (
                <SubmitButton pending={form.formState.isSubmitting}>
                  Admit student
                </SubmitButton>
              )}
            </div>
          </div>
        </form>
      </Form>
    </>
  );
}

/* -------------------------------------------------------------------------- *
 * Step 1 — Student identity (+ advisory duplicate warning)
 * -------------------------------------------------------------------------- */

function StudentStep({ form }: { form: UseFormReturn<AdmissionFormValues> }) {
  // useWatch, NOT form.watch: form.watch only re-renders the component that
  // owns useForm (the wizard root) — under React Compiler memoization this
  // child never re-renders from it. useWatch subscribes locally.
  const fullName = useWatch({ control: form.control, name: "student.fullName" });
  const dateOfBirth = useWatch({ control: form.control, name: "student.dateOfBirth" });
  const fatherName = useWatch({ control: form.control, name: "student.fatherName" });
  const suspects = useDuplicateSuspects({ fullName, dateOfBirth, fatherName });

  return (
    <FormSection
      title="Student"
      description="Identity details. Photo upload is available online, after admission."
    >
      <FormRow>
        <FormField
          control={form.control}
          name="student.fullName"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Full name</FormLabel>
              <FormControl>
                <Input placeholder="e.g. Ahmed Khan" {...field} />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        <FormField
          control={form.control}
          name="student.fatherName"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Father&apos;s name</FormLabel>
              <FormControl>
                <Input placeholder="e.g. Imran Khan" {...field} />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
      </FormRow>
      <FormRow>
        <FormField
          control={form.control}
          name="student.gender"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Gender</FormLabel>
              <Select value={field.value} onValueChange={field.onChange}>
                <FormControl>
                  <SelectTrigger className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                </FormControl>
                <SelectContent>
                  {GENDERS.map((gender) => (
                    <SelectItem key={gender} value={gender}>
                      {gender === "male" ? "Male" : gender === "female" ? "Female" : "Other"}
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
          name="student.dateOfBirth"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Date of birth</FormLabel>
              <FormControl>
                <DatePicker
                  value={field.value === "" ? undefined : field.value}
                  onValueChange={(civil) => field.onChange(civil ?? "")}
                  placeholder="Optional"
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
          name="student.bFormCnic"
          render={({ field }) => (
            <FormItem>
              <FormLabel>B-Form / CNIC</FormLabel>
              <FormControl>
                <Input placeholder="35202-1234567-1 (optional)" inputMode="numeric" {...field} />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        <FormField
          control={form.control}
          name="student.admissionDate"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Admission date</FormLabel>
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
          name="student.address"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Address</FormLabel>
              <FormControl>
                <Input placeholder="House, street, area (optional)" {...field} />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        <FormField
          control={form.control}
          name="student.city"
          render={({ field }) => (
            <FormItem>
              <FormLabel>City</FormLabel>
              <FormControl>
                <Input placeholder="Optional" {...field} />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
      </FormRow>
      <FormField
        control={form.control}
        name="student.emergencyNotes"
        render={({ field }) => (
          <FormItem>
            <FormLabel>Emergency notes</FormLabel>
            <FormControl>
              <Textarea
                placeholder="Allergies, medical conditions… (optional)"
                rows={2}
                {...field}
              />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />

      {suspects !== undefined && suspects.length > 0 ? (
        <Alert>
          <TriangleAlertIcon />
          <AlertTitle>Possible duplicate</AlertTitle>
          <AlertDescription>
            {suspects.length === 1
              ? `A student named “${suspects[0]?.full_name}” with matching details already exists`
              : `${suspects.length} students with matching details already exist`}
            {" — "}the server re-checks the CNIC at sync. You can continue.
          </AlertDescription>
        </Alert>
      ) : null}
    </FormSection>
  );
}

/* -------------------------------------------------------------------------- *
 * Step 2 — Guardians & phones
 * -------------------------------------------------------------------------- */

function GuardiansStep({ form }: { form: UseFormReturn<AdmissionFormValues> }) {
  const guardians = useFieldArray({ control: form.control, name: "guardians" });
  const guardiansError = form.formState.errors.guardians;
  const rootMessage =
    typeof guardiansError?.message === "string"
      ? guardiansError.message
      : typeof guardiansError?.root?.message === "string"
        ? guardiansError.root.message
        : undefined;

  return (
    <FormSection
      title="Guardians & phones"
      description="At least one guardian with one phone number; exactly one guardian is the primary contact."
    >
      {rootMessage !== undefined ? (
        <Alert variant="destructive">
          <AlertTitle>{rootMessage}</AlertTitle>
        </Alert>
      ) : null}

      {guardians.fields.map((guardianField, index) => (
        <Card key={guardianField.id}>
          <CardHeader className="flex flex-row items-center justify-between">
            <CardTitle className="text-base">Guardian {index + 1}</CardTitle>
            {guardians.fields.length > 1 ? (
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label="Remove guardian"
                onClick={() => guardians.remove(index)}
              >
                <Trash2Icon />
              </Button>
            ) : null}
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            <FormRow>
              <FormField
                control={form.control}
                name={`guardians.${index}.fullName`}
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Name</FormLabel>
                    <FormControl>
                      <Input {...field} />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <FormField
                control={form.control}
                name={`guardians.${index}.relationship`}
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Relationship</FormLabel>
                    <Select value={field.value} onValueChange={field.onChange}>
                      <FormControl>
                        <SelectTrigger className="w-full">
                          <SelectValue />
                        </SelectTrigger>
                      </FormControl>
                      <SelectContent>
                        {GUARDIAN_RELATIONSHIPS.map((rel) => (
                          <SelectItem key={rel} value={rel}>
                            {RELATIONSHIP_LABELS[rel]}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <FormMessage />
                  </FormItem>
                )}
              />
            </FormRow>
            <FormRow>
              <FormField
                control={form.control}
                name={`guardians.${index}.cnic`}
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>CNIC</FormLabel>
                    <FormControl>
                      <Input placeholder="Optional" inputMode="numeric" {...field} />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <FormField
                control={form.control}
                name={`guardians.${index}.occupation`}
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Occupation</FormLabel>
                    <FormControl>
                      <Input placeholder="Optional" {...field} />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
            </FormRow>
            <div className="flex flex-wrap gap-6">
              <FormField
                control={form.control}
                name={`guardians.${index}.isPrimary`}
                render={({ field }) => (
                  <FormItem className="flex flex-row items-center gap-2">
                    <FormControl>
                      <Checkbox
                        checked={field.value}
                        onCheckedChange={(checked) => {
                          if (checked === true) {
                            // Single primary: demote the others in the form.
                            form.getValues("guardians").forEach((_, i) => {
                              form.setValue(`guardians.${i}.isPrimary`, i === index);
                            });
                          } else {
                            field.onChange(false);
                          }
                        }}
                      />
                    </FormControl>
                    <FormLabel className="font-normal">Primary contact</FormLabel>
                  </FormItem>
                )}
              />
              <FormField
                control={form.control}
                name={`guardians.${index}.isEmergencyContact`}
                render={({ field }) => (
                  <FormItem className="flex flex-row items-center gap-2">
                    <FormControl>
                      <Checkbox
                        checked={field.value}
                        onCheckedChange={(checked) => field.onChange(checked === true)}
                      />
                    </FormControl>
                    <FormLabel className="font-normal">Emergency contact</FormLabel>
                  </FormItem>
                )}
              />
            </div>

            <Separator />
            <GuardianPhones form={form} guardianIndex={index} />
          </CardContent>
        </Card>
      ))}

      <Button
        type="button"
        variant="outline"
        onClick={() =>
          guardians.append({
            fullName: "",
            relationship: "mother",
            cnic: "",
            occupation: "",
            isPrimary: false,
            isEmergencyContact: false,
            phones: [],
          })
        }
      >
        <PlusIcon />
        Add guardian
      </Button>
    </FormSection>
  );
}

function GuardianPhones({
  form,
  guardianIndex,
}: {
  form: UseFormReturn<AdmissionFormValues>;
  guardianIndex: number;
}) {
  const phones = useFieldArray({
    control: form.control,
    name: `guardians.${guardianIndex}.phones`,
  });

  return (
    <div className="flex flex-col gap-3">
      <span className="text-sm font-medium">Phone numbers</span>
      {phones.fields.map((phoneField, index) => (
        <div key={phoneField.id} className="flex flex-wrap items-end gap-2">
          <FormField
            control={form.control}
            name={`guardians.${guardianIndex}.phones.${index}.phone`}
            render={({ field }) => (
              <FormItem className="min-w-44 flex-1">
                <FormLabel className="sr-only">Phone</FormLabel>
                <FormControl>
                  <PhoneInput value={field.value} onValueChange={field.onChange} />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
          <FormField
            control={form.control}
            name={`guardians.${guardianIndex}.phones.${index}.label`}
            render={({ field }) => (
              <FormItem className="w-28">
                <FormLabel className="sr-only">Label</FormLabel>
                <FormControl>
                  <Input placeholder="Label" {...field} />
                </FormControl>
              </FormItem>
            )}
          />
          <FormField
            control={form.control}
            name={`guardians.${guardianIndex}.phones.${index}.smsEnabled`}
            render={({ field }) => (
              <FormItem className="flex flex-row items-center gap-2 pb-2">
                <FormControl>
                  <Checkbox
                    checked={field.value}
                    onCheckedChange={(checked) => field.onChange(checked === true)}
                  />
                </FormControl>
                <FormLabel className="font-normal">SMS</FormLabel>
              </FormItem>
            )}
          />
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="Remove phone"
            onClick={() => phones.remove(index)}
          >
            <Trash2Icon />
          </Button>
        </div>
      ))}
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="self-start"
        onClick={() =>
          phones.append({ phone: "", label: "", isPrimary: false, smsEnabled: true })
        }
      >
        <PlusIcon />
        Add phone
      </Button>
    </div>
  );
}

/* -------------------------------------------------------------------------- *
 * Step 3 — Enrollment (capacity meter + subject picks)
 * -------------------------------------------------------------------------- */

function EnrollmentStep({ form }: { form: UseFormReturn<AdmissionFormValues> }) {
  const db = useOfflineDb();
  const batches = useBatches(db);
  const classes = useClasses(db);
  const sections = useSections(db);
  const subjects = useSubjects(db);

  // useWatch, NOT form.watch — see StudentStep. With form.watch the Section
  // picker stayed disabled after choosing a Class (React Compiler memoizes
  // this child; only the wizard root re-renders from form.watch).
  const classId = useWatch({ control: form.control, name: "enrollment.classId" });
  const sectionId = useWatch({ control: form.control, name: "enrollment.sectionId" });
  const batchId = useWatch({ control: form.control, name: "enrollment.batchId" });

  const occupancy = useSectionOccupancy({
    ...(classId === "" ? {} : { classId }),
    ...(sectionId === "" ? {} : { sectionId }),
    ...(batchId === "" ? {} : { batchId }),
  });
  const capacity = sections?.find((s) => s.id === sectionId)?.capacity;
  const full =
    occupancy !== undefined && capacity !== undefined && occupancy >= capacity;

  return (
    <FormSection
      title="Enrollment"
      description="Pick the batch, class and section, then the subjects."
    >
      <FormRow>
        <FormField
          control={form.control}
          name="enrollment.batchId"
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
          name="enrollment.classId"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Class</FormLabel>
              <FormControl>
                <ComboBox
                  options={(classes ?? []).map((c) => ({ value: c.id, label: c.name }))}
                  value={field.value}
                  onValueChange={(value) => {
                    field.onChange(value ?? "");
                    form.setValue("enrollment.sectionId", "");
                  }}
                  placeholder="Pick a class"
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
          name="enrollment.sectionId"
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
                <p
                  className={
                    full ? "text-xs text-destructive" : "text-xs text-muted-foreground"
                  }
                >
                  {occupancy ?? 0}/{capacity} seats taken
                  {full ? " — the sync will reject if it is still full" : ""}
                </p>
              ) : null}
              <FormMessage />
            </FormItem>
          )}
        />
        <FormField
          control={form.control}
          name="enrollment.enrolledOn"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Enrollment date</FormLabel>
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

      <FormField
        control={form.control}
        name="enrollment.subjectIds"
        render={({ field }) => (
          <FormItem>
            <FormLabel>Subjects</FormLabel>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
              {(subjects ?? []).map((subject) => {
                const checked = field.value.includes(subject.id);
                return (
                  <label
                    key={subject.id}
                    className="flex cursor-pointer items-center gap-2 rounded-md border px-3 py-2 text-sm"
                  >
                    <Checkbox
                      checked={checked}
                      onCheckedChange={(next) =>
                        field.onChange(
                          next === true
                            ? [...field.value, subject.id]
                            : field.value.filter((id) => id !== subject.id),
                        )
                      }
                    />
                    {subject.name}
                  </label>
                );
              })}
            </div>
            <FormMessage />
          </FormItem>
        )}
      />

      <FormField
        control={form.control}
        name="note"
        render={({ field }) => (
          <FormItem>
            <FormLabel>Admission remarks</FormLabel>
            <FormControl>
              <Textarea
                placeholder="Optional — saved as the first staff note."
                rows={2}
                {...field}
              />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />
    </FormSection>
  );
}

/* -------------------------------------------------------------------------- *
 * Step 4 — Review
 * -------------------------------------------------------------------------- */

function ReviewStep({ form }: { form: UseFormReturn<AdmissionFormValues> }) {
  const db = useOfflineDb();
  const values = form.getValues();
  const classes = useClasses(db);
  const sections = useSections(db);
  const batches = useBatches(db);
  const subjects = useSubjects(db);

  const className = classes?.find((c) => c.id === values.enrollment.classId)?.name;
  const sectionName = sections?.find((s) => s.id === values.enrollment.sectionId)?.name;
  const batchName = batches?.find((b) => b.id === values.enrollment.batchId)?.name;
  const subjectNames = (subjects ?? [])
    .filter((s) => values.enrollment.subjectIds.includes(s.id))
    .map((s) => s.name);
  const primaryGuardian = values.guardians.find((g) => g.isPrimary);

  const item = (label: string, value: React.ReactNode) => (
    <div className="flex flex-col gap-0.5">
      <span className="text-xs font-medium text-muted-foreground">{label}</span>
      <span className="text-sm">{value ?? "—"}</span>
    </div>
  );

  return (
    <FormSection
      title="Review & save"
      description="Saving queues ONE admission that applies atomically at sync."
    >
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        {item("Student", values.student.fullName)}
        {item("Father", values.student.fatherName || "—")}
        {item("Gender", values.student.gender)}
        {item("Date of birth", values.student.dateOfBirth || "—")}
        {item(
          "B-Form / CNIC",
          values.student.bFormCnic === ""
            ? "—"
            : `•••••••••${values.student.bFormCnic.replace(/\D/g, "").slice(-4)}`,
        )}
        {item("Admission date", values.student.admissionDate)}
        {item(
          "Enrollment",
          [className, sectionName, batchName].filter(Boolean).join(" – ") || "—",
        )}
        {item("Subjects", subjectNames.length > 0 ? subjectNames.join(", ") : "—")}
        {item(
          "Primary guardian",
          primaryGuardian === undefined
            ? "—"
            : `${primaryGuardian.fullName} (${RELATIONSHIP_LABELS[primaryGuardian.relationship]})`,
        )}
        {item(
          "Phones",
          values.guardians.flatMap((g) => g.phones).length > 0
            ? values.guardians
                .flatMap((g) => g.phones)
                .map((p) => p.phone)
                .join(", ")
            : "—",
        )}
      </div>
    </FormSection>
  );
}
