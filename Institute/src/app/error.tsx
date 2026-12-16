"use client";

import { useEffect } from "react";

import { ErrorState } from "@/components/states/error-state";

export default function RootError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    // TODO(stage-B): report through the observability pipeline (pino →
    // request-id correlation, ADR-9).
    console.error(error);
  }, [error]);

  return (
    <div className="flex min-h-svh flex-col items-center justify-center p-6">
      <ErrorState
        requestId={error.digest}
        onRetry={reset}
        className="w-full max-w-md"
      />
    </div>
  );
}
