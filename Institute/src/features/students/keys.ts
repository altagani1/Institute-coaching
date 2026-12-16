/**
 * React Query key factory (06 §6.2) — ONLY the online-only enrichments of
 * the profile page (notes, documents, PII reveal). Mirror reads never use
 * React Query (Dexie `useLiveData` is the owner).
 */
export const studentKeys = {
  all: ["students"] as const,
  notes: (studentId: string) => [...studentKeys.all, "notes", studentId] as const,
  documents: (studentId: string) =>
    [...studentKeys.all, "documents", studentId] as const,
  pii: (studentId: string) => [...studentKeys.all, "pii", studentId] as const,
};
