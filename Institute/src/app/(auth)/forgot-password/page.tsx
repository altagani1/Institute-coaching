import type { Metadata } from "next";
import Link from "next/link";
import { KeyRoundIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";

export const metadata: Metadata = {
  title: "Forgot password",
};

/**
 * Password-reset stub (04 §1.1 policy): resets are admin-mediated in this
 * market — the institute admin issues a single-use temporary password
 * (super admin does the same for institute admins). Self-service SMS-OTP
 * reset is an open question in the architecture doc.
 */
export default function ForgotPasswordPage() {
  return (
    <Card>
      <CardHeader>
        <div className="mb-1 flex size-10 items-center justify-center rounded-full bg-muted">
          <KeyRoundIcon className="size-5 text-muted-foreground" aria-hidden="true" />
        </div>
        <CardTitle>Forgot your password?</CardTitle>
        <CardDescription>
          Password resets are handled by your administrator.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4 text-sm text-muted-foreground">
        <p>
          Ask your institute administrator to issue you a temporary password —
          you&apos;ll be asked to choose a new one the next time you sign in.
        </p>
        <p>
          If you are the institute administrator, please contact platform
          support.
        </p>
        <Button asChild variant="outline" className="w-full">
          <Link href="/login">Back to sign in</Link>
        </Button>
      </CardContent>
    </Card>
  );
}
