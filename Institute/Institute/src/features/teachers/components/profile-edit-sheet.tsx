"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { useForm } from "react-hook-form";
import { toast } from "sonner";

import {
  DatePicker,
  FormRow,
  FormSection,
  FormSheet,
  PhoneInput,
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
import type { OfflineDb } from "@/offline/db";

import { enqueueTeacherProfileUpdate } from "../mutations.offline";
import {
  e164ToLocalPhone,
  GENDER_LABEL,
  GENDERS,
  teacherProfileSchema,
  type TeacherProfileInput,
} from "../schemas";
import { CNIC_MASK, type TeacherRow } from "../types";

/**
 * Offline-capable profile edit (07 §4.5: field edits via `master.update`,
 * field-level LWW; salary and employment status are deliberately not here —
 * they are online Server Actions). Only DIRTY fields are enqueued, so
 * concurrent edits to different fields merge instead of fighting.
 */
export function ProfileEditSheet({
  open,
  onOpenChange,
  db,
  teacher,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  db: OfflineDb;
  teacher: TeacherRow;
}) {
  const form = useForm<TeacherProfileInput>({
    resolver: zodResolver(teacherProfileSchema),
    values: {
      fullName: teacher.full_name,
      gender: teacher.gender,
      joiningDate: teacher.joining_date,
      phone: e164ToLocalPhone(teacher.phone_e164),
      address: teacher.address ?? "",
      experienceYears:
        teacher.experience_years == null ? "" : String(teacher.experience_years),
      // Write-only: the stored CNIC is encrypted at rest and renders masked;
      // typing a value here REPLACES it (04 §6.7 display rule).
      cnic: "",
    },
  });

  return (
    <FormSheet
      open={open}
      onOpenChange={onOpenChange}
      title="Edit profile"
      description="Changes save on this device and sync automatically."
      form={form}
      submitLabel="Save changes"
      onSubmit={async (values) => {
        const dirty = form.formState.dirtyFields;
        const changes: Partial<TeacherProfileInput> = {
          ...(dirty.fullName ? { fullName: values.fullName } : {}),
          ...(dirty.gender ? { gender: values.gender } : {}),
          ...(dirty.joiningDate ? { joiningDate: values.joiningDate } : {}),
          ...(dirty.phone ? { phone: values.phone } : {}),
          ...(dirty.address ? { address: values.address } : {}),
          ...(dirty.experienceYears
            ? { experienceYears: values.experienceYears }
            : {}),
          ...(dirty.cnic && values.cnic !== "" ? { cnic: values.cnic } : {}),
        };
        if (Object.keys(changes).length === 0) return;
        await enqueueTeacherProfileUpdate(db, {
          teacherId: teacher.id,
          baseVersion: teacher.version,
          changes,
        });
        toast.success("Saved on this device — will sync");
      }}
    >
      <FormSection>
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
            name="experienceYears"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Experience (years)</FormLabel>
                <FormControl>
                  <Input inputMode="numeric" {...field} />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
        </FormRow>
        <FormField
          control={form.control}
          name="cnic"
          render={({ field }) => (
            <FormItem>
              <FormLabel>CNIC</FormLabel>
              <FormControl>
                <Input
                  placeholder={
                    teacher.cnic_enc == null
                      ? "#####-#######-#"
                      : `${CNIC_MASK} — type to replace`
                  }
                  inputMode="numeric"
                  {...field}
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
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
    </FormSheet>
  );
}
