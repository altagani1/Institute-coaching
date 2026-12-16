/**
 * Dashboard DTO contracts — re-exported from the module's schemas file
 * (schemas.ts), where they live so the server read model may import them
 * through the sanctioned server → feature-schemas edge (ADR-1). Feature
 * code keeps importing from here.
 */
export type {
  AnnouncementItem,
  AttendanceTodaySummary,
  BirthdayItem,
  CollectionPoint,
  CountStat,
  ExpenseSlice,
  HeldPaymentsStat,
  MoneyStat,
  MonthKey,
  PendingFeesStat,
  TeacherGroupRef,
} from "@/features/dashboard/schemas";
