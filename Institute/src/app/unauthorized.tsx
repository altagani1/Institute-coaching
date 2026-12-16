"use client";

import { usePathname, useRouter } from "next/navigation";
import { LockKeyholeIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";

/**
 * Rendered by the `unauthorized()` auth interrupt (04 §2.4): no valid
 * session (expired, revoked, or signed out elsewhere). Sends the user back
 * to /login preserving the page they were on as `?next=`.
 */
export default function Unauthorized() {
  const router = useRouter();
  const pathname = usePathname();

  return (
    <div className="flex min-h-svh flex-col items-center justify-center bg-muted/40 p-4">
      <Card className="w-full max-w-sm">
        <CardHeader>
          <div className="mb-1 flex size-10 items-center justify-center rounded-full bg-muted">
            <LockKeyholeIcon
              className="size-5 text-muted-foreground"
              aria-hidden="true"
            />
          </div>
          <CardTitle>Your session has ended</CardTitle>
          <CardDescription>
            Please sign in again to continue where you left off.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Button
            className="w-full"
            onClick={() =>
              router.replace(
                `/login?next=${encodeURIComponent(pathname)}` as never,
              )
            }
          >
            Sign in
          </Button>
        </CardContent>
      </Card>
    </div>
  );
}
