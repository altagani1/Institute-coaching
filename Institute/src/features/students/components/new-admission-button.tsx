"use client";

import { UserPlusIcon } from "lucide-react";
import Link from "next/link";

import { Button } from "@/components/ui/button";
import { useCan } from "@/features/students/hooks";

/**
 * Permission-gated "New admission" header action (`students:create`) —
 * a standalone island so the static page shell can render the PageHeader
 * server-side while this button self-gates client-side (ADR-5: UI hide,
 * server enforce).
 */
export function NewAdmissionButton() {
  const canAdmit = useCan("students:create");
  if (!canAdmit) return null;
  return (
    <Button asChild>
      <Link href="/students/new">
        <UserPlusIcon />
        New admission
      </Link>
    </Button>
  );
}
