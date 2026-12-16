"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { PhoneIcon, PlusIcon, StarIcon, UserRoundIcon } from "lucide-react";
import * as React from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";

import { RecordSyncChip } from "@/components/data-table";
import { FormDialog, FormRow, PhoneInput } from "@/components/forms";
import { EmptyState } from "@/components/states/empty-state";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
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
import { AppError } from "@/lib/errors";
import { newId } from "@/lib/ids";
import type { OfflineDb } from "@/offline/db";
import {
  setPrimaryGuardianAction,
  setPrimaryPhoneAction,
} from "@/features/students/actions";
import {
  enqueueStudentsMasterCreate,
  enqueueStudentsMasterUpdate,
} from "@/features/students/mutations.offline";
import {
  GUARDIAN_RELATIONSHIPS,
  guardianEditFormSchema,
  normalizeCnicInput,
  phoneOwnerFormSchema,
  type GuardianEditFormValues,
  type PhoneOwnerFormValues,
} from "@/features/students/schemas";
import type { GuardianRow, StudentPhoneRow } from "@/features/students/types";
import type { StudentPiiView } from "@/features/students/hooks";

/**
 * Guardians tab (07 §3.2): list + add/edit via offline `master.*` mutations.
 * Switching the primary contact is an online action (atomic demote+promote
 * against the partial unique). Phone numbers render last-4 only; the full
 * number appears when the profile-level Reveal has run.
 */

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

interface GuardianDialogState {
  open: boolean;
  editing?: GuardianRow;
}

interface PhoneDialogState {
  open: boolean;
  guardianId?: string | null;
  editing?: StudentPhoneRow;
}

export function GuardiansTab({
  db,
  studentId,
  guardians,
  phones,
  canEdit,
  online,
  revealed,
}: {
  db: OfflineDb;
  studentId: string;
  guardians: GuardianRow[];
  phones: StudentPhoneRow[];
  canEdit: boolean;
  online: boolean;
  revealed: StudentPiiView | null;
}) {
  const [guardianDialog, setGuardianDialog] = React.useState<GuardianDialogState>({
    open: false,
  });
  const [phoneDialog, setPhoneDialog] = React.useState<PhoneDialogState>({
    open: false,
  });

  const phoneDisplay = (phone: StudentPhoneRow): string => {
    const full = revealed?.phones.find((p) => p.id === phone.id)?.phone;
    return full ?? `••••••${phone.phone_last4}`;
  };

  const makePrimaryGuardian = async (guardian: GuardianRow): Promise<void> => {
    const result = await setPrimaryGuardianAction({
      studentId,
      guardianId: guardian.id,
    });
    if (result.ok) toast.success(`${guardian.full_name} is now the primary contact`);
    else toast.error(result.error.error.message, { description: result.error.error.code });
  };

  const makePrimaryPhone = async (phone: StudentPhoneRow): Promise<void> => {
    const result = await setPrimaryPhoneAction({ studentId, phoneId: phone.id });
    if (result.ok) toast.success("Primary phone updated");
    else toast.error(result.error.error.message, { description: result.error.error.code });
  };

  return (
    <div className="flex flex-col gap-4">
      {guardians.length === 0 ? (
        <EmptyState
          icon={UserRoundIcon}
          title="No guardians"
          description="Add the first guardian and their phone numbers."
          action={
            canEdit ? (
              <Button onClick={() => setGuardianDialog({ open: true })}>
                <PlusIcon />
                Add guardian
              </Button>
            ) : undefined
          }
        />
      ) : (
        <>
          <div className="flex justify-end gap-2">
            {canEdit ? (
              <>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setPhoneDialog({ open: true, guardianId: null })}
                >
                  <PhoneIcon />
                  Add phone
                </Button>
                <Button size="sm" onClick={() => setGuardianDialog({ open: true })}>
                  <PlusIcon />
                  Add guardian
                </Button>
              </>
            ) : null}
          </div>
          <div className="grid gap-4 lg:grid-cols-2">
            {guardians.map((guardian) => {
              const guardianPhones = phones.filter(
                (phone) => phone.guardian_id === guardian.id,
              );
              return (
                <Card key={guardian.id}>
                  <CardHeader className="flex flex-row items-start justify-between gap-2">
                    <div>
                      <CardTitle className="flex items-center gap-2 text-base">
                        {guardian.full_name}
                        {guardian.is_primary ? <Badge>Primary</Badge> : null}
                        {guardian.is_emergency_contact ? (
                          <Badge variant="secondary">Emergency</Badge>
                        ) : null}
                        <RecordSyncChip entityId={guardian.id} row={guardian} />
                      </CardTitle>
                      <p className="text-sm text-muted-foreground">
                        {RELATIONSHIP_LABELS[guardian.relationship] ??
                          guardian.relationship}
                        {guardian.occupation !== null
                          ? ` · ${guardian.occupation}`
                          : ""}
                      </p>
                    </div>
                    {canEdit ? (
                      <div className="flex gap-1">
                        {!guardian.is_primary ? (
                          <Button
                            variant="ghost"
                            size="sm"
                            disabled={!online}
                            title={online ? "Make primary" : "Requires connection"}
                            onClick={() => void makePrimaryGuardian(guardian)}
                          >
                            <StarIcon />
                          </Button>
                        ) : null}
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={guardian.version === undefined}
                          onClick={() =>
                            setGuardianDialog({ open: true, editing: guardian })
                          }
                        >
                          Edit
                        </Button>
                      </div>
                    ) : null}
                  </CardHeader>
                  <CardContent className="flex flex-col gap-2">
                    {guardianPhones.length === 0 ? (
                      <p className="text-sm text-muted-foreground">No phone numbers</p>
                    ) : (
                      guardianPhones.map((phone) => (
                        <div
                          key={phone.id}
                          className="flex items-center justify-between gap-2 text-sm"
                        >
                          <span className="flex items-center gap-2">
                            <PhoneIcon className="size-3.5 text-muted-foreground" />
                            <span className="font-mono">{phoneDisplay(phone)}</span>
                            {phone.label !== null ? (
                              <span className="text-muted-foreground">
                                {phone.label}
                              </span>
                            ) : null}
                            {phone.is_primary ? (
                              <Badge variant="secondary">Primary</Badge>
                            ) : null}
                            {!phone.sms_enabled ? (
                              <Badge variant="outline">No SMS</Badge>
                            ) : null}
                            <RecordSyncChip entityId={phone.id} row={phone} />
                          </span>
                          {canEdit ? (
                            <span className="flex gap-1">
                              {!phone.is_primary ? (
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  disabled={!online}
                                  title={
                                    online ? "Make primary" : "Requires connection"
                                  }
                                  onClick={() => void makePrimaryPhone(phone)}
                                >
                                  <StarIcon />
                                </Button>
                              ) : null}
                              <Button
                                variant="ghost"
                                size="sm"
                                disabled={phone.version === undefined}
                                onClick={() =>
                                  setPhoneDialog({
                                    open: true,
                                    guardianId: phone.guardian_id,
                                    editing: phone,
                                  })
                                }
                              >
                                Edit
                              </Button>
                            </span>
                          ) : null}
                        </div>
                      ))
                    )}
                  </CardContent>
                </Card>
              );
            })}
          </div>
        </>
      )}

      <GuardianFormDialog
        db={db}
        studentId={studentId}
        state={guardianDialog}
        onOpenChange={(open) =>
          setGuardianDialog((s) => ({ ...s, open, ...(open ? {} : { editing: undefined }) }))
        }
      />
      <PhoneFormDialog
        db={db}
        studentId={studentId}
        guardians={guardians}
        state={phoneDialog}
        onOpenChange={(open) =>
          setPhoneDialog((s) => ({ ...s, open, ...(open ? {} : { editing: undefined }) }))
        }
      />
    </div>
  );
}

/* -------------------------------------------------------------------------- *
 * Guardian create/edit (offline master.*)
 * -------------------------------------------------------------------------- */

function GuardianFormDialog({
  db,
  studentId,
  state,
  onOpenChange,
}: {
  db: OfflineDb;
  studentId: string;
  state: GuardianDialogState;
  onOpenChange: (open: boolean) => void;
}) {
  const editing = state.editing;
  const form = useForm<GuardianEditFormValues>({
    resolver: zodResolver(guardianEditFormSchema),
    defaultValues: emptyGuardian(),
  });

  React.useEffect(() => {
    if (state.open) {
      form.reset(
        editing === undefined
          ? emptyGuardian()
          : {
              fullName: editing.full_name,
              relationship:
                (editing.relationship as GuardianEditFormValues["relationship"]) ??
                "other",
              cnic: "",
              occupation: editing.occupation ?? "",
              isEmergencyContact: editing.is_emergency_contact,
            },
      );
    }
  }, [state.open, editing, form]);

  return (
    <FormDialog<GuardianEditFormValues, void>
      open={state.open}
      onOpenChange={onOpenChange}
      title={editing === undefined ? "Add guardian" : `Edit ${editing.full_name}`}
      description="Works offline — saved on this device and synced automatically."
      form={form}
      submitLabel={editing === undefined ? "Add guardian" : "Save"}
      onSubmit={async (values) => {
        const cnic = normalizeCnicInput(values.cnic);
        if (editing === undefined) {
          await enqueueStudentsMasterCreate(db, {
            table: "guardians",
            id: newId(),
            data: {
              student_id: studentId,
              full_name: values.fullName.trim(),
              relationship: values.relationship,
              ...(cnic === undefined ? {} : { cnic }),
              ...(values.occupation.trim() === ""
                ? {}
                : { occupation: values.occupation.trim() }),
              is_emergency_contact: values.isEmergencyContact,
            },
          });
          return;
        }
        if (editing.version === undefined) {
          throw new AppError(
            "SYNC_NO_OFFLINE_SESSION",
            "This guardian is still syncing — try again in a moment.",
            409,
          );
        }
        const changedFields: Record<string, unknown> = {};
        if (values.fullName.trim() !== editing.full_name) {
          changedFields["full_name"] = values.fullName.trim();
        }
        if (values.relationship !== editing.relationship) {
          changedFields["relationship"] = values.relationship;
        }
        if (cnic !== undefined) changedFields["cnic"] = cnic;
        const occupation = values.occupation.trim();
        if (occupation !== "" && occupation !== (editing.occupation ?? "")) {
          changedFields["occupation"] = occupation;
        }
        if (values.isEmergencyContact !== editing.is_emergency_contact) {
          changedFields["is_emergency_contact"] = values.isEmergencyContact;
        }
        if (Object.keys(changedFields).length === 0) return;
        await enqueueStudentsMasterUpdate(db, {
          table: "guardians",
          id: editing.id,
          baseVersion: editing.version,
          changedFields,
        });
      }}
      onSuccess={() =>
        toast.success(editing === undefined ? "Guardian added" : "Guardian updated", {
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
          name="relationship"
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
          name="cnic"
          render={({ field }) => (
            <FormItem>
              <FormLabel>CNIC</FormLabel>
              <FormControl>
                <Input
                  placeholder={
                    state.editing === undefined ? "Optional" : "Enter to replace"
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
          name="occupation"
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
      <FormField
        control={form.control}
        name="isEmergencyContact"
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
    </FormDialog>
  );
}

function emptyGuardian(): GuardianEditFormValues {
  return {
    fullName: "",
    relationship: "father",
    cnic: "",
    occupation: "",
    isEmergencyContact: false,
  };
}

/* -------------------------------------------------------------------------- *
 * Phone create/edit (offline master.*)
 * -------------------------------------------------------------------------- */

function PhoneFormDialog({
  db,
  studentId,
  guardians,
  state,
  onOpenChange,
}: {
  db: OfflineDb;
  studentId: string;
  guardians: GuardianRow[];
  state: PhoneDialogState;
  onOpenChange: (open: boolean) => void;
}) {
  const editing = state.editing;
  const form = useForm<PhoneOwnerFormValues>({
    resolver: zodResolver(phoneOwnerFormSchema),
    defaultValues: { phone: "", label: "", smsEnabled: true, guardianId: "" },
  });

  React.useEffect(() => {
    if (state.open) {
      form.reset(
        editing === undefined
          ? {
              phone: "",
              label: "",
              smsEnabled: true,
              guardianId: state.guardianId ?? "",
            }
          : {
              phone: "",
              label: editing.label ?? "",
              smsEnabled: editing.sms_enabled,
              guardianId: editing.guardian_id ?? "",
            },
      );
    }
  }, [state.open, state.guardianId, editing, form]);

  return (
    <FormDialog<PhoneOwnerFormValues, void>
      open={state.open}
      onOpenChange={onOpenChange}
      title={editing === undefined ? "Add phone" : "Edit phone"}
      description={
        editing === undefined
          ? "Works offline. The first number becomes the SMS contact."
          : `Ends with ${editing.phone_last4}. Enter a number to replace it.`
      }
      form={form}
      submitLabel={editing === undefined ? "Add phone" : "Save"}
      onSubmit={async (values) => {
        if (editing === undefined) {
          if (values.phone === "") {
            throw new AppError("VAL_INVALID_INPUT", "Enter the phone number.", 400);
          }
          await enqueueStudentsMasterCreate(db, {
            table: "student_phones",
            id: newId(),
            data: {
              student_id: studentId,
              ...(values.guardianId === "" ? {} : { guardian_id: values.guardianId }),
              phone_e164: values.phone,
              ...(values.label.trim() === "" ? {} : { label: values.label.trim() }),
              sms_enabled: values.smsEnabled,
            },
          });
          return;
        }
        if (editing.version === undefined) {
          throw new AppError(
            "SYNC_NO_OFFLINE_SESSION",
            "This phone is still syncing — try again in a moment.",
            409,
          );
        }
        const changedFields: Record<string, unknown> = {};
        if (values.phone !== "") changedFields["phone_e164"] = values.phone;
        const label = values.label.trim();
        if (label !== "" && label !== (editing.label ?? "")) {
          changedFields["label"] = label;
        }
        if (values.smsEnabled !== editing.sms_enabled) {
          changedFields["sms_enabled"] = values.smsEnabled;
        }
        if (Object.keys(changedFields).length === 0) return;
        await enqueueStudentsMasterUpdate(db, {
          table: "student_phones",
          id: editing.id,
          baseVersion: editing.version,
          changedFields,
        });
      }}
      onSuccess={() =>
        toast.success(editing === undefined ? "Phone added" : "Phone updated", {
          description: "Saved on this device — syncs automatically.",
        })
      }
    >
      <FormField
        control={form.control}
        name="phone"
        render={({ field }) => (
          <FormItem>
            <FormLabel>Phone number</FormLabel>
            <FormControl>
              <PhoneInput value={field.value} onValueChange={field.onChange} />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />
      <FormRow>
        <FormField
          control={form.control}
          name="guardianId"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Belongs to</FormLabel>
              <Select value={field.value} onValueChange={field.onChange}>
                <FormControl>
                  <SelectTrigger className="w-full">
                    <SelectValue placeholder="Student / household" />
                  </SelectTrigger>
                </FormControl>
                <SelectContent>
                  {guardians.map((guardian) => (
                    <SelectItem key={guardian.id} value={guardian.id}>
                      {guardian.full_name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </FormItem>
          )}
        />
        <FormField
          control={form.control}
          name="label"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Label</FormLabel>
              <FormControl>
                <Input placeholder="e.g. Home (optional)" {...field} />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
      </FormRow>
      <FormField
        control={form.control}
        name="smsEnabled"
        render={({ field }) => (
          <FormItem className="flex flex-row items-center gap-2">
            <FormControl>
              <Checkbox
                checked={field.value}
                onCheckedChange={(checked) => field.onChange(checked === true)}
              />
            </FormControl>
            <FormLabel className="font-normal">Receives SMS</FormLabel>
          </FormItem>
        )}
      />
    </FormDialog>
  );
}
