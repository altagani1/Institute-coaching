"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import * as React from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";

import { DatePicker, FormRow, FormSheet } from "@/components/forms";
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
import { AppError } from "@/lib/errors";
import type { OfflineDb } from "@/offline/db";
import { enqueueStudentsMasterUpdate } from "@/features/students/mutations.offline";
import {
  GENDERS,
  normalizeCnicInput,
  studentProfileFormSchema,
  type StudentProfileFormValues,
} from "@/features/students/schemas";
import type { StudentRow } from "@/features/students/types";

/**
 * Profile edit — an OFFLINE-capable `master.update` on `students` (03 §10.2):
 * only the fields the user actually changed travel (field-level LWW merges
 * disjoint edits from two devices). Entering a CNIC sends plaintext over TLS
 * only; the server stores ciphertext + blind index and the mirror never
 * holds the raw value.
 */
export function ProfileEditSheet({
  db,
  open,
  onOpenChange,
  student,
}: {
  db: OfflineDb;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  student: StudentRow;
}) {
  const form = useForm<StudentProfileFormValues>({
    resolver: zodResolver(studentProfileFormSchema),
    defaultValues: toFormValues(student),
  });

  React.useEffect(() => {
    if (open) form.reset(toFormValues(student));
  }, [open, student, form]);

  return (
    <FormSheet<StudentProfileFormValues, void>
      open={open}
      onOpenChange={onOpenChange}
      title={`Edit ${student.full_name}`}
      description="Only changed fields are saved. Works offline."
      form={form}
      onSubmit={async (values) => {
        if (student.version === undefined) {
          throw new AppError(
            "SYNC_NO_OFFLINE_SESSION",
            "This record is still syncing — try again in a moment.",
            409,
          );
        }
        const changedFields = diffChangedFields(student, values);
        if (Object.keys(changedFields).length === 0) return;
        await enqueueStudentsMasterUpdate(db, {
          table: "students",
          id: student.id,
          baseVersion: student.version,
          changedFields,
        });
      }}
      onSuccess={() =>
        toast.success("Profile updated", {
          description: "Saved on this device — syncs automatically.",
        })
      }
    >
      <FormRow>
        <FormField
          control={form.control}
          name="fullName"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Full name</FormLabel>
              <FormControl>
                <Input {...field} />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        <FormField
          control={form.control}
          name="fatherName"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Father&apos;s name</FormLabel>
              <FormControl>
                <Input {...field} />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
      </FormRow>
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
          name="dateOfBirth"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Date of birth</FormLabel>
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
        name="bFormCnic"
        render={({ field }) => (
          <FormItem>
            <FormLabel>B-Form / CNIC</FormLabel>
            <FormControl>
              <Input
                placeholder={
                  student.b_form_enc == null
                    ? "35202-1234567-1"
                    : "On file — enter to replace"
                }
                inputMode="numeric"
                {...field}
              />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />
      <FormRow>
        <FormField
          control={form.control}
          name="address"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Address</FormLabel>
              <FormControl>
                <Input {...field} />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        <FormField
          control={form.control}
          name="city"
          render={({ field }) => (
            <FormItem>
              <FormLabel>City</FormLabel>
              <FormControl>
                <Input {...field} />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
      </FormRow>
      <FormField
        control={form.control}
        name="emergencyNotes"
        render={({ field }) => (
          <FormItem>
            <FormLabel>Emergency notes</FormLabel>
            <FormControl>
              <Textarea rows={2} {...field} />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />
    </FormSheet>
  );
}

function toFormValues(student: StudentRow): StudentProfileFormValues {
  return {
    fullName: student.full_name,
    fatherName: student.father_name ?? "",
    gender:
      student.gender === "female" || student.gender === "other"
        ? student.gender
        : "male",
    dateOfBirth: student.date_of_birth ?? "",
    bFormCnic: "", // ciphertext at rest — blank means "unchanged"
    address: student.address ?? "",
    city: student.city ?? "",
    emergencyNotes: student.emergency_notes ?? "",
  };
}

/** Only what actually changed enters `changedFields` (field-level LWW). */
function diffChangedFields(
  student: StudentRow,
  values: StudentProfileFormValues,
): Record<string, unknown> {
  const changed: Record<string, unknown> = {};
  const trimmedOrNull = (value: string): string | null =>
    value.trim() === "" ? null : value.trim();

  if (values.fullName.trim() !== student.full_name) {
    changed["full_name"] = values.fullName.trim();
  }
  if (trimmedOrNull(values.fatherName) !== (student.father_name ?? null)) {
    const father = trimmedOrNull(values.fatherName);
    if (father !== null) changed["father_name"] = father;
  }
  if (values.gender !== student.gender) changed["gender"] = values.gender;
  if (values.dateOfBirth !== "" && values.dateOfBirth !== student.date_of_birth) {
    changed["date_of_birth"] = values.dateOfBirth;
  }
  const cnic = normalizeCnicInput(values.bFormCnic);
  if (cnic !== undefined) changed["b_form_cnic"] = cnic;
  if (trimmedOrNull(values.address) !== (student.address ?? null)) {
    const address = trimmedOrNull(values.address);
    if (address !== null) changed["address"] = address;
  }
  if (trimmedOrNull(values.city) !== (student.city ?? null)) {
    const city = trimmedOrNull(values.city);
    if (city !== null) changed["city"] = city;
  }
  if (trimmedOrNull(values.emergencyNotes) !== (student.emergency_notes ?? null)) {
    const notes = trimmedOrNull(values.emergencyNotes);
    if (notes !== null) changed["emergency_notes"] = notes;
  }
  return changed;
}
