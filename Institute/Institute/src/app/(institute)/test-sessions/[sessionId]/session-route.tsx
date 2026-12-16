"use client";

import { useParams } from "next/navigation";

import { PageSkeleton } from "@/components/states/page-skeleton";
import { PublishControls } from "@/features/marks/components/publish-controls";
import { SessionDetail } from "@/features/test-sessions/components/session-detail";

/**
 * App-layer composition seam (ADR-1): features never import features, so
 * the route injects the MARKS module's publish controls (08 §6.4,
 * `marks:approve`) into the TEST-SESSIONS detail's `publishSlot`. The
 * dynamic segment resolves client-side so the page shell stays static
 * (Class B, 06 §2.1).
 */
export function SessionRoute() {
  const params = useParams<{ sessionId: string }>();
  const sessionId = params?.sessionId;
  if (typeof sessionId !== "string" || sessionId === "") {
    return <PageSkeleton />;
  }
  return (
    <SessionDetail
      sessionId={sessionId}
      publishSlot={<PublishControls sessionId={sessionId} />}
    />
  );
}
