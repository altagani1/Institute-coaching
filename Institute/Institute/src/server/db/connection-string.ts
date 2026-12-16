/**
 * Keep libpq's `sslmode=require` semantics with pg-connection-string.
 * Recent versions otherwise treat `require` as `verify-full`.
 */
export function withPgSslmodeCompatibility(connectionString: string): string {
  const url = new URL(connectionString);
  if (
    url.searchParams.get("sslmode") === "require" &&
    !url.searchParams.has("uselibpqcompat")
  ) {
    url.searchParams.set("uselibpqcompat", "true");
  }
  return url.toString();
}
