import { z } from "zod";

import { isValidCivilDate } from "@/lib/dates";
import { registerMasterTableConfig } from "@/server/services/sync/handlers/master-tables/registry";

/**
 * Academic-structure master tables (Stage C catalog; 03 §5
 * "classes"/"subjects" modules): `classes`, `sections`, `batches`,
 * `academic_sessions`, `subjects`.
 *
 * This is a CONTRIBUTION file (see registry.ts): it registers configs on
 * import and is side-effect-imported from
 * `src/server/services/sync/handlers/index.ts`. Other modules add their own
 * sibling file (e.g. `students.ts` registering `students`/`guardians`/
 * `enrollments` per sync-decision §4 M) — never edit this one.
 */

const name = z.string().trim().min(1).max(200);

const civil = z
  .string()
  .refine(isValidCivilDate, "Expected a 'YYYY-MM-DD' civil date");

registerMasterTableConfig("classes", {
  delegate: "class",
  module: "classes",
  entity: "class",
  createPermission: "classes:create",
  updatePermission: "classes:update",
  notFoundCode: "CLS_NOT_FOUND",
  hasFieldHlc: true,
  fields: {
    name: { field: "name", schema: name, required: true },
    level_order: {
      field: "levelOrder",
      schema: z.int().min(0).max(1000),
      required: true,
    },
  },
  uniqueBy: { columns: ["name"], code: "CLS_DUPLICATE_NAME" },
});

registerMasterTableConfig("sections", {
  delegate: "section",
  module: "classes",
  entity: "section",
  createPermission: "classes:create",
  updatePermission: "classes:update",
  notFoundCode: "CLS_NOT_FOUND",
  hasFieldHlc: true,
  fields: {
    class_id: {
      field: "classId",
      schema: z.uuid(),
      createOnly: true,
      required: true,
      references: {
        delegate: "class",
        notFoundCode: "CLS_NOT_FOUND",
        label: "class",
      },
    },
    name: { field: "name", schema: name, required: true },
    capacity: { field: "capacity", schema: z.int().min(1).max(1000) },
  },
  uniqueBy: { columns: ["class_id", "name"], code: "CLS_DUPLICATE_NAME" },
});

registerMasterTableConfig("batches", {
  delegate: "batch",
  module: "classes",
  entity: "batch",
  createPermission: "classes:create",
  updatePermission: "classes:update",
  notFoundCode: "CLS_NOT_FOUND",
  hasFieldHlc: true,
  fields: {
    academic_session_id: {
      field: "academicSessionId",
      schema: z.uuid(),
      createOnly: true,
      required: true,
      references: {
        delegate: "academicSession",
        notFoundCode: "CLS_NOT_FOUND",
        label: "academic session",
      },
    },
    name: { field: "name", schema: name, required: true },
    status: { field: "status", schema: z.enum(["active", "closed"]) },
  },
  uniqueBy: { columns: ["name"], code: "CLS_DUPLICATE_NAME" },
});

registerMasterTableConfig("academic_sessions", {
  delegate: "academicSession",
  module: "classes",
  entity: "academic_session",
  createPermission: "classes:create",
  updatePermission: "classes:update",
  notFoundCode: "CLS_NOT_FOUND",
  // 02: academic_sessions has no FHLC pack — stale updates fall back to
  // whole-row HLC LWW (master-update.ts).
  hasFieldHlc: false,
  fields: {
    name: { field: "name", schema: name, required: true },
    start_date: {
      field: "startDate",
      schema: civil,
      civilDate: true,
      required: true,
    },
    end_date: {
      field: "endDate",
      schema: civil,
      civilDate: true,
      required: true,
    },
    // `is_current` is deliberately absent: the single-current invariant is
    // an online action's job (partial unique uq_academic_sessions_current).
  },
  uniqueBy: { columns: ["name"], code: "CLS_DUPLICATE_NAME" },
});

registerMasterTableConfig("subjects", {
  delegate: "subject",
  module: "subjects",
  entity: "subject",
  createPermission: "subjects:create",
  updatePermission: "subjects:update",
  notFoundCode: "SUB_NOT_FOUND",
  hasFieldHlc: true,
  fields: {
    name: { field: "name", schema: name, required: true },
    code: {
      field: "code",
      schema: z.string().trim().min(1).max(32),
      required: true,
    },
  },
  uniqueBy: { columns: ["code"], code: "SUB_DUPLICATE_CODE" },
});
