import type { Metadata } from "next";
import { Suspense } from "react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeftIcon } from "lucide-react";
import { z } from "zod";

import { PageHeader } from "@/components/layout/page-header";
import { PageSkeleton } from "@/components/states/page-skeleton";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  ImpersonateButton,
  InstituteStatusCard,
} from "@/features/platform/components/institute-actions";
import { InstituteAdminsCard } from "@/features/platform/components/institute-admins-card";
import { getInstituteDetail } from "@/features/platform/queries";
import { AppError } from "@/lib/errors";

export const metadata: Metadata = {
  title: "Institute",
};

const paramsSchema = z.object({ instituteId: z.uuid() });

const dateFormat = new Intl.DateTimeFormat("en", { dateStyle: "medium" });
const dateTimeFormat = new Intl.DateTimeFormat("en", {
  dateStyle: "medium",
  timeStyle: "short",
});

const STATUS_VARIANT = {
  active: "secondary",
  suspended: "destructive",
  archived: "outline",
} as const;

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;

function SettingsRow({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-4 py-1.5">
      <dt className="text-sm text-muted-foreground">{label}</dt>
      <dd className="text-sm font-medium">{value}</dd>
    </div>
  );
}

async function InstituteDetail({ instituteId }: { instituteId: string }) {
  let detail;
  try {
    detail = await getInstituteDetail(instituteId);
  } catch (error) {
    if (error instanceof AppError && error.code === "TENANT_NOT_FOUND") {
      notFound();
    }
    throw error;
  }

  const settings = detail.settings;

  return (
    <>
      <PageHeader
        title={detail.name}
        description={`Created ${dateFormat.format(detail.createdAt)} · ${detail.studentCount} students · ${detail.userCount} users`}
        actions={
          <>
            <Badge variant={STATUS_VARIANT[detail.status]} className="me-1">
              {detail.status}
            </Badge>
            <ImpersonateButton
              instituteId={detail.id}
              instituteName={detail.name}
            />
          </>
        }
      />

      <div className="flex flex-col gap-4">
        <div className="grid gap-4 lg:grid-cols-2">
          <Card>
            <CardHeader>
              <CardTitle>Settings</CardTitle>
              <CardDescription>
                Provisioned defaults — the institute admin manages these under
                the institute&apos;s own settings.
              </CardDescription>
            </CardHeader>
            <CardContent>
              {settings === null ? (
                <p className="text-sm text-muted-foreground">
                  No settings row found.
                </p>
              ) : (
                <dl className="divide-y">
                  <SettingsRow
                    label="Slug"
                    value={<span className="font-mono">{detail.slug}</span>}
                  />
                  <SettingsRow label="Timezone" value={settings.timezone} />
                  <SettingsRow label="Locale" value={settings.locale} />
                  <SettingsRow label="Currency" value={settings.currency} />
                  <SettingsRow
                    label="Academic year starts"
                    value={MONTHS[settings.academicYearStartMonth - 1] ?? "—"}
                  />
                  <SettingsRow
                    label="Billing day"
                    value={settings.billingDay}
                  />
                  <SettingsRow
                    label="Fee due day"
                    value={settings.feeDueDay}
                  />
                  <SettingsRow
                    label="Attendance backdate limit"
                    value={`${settings.attendanceBackdateLimitDays} days`}
                  />
                  <SettingsRow
                    label="AI features"
                    value={settings.aiEnabled ? "Enabled" : "Disabled"}
                  />
                </dl>
              )}
            </CardContent>
          </Card>

          <InstituteStatusCard
            instituteId={detail.id}
            instituteName={detail.name}
            status={detail.status}
          />
        </div>

        <InstituteAdminsCard
          instituteId={detail.id}
          admins={detail.admins.map((admin) => ({
            id: admin.id,
            fullName: admin.fullName,
            email: admin.email,
            status: admin.status,
            mustChangePassword: admin.mustChangePassword,
            lastLoginAt:
              admin.lastLoginAt === null
                ? null
                : dateTimeFormat.format(admin.lastLoginAt),
          }))}
        />
      </div>
    </>
  );
}

export default async function InstituteDetailPage({
  params,
}: {
  params: Promise<{ instituteId: string }>;
}) {
  const parsed = paramsSchema.safeParse(await params);
  if (!parsed.success) notFound();

  return (
    <>
      <div className="pb-2">
        <Button variant="ghost" size="sm" asChild>
          <Link href="/institutes">
            <ArrowLeftIcon /> All institutes
          </Link>
        </Button>
      </div>
      <Suspense
        fallback={<PageSkeleton statCards={0} chartCards={2} table />}
      >
        <InstituteDetail instituteId={parsed.data.instituteId} />
      </Suspense>
    </>
  );
}
