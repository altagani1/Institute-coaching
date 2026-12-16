import {
  BanknoteIcon,
  ClipboardCheckIcon,
  MegaphoneIcon,
  UserPlusIcon,
  type LucideIcon,
} from "lucide-react";
import Link from "next/link";

import { Button } from "@/components/ui/button";
import type { QuickAction } from "@/features/dashboard/grid";

/**
 * Quick actions row (07 §6.3 #13): role-aware, permission-filtered links to
 * the REAL flows (grid.ts owns the catalog + filtering server-side, from the
 * static ADR-5 catalog — so this renders in the static shell and works
 * offline; every target route is Class-B offline-capable except the
 * announcements composer, which degrades to its module screen).
 */

const ICONS: Record<QuickAction["key"], LucideIcon> = {
  "record-payment": BanknoteIcon,
  "mark-attendance": ClipboardCheckIcon,
  "new-admission": UserPlusIcon,
  "new-announcement": MegaphoneIcon,
};

export function QuickActionsRow({ actions }: { actions: QuickAction[] }) {
  if (actions.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-2">
      {actions.map((action) => {
        const Icon = ICONS[action.key];
        return (
          <Button key={action.key} asChild variant="outline" size="sm">
            <Link href={action.href}>
              <Icon aria-hidden="true" />
              {action.label}
            </Link>
          </Button>
        );
      })}
    </div>
  );
}
