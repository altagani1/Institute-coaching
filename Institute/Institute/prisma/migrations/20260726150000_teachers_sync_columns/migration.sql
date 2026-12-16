-- Teachers module (07 §4): ratify teacher_qualifications,
-- teacher_performance_notes and teacher_salary_revisions into the sync
-- whitelist (07 line-5 open question). Each gains the sync-column pack so it
-- can participate in row_version-cursor pull and (for the two editable
-- tables) per-field LWW; teacher_salary_revisions is append-only and carries
-- no field_hlc. All three tables are empty at this migration's point in the
-- chain (baseline seeds none), so the transitional defaults are safe.

ALTER TABLE "teacher_qualifications"
  ADD COLUMN "row_version" BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN "hlc" TEXT NOT NULL DEFAULT '0000000000000-0000-INIT',
  ADD COLUMN "field_hlc" JSONB NOT NULL DEFAULT '{}';
ALTER TABLE "teacher_qualifications"
  ALTER COLUMN "row_version" DROP DEFAULT,
  ALTER COLUMN "hlc" DROP DEFAULT;

ALTER TABLE "teacher_performance_notes"
  ADD COLUMN "row_version" BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN "hlc" TEXT NOT NULL DEFAULT '0000000000000-0000-INIT',
  ADD COLUMN "field_hlc" JSONB NOT NULL DEFAULT '{}';
ALTER TABLE "teacher_performance_notes"
  ALTER COLUMN "row_version" DROP DEFAULT,
  ALTER COLUMN "hlc" DROP DEFAULT;

ALTER TABLE "teacher_salary_revisions"
  ADD COLUMN "row_version" BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN "hlc" TEXT NOT NULL DEFAULT '0000000000000-0000-INIT';
ALTER TABLE "teacher_salary_revisions"
  ALTER COLUMN "row_version" DROP DEFAULT,
  ALTER COLUMN "hlc" DROP DEFAULT;

-- Pull cursor indexes (`WHERE institute_id = ? AND row_version > cursor`).
CREATE INDEX "idx_teacher_qualifications_institute_id_row_version"
  ON "teacher_qualifications"("institute_id", "row_version");
CREATE INDEX "idx_teacher_performance_notes_institute_id_row_version"
  ON "teacher_performance_notes"("institute_id", "row_version");
CREATE INDEX "idx_teacher_salary_revisions_institute_id_row_version"
  ON "teacher_salary_revisions"("institute_id", "row_version");
