"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { PlusIcon, UsersIcon, XIcon } from "lucide-react";
import * as React from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";

import { ComboBox, FormRow } from "@/components/forms";
import { FormSheet } from "@/components/forms/form-sheet";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  RadioGroup,
  RadioGroupItem,
} from "@/components/ui/radio-group";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { countSmsSegments } from "@/lib/sms-segments";

import {
  createAnnouncementAction,
  previewAudienceAction,
  updateAnnouncementDraftAction,
} from "../actions";
import { useAudienceOptions, useTargetLabelLookup } from "../hooks";
import {
  announcementFormSchema,
  targetKey,
  targetLabel,
  type AnnouncementDetailDto,
  type AnnouncementFormValues,
  type AudiencePreviewDto,
  type TargetInput,
} from "../schemas";
import type { OfflineDb } from "@/offline/db";

/**
 * Composer (08 §3.3): title/body with a live SMS segment estimate, the
 * multi-target audience picker (checkbox audiences + cascading class→section
 * and batch combos), the `send_sms` toggle, and draft/publish-now/schedule —
 * approval-gated (ADR-5 A): non-approvers can only save drafts. The
 * recipient-count preview calls `previewAudienceAction`, which runs the SAME
 * resolver the publish fan-out uses (debounced 500 ms).
 */

const EMPTY_VALUES: AnnouncementFormValues = {
  title: "",
  body: "",
  sendSms: false,
  targets: [],
  publishMode: "draft",
  publishAtLocal: "",
  expiresAtLocal: "",
};

function isoToLocalInput(iso: string | null): string {
  if (iso === null) return "";
  const date = new Date(iso);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(
    date.getDate(),
  )}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function detailToValues(detail: AnnouncementDetailDto): AnnouncementFormValues {
  return {
    title: detail.title,
    body: detail.body,
    sendSms: detail.sendSms,
    targets: detail.targets.map((t): TargetInput => {
      switch (t.targetType) {
        case "class":
          return { targetType: "class", classId: t.classId ?? "" };
        case "section":
          return {
            targetType: "section",
            classId: t.classId ?? "",
            sectionId: t.sectionId ?? "",
          };
        case "batch":
          return { targetType: "batch", batchId: t.batchId ?? "" };
        case "teachers":
          return { targetType: "teachers" };
        case "parents":
          return { targetType: "parents" };
        default:
          return { targetType: "all_students" };
      }
    }),
    publishMode: "draft",
    publishAtLocal: "",
    expiresAtLocal: isoToLocalInput(detail.expiresAt),
  };
}

const AUDIENCE_CHECKBOXES = [
  { targetType: "all_students", label: "All students" },
  { targetType: "parents", label: "Parents" },
  { targetType: "teachers", label: "Teachers" },
] as const;

export function ComposeSheet({
  open,
  onOpenChange,
  editing,
  canApprove,
  online,
  db,
  onSaved,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Draft being edited, or `null` for a new announcement. */
  editing: AnnouncementDetailDto | null;
  canApprove: boolean;
  online: boolean;
  db: OfflineDb | null;
  onSaved: () => void;
}) {
  const options = useAudienceOptions(db);
  const lookup = useTargetLabelLookup(db);

  const form = useForm<AnnouncementFormValues>({
    resolver: zodResolver(announcementFormSchema),
    defaultValues: EMPTY_VALUES,
  });

  React.useEffect(() => {
    if (!open) return;
    form.reset(editing === null ? EMPTY_VALUES : detailToValues(editing));
  }, [open, editing, form]);

  const targets = form.watch("targets");
  const sendSms = form.watch("sendSms");
  const publishMode = form.watch("publishMode");
  const title = form.watch("title");
  const body = form.watch("body");

  /* ── Live recipient-count preview (debounced; same resolver as publish) ── */
  const [preview, setPreview] = React.useState<AudiencePreviewDto | null>(null);
  const [previewPending, setPreviewPending] = React.useState(false);
  const targetsKey = targets.map(targetKey).sort().join("|");
  React.useEffect(() => {
    if (!open || !online || targets.length === 0) {
      setPreview(null);
      return;
    }
    setPreviewPending(true);
    const timer = setTimeout(() => {
      void previewAudienceAction({ targets }).then((result) => {
        setPreviewPending(false);
        setPreview(result.ok ? result.data : null);
      });
    }, 500);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- targetsKey is the stable identity of `targets`
  }, [open, online, targetsKey]);

  /* ── Target picking ────────────────────────────────────────────────────── */
  const [pickClass, setPickClass] = React.useState<string | undefined>();
  const [pickSection, setPickSection] = React.useState<string | undefined>();
  const [pickBatch, setPickBatch] = React.useState<string | undefined>();

  const addTarget = (target: TargetInput): void => {
    const existing = form.getValues("targets");
    if (existing.some((t) => targetKey(t) === targetKey(target))) return;
    form.setValue("targets", [...existing, target], {
      shouldValidate: true,
      shouldDirty: true,
    });
  };
  const removeTarget = (key: string): void => {
    form.setValue(
      "targets",
      form.getValues("targets").filter((t) => targetKey(t) !== key),
      { shouldValidate: true, shouldDirty: true },
    );
  };
  const hasTarget = (key: string): boolean =>
    targets.some((t) => targetKey(t) === key);

  const sectionOptions =
    pickClass === undefined
      ? []
      : (options?.sectionsByClass.get(pickClass) ?? []);

  /* ── SMS segment estimate (isomorphic counter — 09 §4.3) ───────────────── */
  const smsPreviewText = `${title}: ${body}`;
  const segments = countSmsSegments(smsPreviewText);

  const smsDisabledOffline = !online;

  return (
    <FormSheet
      open={open}
      onOpenChange={onOpenChange}
      title={editing === null ? "New announcement" : `Edit '${editing.title}'`}
      description={
        editing === null
          ? "Targeted broadcast — in-app for staff, SMS to guardians."
          : "Drafts only — published announcements are immutable records."
      }
      form={form}
      submitLabel={
        editing !== null
          ? "Save draft"
          : publishMode === "now"
            ? "Publish now"
            : publishMode === "schedule"
              ? "Schedule"
              : "Save draft"
      }
      onSubmit={async (values) => {
        if (smsDisabledOffline) {
          toast.error("Announcements are managed online.");
          return undefined;
        }
        const result =
          editing === null
            ? await createAnnouncementAction({
                title: values.title,
                body: values.body,
                sendSms: values.sendSms,
                targets: values.targets,
                mode: values.publishMode,
                ...(values.publishMode === "schedule"
                  ? { publishAt: new Date(values.publishAtLocal).toISOString() }
                  : {}),
                ...(values.expiresAtLocal !== ""
                  ? { expiresAt: new Date(values.expiresAtLocal).toISOString() }
                  : {}),
              })
            : await updateAnnouncementDraftAction({
                announcementId: editing.id,
                title: values.title,
                body: values.body,
                sendSms: values.sendSms,
                targets: values.targets,
                ...(values.expiresAtLocal !== ""
                  ? { expiresAt: new Date(values.expiresAtLocal).toISOString() }
                  : { expiresAt: null }),
              });
        if (result.ok) {
          toast.success(
            editing !== null
              ? "Draft saved."
              : values.publishMode === "now"
                ? "Announcement published — fan-out started."
                : values.publishMode === "schedule"
                  ? "Announcement scheduled."
                  : "Draft saved.",
          );
          onSaved();
        }
        return result;
      }}
    >
      <FormField
        control={form.control}
        name="title"
        render={({ field }) => (
          <FormItem>
            <FormLabel>Title</FormLabel>
            <FormControl>
              <Input placeholder="e.g. Parent–teacher meeting Friday" {...field} />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />
      <FormField
        control={form.control}
        name="body"
        render={({ field }) => (
          <FormItem>
            <FormLabel>Message</FormLabel>
            <FormControl>
              <Textarea rows={5} placeholder="The announcement text…" {...field} />
            </FormControl>
            {sendSms ? (
              <p className="text-xs text-muted-foreground">
                SMS length {smsPreviewText.length} chars ·{" "}
                {segments.segments} segment{segments.segments === 1 ? "" : "s"} (
                {segments.encoding === "ucs2" ? "Urdu/UCS-2" : "GSM-7"}) per
                recipient
              </p>
            ) : null}
            <FormMessage />
          </FormItem>
        )}
      />

      {/* ── Audience ───────────────────────────────────────────────────── */}
      <FormField
        control={form.control}
        name="targets"
        render={() => (
          <FormItem>
            <FormLabel>Audience</FormLabel>
            <div className="flex flex-wrap gap-4">
              {AUDIENCE_CHECKBOXES.map((option) => (
                <label
                  key={option.targetType}
                  className="flex items-center gap-2 text-sm"
                >
                  <Checkbox
                    checked={hasTarget(option.targetType)}
                    onCheckedChange={(checked) => {
                      if (checked === true) {
                        addTarget({ targetType: option.targetType });
                      } else {
                        removeTarget(option.targetType);
                      }
                    }}
                  />
                  {option.label}
                </label>
              ))}
            </div>

            <FormRow>
              <ComboBox
                options={(options?.classes ?? []).map((c) => ({
                  value: c.id,
                  label: c.name,
                }))}
                value={pickClass}
                onValueChange={(value) => {
                  setPickClass(value);
                  setPickSection(undefined);
                }}
                placeholder="Class…"
                clearable
              />
              <ComboBox
                options={sectionOptions.map((s) => ({
                  value: s.id,
                  label: `Sec ${s.name}`,
                }))}
                value={pickSection}
                onValueChange={setPickSection}
                placeholder="Whole class"
                disabled={pickClass === undefined}
                clearable
              />
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={pickClass === undefined}
                onClick={() => {
                  if (pickClass === undefined) return;
                  addTarget(
                    pickSection === undefined
                      ? { targetType: "class", classId: pickClass }
                      : {
                          targetType: "section",
                          classId: pickClass,
                          sectionId: pickSection,
                        },
                  );
                  setPickClass(undefined);
                  setPickSection(undefined);
                }}
              >
                <PlusIcon /> Add
              </Button>
            </FormRow>
            <FormRow>
              <ComboBox
                options={(options?.batches ?? []).map((b) => ({
                  value: b.id,
                  label: b.name,
                }))}
                value={pickBatch}
                onValueChange={setPickBatch}
                placeholder="Batch…"
                clearable
              />
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={pickBatch === undefined}
                onClick={() => {
                  if (pickBatch === undefined) return;
                  addTarget({ targetType: "batch", batchId: pickBatch });
                  setPickBatch(undefined);
                }}
              >
                <PlusIcon /> Add
              </Button>
            </FormRow>

            {targets.length > 0 ? (
              <div className="flex flex-wrap gap-1.5">
                {targets.map((target) => {
                  const key = targetKey(target);
                  return (
                    <Badge key={key} variant="secondary" className="gap-1 pr-1">
                      {lookup === undefined
                        ? key
                        : targetLabel(target, lookup)}
                      <button
                        type="button"
                        aria-label={`Remove ${key}`}
                        className="rounded-sm hover:bg-muted-foreground/20"
                        onClick={() => removeTarget(key)}
                      >
                        <XIcon className="size-3" />
                      </button>
                    </Badge>
                  );
                })}
              </div>
            ) : null}

            {/* Live recipient-count preview (08 §3.1 compose contract). */}
            {targets.length > 0 ? (
              <p
                className="flex items-center gap-1.5 text-xs text-muted-foreground"
                aria-live="polite"
              >
                <UsersIcon className="size-3.5" />
                {!online
                  ? "Recipient preview needs a connection."
                  : previewPending || preview === null
                    ? "Counting recipients…"
                    : `Will reach ${preview.parents} parent${
                        preview.parents === 1 ? "" : "s"
                      } (SMS)${
                        sendSms ? "" : " — SMS off"
                      }, ${preview.teachers} teacher${
                        preview.teachers === 1 ? "" : "s"
                      } (in-app) · ${preview.students} student${
                        preview.students === 1 ? "" : "s"
                      }${
                        preview.sampleStudents.length > 0
                          ? ` · e.g. ${preview.sampleStudents.join(", ")}`
                          : ""
                      }`}
              </p>
            ) : null}
            <FormMessage />
          </FormItem>
        )}
      />

      <FormField
        control={form.control}
        name="sendSms"
        render={({ field }) => (
          <FormItem>
            <div className="flex items-center justify-between rounded-md border p-3">
              <div>
                <FormLabel>Send SMS to guardians</FormLabel>
                <p className="text-xs text-muted-foreground">
                  One SMS per unique guardian phone; counted against the SMS
                  quota.
                </p>
              </div>
              <FormControl>
                <Switch checked={field.value} onCheckedChange={field.onChange} />
              </FormControl>
            </div>
            <FormMessage />
          </FormItem>
        )}
      />

      {/* ── Publish mode (approval-gated; new announcements only) ────────── */}
      {editing === null ? (
        canApprove ? (
          <FormField
            control={form.control}
            name="publishMode"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Publish</FormLabel>
                <FormControl>
                  <RadioGroup
                    value={field.value}
                    onValueChange={field.onChange}
                    className="flex flex-col gap-2"
                  >
                    {(
                      [
                        ["draft", "Save as draft"],
                        ["now", "Publish now"],
                        ["schedule", "Schedule for later"],
                      ] as const
                    ).map(([value, label]) => (
                      <div key={value} className="flex items-center gap-2">
                        <RadioGroupItem value={value} id={`publish-${value}`} />
                        <Label htmlFor={`publish-${value}`} className="text-sm">
                          {label}
                        </Label>
                      </div>
                    ))}
                  </RadioGroup>
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
        ) : (
          <p className="text-xs text-muted-foreground">
            Saved as a draft — an admin approves and publishes it (ADR-5).
          </p>
        )
      ) : null}
      {editing === null && publishMode === "schedule" ? (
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
      ) : null}
      <FormField
        control={form.control}
        name="expiresAtLocal"
        render={({ field }) => (
          <FormItem>
            <FormLabel>Expires at (optional)</FormLabel>
            <FormControl>
              <Input type="datetime-local" {...field} />
            </FormControl>
            <p className="text-xs text-muted-foreground">
              Hidden from readers after this time; the publisher job flips it
              to expired.
            </p>
            <FormMessage />
          </FormItem>
        )}
      />
    </FormSheet>
  );
}
