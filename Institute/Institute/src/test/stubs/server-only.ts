/**
 * Alias target for the `server-only` poison pill under vitest (see
 * vitest.integration.config.ts): the real package throws when imported
 * outside a React server condition, which would make `src/server/db/client.ts`
 * untestable. The production build keeps the real guard.
 */
export {};
