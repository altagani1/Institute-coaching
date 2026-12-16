import type { NextRequest } from "next/server";

import { handlers } from "@/server/auth";
import { withRotationAllowed } from "@/server/auth/rotation-context";

/**
 * Auth.js route handlers (04 §1.1 — mounted under /api/v1/auth via
 * `basePath`). These are the ONLY entry points whose Set-Cookie headers
 * reach the browser from `Auth()`, so refresh rotation is enabled here and
 * nowhere else (see `rotation-context.ts`).
 */
export function GET(request: NextRequest): Promise<Response> {
  return withRotationAllowed(() => handlers.GET(request));
}

export function POST(request: NextRequest): Promise<Response> {
  return withRotationAllowed(() => handlers.POST(request));
}
