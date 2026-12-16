"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { PlusIcon, Trash2Icon } from "lucide-react";
import * as React from "react";
import { useFieldArray, useForm } from "react-hook-form";
import { toast } from "sonner";

import {
  DatePicker,
  FormRow,
  FormSection,
  FormSheet,
  MoneyInput,
  PhoneInput,
} from "@/components/forms";
import { Button } from "@/components/ui/button";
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
import { useSyncContext } from "@/offline/use-sync";

import { createTeacherAction } from "../actions";
import {
  createTeacherSchema,
  GENDER_LABEL,
  GENDERS,
  type CreateTeacherInput,
} from "../schemas";

/**
 * Onboarding sheet (07 §4.2 onboard step 1 — ONLINE-ONLY per 03 §10.2:
 * `createTeacher` allocates the official employee number, so there is no
 * offline path and no provisional number). Profile + salary terms +
 * qualification quick-add in one submit.
 */
export function NewTeacherSheet({
  open,
  onOpenChange,
  online,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  online: boolean;
}) {
  const sync = useSyncContext();

  const form = useForm<CreateTeacherInput>({
    resolver: zodResolver(createTeacherSchema),
    defaultValues: {
      fullName: "",
      gender: "male",
      joiningDate: todayInZone("Asia/Karachi"),
      phone: "",
      address: "",
      experienceYears: "",
      cnic: "",
      monthlySalaryPaisa: "",
      qualifications: [],
    },
  });
  const qualifications = useFieldArray({
    control: form.control,
    name: "qualifications",
  });

  return (
    <FormSheet
      open={open}
      onOpenChange={onOpenChange}
      title="New teacher"
      description="Creates the profile and allocates an employee number."
      form={form}
      submitLabel={online ? "Add teacher" : "Requires connection"}
      onSubmit={async (values) => {
        const result = await createTeacherAction(values);
        if (result.ok) {
          toast.success(`Teacher added — ${result.data.employeeNo}`, {
            description: "The profile will appear in the list in a moment.",
          });
          // Pull the canonical rows into the offline mirror right away.
          void sync?.client.syncNow();
        }
        return result;
      }}
    >
      <FormSection title="Profile">
        <FormField
          control={form.control}
          name="fullName"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Full name</FormLabel>
              <FormControl>
                <Input placeholder="e.g. Khalid Mehmood" {...field} />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        <FormRow>
          <FormField
            control={form.control}
            name="gender"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Gender</FormLabel>
                <Select value={field.value} onValueChange={field.onChange}>
                  <FormControl>
                    <SelectTrigger className="w-full">
                      <SelectValue placeholder="Select" />
                    </SelectTrigger>
                  </FormControl>
                  <SelectContent>
                    {GENDERS.map((gender) => (
                      <SelectItem key={gender} value={gender}>
                        {GENDER_LABEL[gender]}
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
            name="joiningDate"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Joining date</FormLabel>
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
        </FormRow>
        <FormRow>
          <FormField
            control={form.control}
            name="phone"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Phone</FormLabel>
                <FormControl>
                  <PhoneInput value={field.value} onValueChange={field.onChange} />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
          <FormField
            control={form.control}
            name="cnic"
            render={({ field }) => (
              <FormItem>
                <FormLabel>CNIC</FormLabel>
                <FormControl>
                  <Input placeholder="#####-#######-#" inputMode="numeric" {...field} />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
        </FormRow>
        <FormRow>
          <FormField
            control={form.control}
            name="experienceYears"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Experience (years)</FormLabel>
                <FormControl>
                  <Input inputMode="numeric" placeholder="e.g. 5" {...field} />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
          <FormField
            control={form.control}
            name="monthlySalaryPaisa"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Monthly salary</FormLabel>
                <FormControl>
                  <MoneyInput value={field.value} onValueChange={field.onChange} />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
        </FormRow>
        <FormField
          control={form.control}
          name="address"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Address</FormLabel>
              <FormControl>
                <Textarea rows={2} {...field} />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
      </FormSection>

      <FormSection
        title="Qualifications"
        description="Optional — you can also add them later from the profile."
      >
        {qualifications.fields.map((row, index) => (
          <div key={row.id} className="flex flex-col gap-2 rounded-md border p-3">
            <div className="flex items-start gap-2">
              <FormField
                control={form.control}
                name={`qualifications.${index}.degree`}
                render={({ field }) => (
                  <FormItem className="flex-1">
                    <FormLabel>Degree</FormLabel>
                    <FormControl>
                      <Input placeholder="e.g. MSc Mathematics" {...field} />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="mt-6"
                aria-label="Remove qualification"
                onClick={() => qualifications.remove(index)}
              >
                <Trash2Icon />
              </Button>
            </div>
            <FormRow>
              <FormField
                control={form.control}
                name={`qualifications.${index}.institution`}
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Institution</FormLabel>
                    <FormControl>
                      <Input {...field} />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <FormField
                control={form.control}
                name={`qualifications.${index}.yearCompleted`}
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Year</FormLabel>
                    <FormControl>
                      <Input inputMode="numeric" placeholder="e.g. 2019" {...field} />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
            </FormRow>
          </div>
        ))}
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="self-start"
          onClick={() =>
            qualifications.append({
              degree: "",
              institution: "",
              yearCompleted: "",
              grade: "",
            })
          }
        >
          <PlusIcon /> Add qualification
        </Button>
      </FormSection>

      {!online ? (
        <p className="text-sm text-muted-foreground">
          Adding a teacher needs a connection — the employee number is issued
          by the server. Reconnect and try again.
        </p>
      ) : null}
    </FormSheet>
  );
}
