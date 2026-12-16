import { GraduationCapIcon } from "lucide-react";

/**
 * Chrome-less centered frame for the auth pages (login, forgot-password,
 * forced change-password) — 06 design system, no app shell.
 */
export default function AuthLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <div className="flex min-h-svh flex-col items-center justify-center gap-6 bg-muted/40 p-4">
      <div className="flex items-center gap-2.5">
        <span
          aria-hidden="true"
          className="flex size-10 items-center justify-center rounded-lg bg-primary text-primary-foreground"
        >
          <GraduationCapIcon className="size-5" />
        </span>
        <span className="flex flex-col leading-none">
          <span className="text-lg font-semibold">Institute ERP</span>
          <span className="text-xs text-muted-foreground">
            Management System
          </span>
        </span>
      </div>
      <div className="w-full max-w-sm">{children}</div>
    </div>
  );
}
