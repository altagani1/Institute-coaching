"use client";

import * as React from "react";
import { CheckIcon, CopyIcon, TriangleAlertIcon } from "lucide-react";
import { toast } from "sonner";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";

import type { ProvisionedCredentials } from "../actions";

/**
 * One-time credentials reveal (02 §17.2 "invited state"): the temp password
 * exists only in this render — it is never stored in plaintext and never
 * shown again. Copy button carries both email and password for handoff.
 */
export function CredentialsPanel({
  credentials,
  title = "Account credentials — shown once",
}: {
  credentials: ProvisionedCredentials;
  title?: string;
}) {
  const [copied, setCopied] = React.useState(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(
        `Email: ${credentials.adminEmail}\nTemporary password: ${credentials.tempPassword}`,
      );
      setCopied(true);
      toast.success("Credentials copied to clipboard.");
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast.error("Copy failed — select and copy the text manually.");
    }
  }

  return (
    <Alert>
      <TriangleAlertIcon aria-hidden="true" />
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription className="flex flex-col gap-3">
        <p>
          Share these with the account holder now — the password cannot be
          retrieved later. They must change it on first sign-in.
        </p>
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 font-mono text-sm">
          <dt className="text-muted-foreground font-sans">Email</dt>
          <dd className="break-all">{credentials.adminEmail}</dd>
          <dt className="text-muted-foreground font-sans">Password</dt>
          <dd className="break-all">{credentials.tempPassword}</dd>
        </dl>
        <div>
          <Button size="sm" variant="outline" onClick={() => void copy()}>
            {copied ? <CheckIcon /> : <CopyIcon />}
            {copied ? "Copied" : "Copy credentials"}
          </Button>
        </div>
      </AlertDescription>
    </Alert>
  );
}
