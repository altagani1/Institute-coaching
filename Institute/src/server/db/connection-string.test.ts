import { describe, expect, it } from "vitest";

import { withPgSslmodeCompatibility } from "@/server/db/connection-string";

describe("withPgSslmodeCompatibility", () => {
  it("preserves libpq require semantics for pg-connection-string", () => {
    const result = new URL(
      withPgSslmodeCompatibility(
        "postgresql://user:password@db.example.test:5432/postgres?sslmode=require",
      ),
    );

    expect(result.searchParams.get("sslmode")).toBe("require");
    expect(result.searchParams.get("uselibpqcompat")).toBe("true");
  });

  it("leaves other SSL modes and explicit compatibility settings unchanged", () => {
    const verified = new URL(
      withPgSslmodeCompatibility(
        "postgresql://user:password@db.example.test/postgres?sslmode=verify-full",
      ),
    );
    const explicit = new URL(
      withPgSslmodeCompatibility(
        "postgresql://user:password@db.example.test/postgres?sslmode=require&uselibpqcompat=false",
      ),
    );

    expect(verified.searchParams.has("uselibpqcompat")).toBe(false);
    expect(explicit.searchParams.get("uselibpqcompat")).toBe("false");
  });
});
