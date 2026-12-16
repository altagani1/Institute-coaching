"use client";

import { EyeIcon, PencilIcon, Trash2Icon } from "lucide-react";
import { useRouter } from "next/navigation";
import * as React from "react";
import { toast } from "sonner";

import { useConfirm } from "@/components/confirm";
import { RecordSyncChip } from "@/components/data-table";
import { DetailShell, InfoGrid, StatusBadge } from "@/components/detail-page";
import { EmptyState } from "@/components/states/empty-state";
import { PageSkeleton } from "@/components/states/page-skeleton";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { formatCivil, isValidCivilDate } from "@/lib/dates";
import { useSyncStatus } from "@/offline/use-sync";
import { useOfflineDb } from "@/features/students/structure-hooks";
import { deleteStudentAction } from "@/features/students/actions";
import {
  fetchStudentPii,
  useCan,
  useStudentBundle,
  type StudentPiiView,
} from "@/features/students/hooks";

import { DocumentsTab } from "./documents-tab";
import { EnrollmentTab } from "./enrollment-tab";
import { GuardiansTab } from "./guardians-tab";
import { NotesTab } from "./notes-tab";
import { ProfileEditSheet } from "./profile-edit-sheet";

/**
 * /students/[studentId] — the profile page island (07 §3.2): DetailShell
 * tabs over the Dexie mirror. Overview/Guardians/Enrollment work offline;
 * Notes/Documents are online tabs (category O). CNIC and phone numbers are
 * masked by default; “Reveal” is permission-gated, online-only and audited
 * server-side.
 */

const STATUS_LABEL: Record<string, string> = {
  active: "Active",
  inactive: "Inactive",
  alumni: "Alumni",
};

function civilOrRaw(value: string | null): string {
  if (value === null) return "—";
  return isValidCivilDate(value) ? formatCivil(value, "medium") : value;
}

export function StudentProfile({
  studentId,
  attendanceTab,
  feesTab,
  resultsTab,
}: {
  studentId: string;
  /**
   * Attendance statement island, injected from the app layer (page) —
   * features may not import other features (ADR-1), so the routing shell
   * composes `<StudentAttendanceStatement />` into this tab slot.
   */
  attendanceTab?: React.ReactNode;
  /** Fees ledger island — same app-layer composition seam. */
  feesTab?: React.ReactNode;
  /** Marks result-history island (08 §6.5) — same app-layer composition seam. */
  resultsTab?: React.ReactNode;
}) {
  const router = useRouter();
  const db = useOfflineDb();
  const bundle = useStudentBundle(studentId);
  const canEdit = useCan("students:update");
  const canDelete = useCan("students:delete");
  const { engine, syncNow } = useSyncStatus();
  const confirm = useConfirm();

  const [editOpen, setEditOpen] = React.useState(false);
  const [pii, setPii] = React.useState<StudentPiiView | null>(null);
  const [revealing, setRevealing] = React.useState(false);

  if (db === null || bundle === undefined) return <PageSkeleton />;
  const student = bundle.student;
  if (student === undefined) {
    return (
      <EmptyState
        title="Student not found"
        description="This record may have been deleted, or has not synced to this device yet."
        action={
          <Button variant="outline" onClick={() => router.push("/students")}>
            Back to students
          </Button>
        }
      />
    );
  }

  const reveal = async (): Promise<void> => {
    setRevealing(true);
    try {
      setPii(await fetchStudentPii(studentId));
    } catch {
      toast.error("Could not reveal — this needs a connection and permission.");
    } finally {
      setRevealing(false);
    }
  };

  const remove = async (): Promise<void> => {
    const confirmed = await confirm({
      title: `Delete ${student.full_name}?`,
      description:
        "This hides the student and their history everywhere. Only for records created by mistake.",
      confirmLabel: "Delete student",
      destructive: true,
    });
    if (!confirmed) return;
    const result = await deleteStudentAction({ studentId });
    if (result.ok) {
      toast.success("Student deleted");
      syncNow();
      router.push("/students");
    } else {
      toast.error(result.error.error.message, {
        description: result.error.error.code,
      });
    }
  };

  const admissionDisplay = student.admission_no ?? student._provisional_no ?? "—";
  const initials = student.full_name
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => part[0] ?? "")
    .join("")
    .toUpperCase();

  return (
    <>
      <DetailShell
        title={student.full_name}
        subtitle={`Admission # ${admissionDisplay}${student.admission_no === null ? " (provisional)" : ""}`}
        backHref="/students"
        status={
          <span className="flex items-center gap-2">
            <StatusBadge
              status={student.status === "active" ? "present" : student.status}
              label={STATUS_LABEL[student.status] ?? student.status}
            />
            <RecordSyncChip entityId={student.id} row={student} />
          </span>
        }
        actions={
          <>
            {canEdit ? (
              <Button
                variant="outline"
                onClick={() => setEditOpen(true)}
                disabled={student.version === undefined}
              >
                <PencilIcon />
                Edit profile
              </Button>
            ) : null}
            {canDelete ? (
              <Button
                variant="ghost"
                className="text-destructive"
                onClick={() => void remove()}
                disabled={!engine.online}
              >
                <Trash2Icon />
                Delete
              </Button>
            ) : null}
          </>
        }
        tabs={[
          {
            value: "overview",
            label: "Overview",
            content: (
              <div className="flex flex-col gap-6">
                <div className="flex items-center gap-4">
                  {/* Photo placeholder — upload lands with the files stage. */}
                  <Avatar className="size-16">
                    <AvatarFallback className="text-lg">{initials}</AvatarFallback>
                  </Avatar>
                  <div className="text-sm text-muted-foreground">
                    Photo upload is available online, after the files stage.
                  </div>
                </div>
                <InfoGrid
                  columns={3}
                  items={[
                    {
                      label: "Admission #",
                      value: (
                        <span className="font-mono">
                          {admissionDisplay}
                          {student.admission_no === null ? (
                            <Badge variant="secondary" className="ml-2">
                              provisional
                            </Badge>
                          ) : null}
                        </span>
                      ),
                    },
                    { label: "Father's name", value: student.father_name },
                    {
                      label: "Gender",
                      value:
                        student.gender === "male"
                          ? "Male"
                          : student.gender === "female"
                            ? "Female"
                            : "Other",
                    },
                    { label: "Date of birth", value: civilOrRaw(student.date_of_birth) },
                    {
                      label: "B-Form / CNIC",
                      value:
                        pii !== null ? (
                          <span className="font-mono">{pii.bFormCnic ?? "—"}</span>
                        ) : student.b_form_enc == null ? (
                          "—"
                        ) : canEdit ? (
                          <span className="flex items-center gap-2">
                            <span className="font-mono">•••••-•••••••-•</span>
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => void reveal()}
                              disabled={!engine.online || revealing}
                              title={
                                engine.online
                                  ? "Reveal (audited)"
                                  : "Requires connection"
                              }
                            >
                              <EyeIcon />
                              Reveal
                            </Button>
                          </span>
                        ) : (
                          <span className="font-mono">•••••-•••••••-•</span>
                        ),
                    },
                    { label: "Admission date", value: civilOrRaw(student.admission_date) },
                    { label: "Address", value: student.address },
                    { label: "City", value: student.city },
                    { label: "Emergency notes", value: student.emergency_notes },
                  ]}
                />
              </div>
            ),
          },
          {
            value: "guardians",
            label: "Guardians",
            content: (
              <GuardiansTab
                db={db}
                studentId={studentId}
                guardians={bundle.guardians}
                phones={bundle.phones}
                canEdit={canEdit}
                online={engine.online}
                revealed={pii}
              />
            ),
          },
          {
            value: "enrollment",
            label: "Enrollment",
            content: (
              <EnrollmentTab
                db={db}
                student={student}
                enrollments={bundle.enrollments}
                activeSubjects={bundle.activeSubjects}
                canEdit={canEdit}
                online={engine.online}
              />
            ),
          },
          {
            value: "attendance",
            label: "Attendance",
            content: attendanceTab,
            hidden: attendanceTab === undefined,
          },
          {
            value: "fees",
            label: "Fees",
            content: feesTab,
            hidden: feesTab === undefined,
          },
          {
            value: "results",
            label: "Results",
            content: resultsTab,
            hidden: resultsTab === undefined,
          },
          {
            value: "notes",
            label: "Notes",
            content: (
              <NotesTab studentId={studentId} canEdit={canEdit} online={engine.online} />
            ),
          },
          {
            value: "documents",
            label: "Documents",
            content: <DocumentsTab studentId={studentId} online={engine.online} />,
          },
        ]}
      />

      <ProfileEditSheet
        db={db}
        open={editOpen}
        onOpenChange={setEditOpen}
        student={student}
      />
    </>
  );
}
