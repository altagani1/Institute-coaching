-- ============================================================================
-- 0000_baseline — hand-written prelude (02 §16.3)
--
-- Extensions must exist before the Prisma-generated DDL below (users.email is
-- CITEXT). Order of this file: extensions → generated enums/tables/indexes/FKs
-- → hand-written physical artifacts (02 §15.3): CHECKs, partial/expression/
-- GIN/BRIN indexes, EXCLUDE constraints, roles/grants, RLS policies, view.
--
-- APPROVED DEVIATION (02 §1.3/§2.8): pg_partman is NOT installed — it is
-- unavailable in stock postgres:16-alpine. audit_logs is therefore created as
-- a PLAIN table with a BRIN index on occurred_at; converting it to a monthly
-- RANGE-partitioned parent (PK (occurred_at, id) is already partition-ready)
-- is a later ops migration once pg_partman is available on the target.
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS "pg_trgm";
CREATE EXTENSION IF NOT EXISTS "btree_gist";
CREATE EXTENSION IF NOT EXISTS "citext";
-- CreateEnum
CREATE TYPE "user_role" AS ENUM ('super_admin', 'admin', 'teacher', 'receptionist');

-- CreateEnum
CREATE TYPE "user_status" AS ENUM ('active', 'disabled');

-- CreateEnum
CREATE TYPE "institute_status" AS ENUM ('active', 'suspended', 'archived');

-- CreateEnum
CREATE TYPE "login_event" AS ENUM ('login_success', 'login_failed', 'logout', 'token_refreshed', 'token_revoked', 'refresh_reused', 'lockout', 'unlock', 'password_changed', 'impersonation_start', 'impersonation_end');

-- CreateEnum
CREATE TYPE "gender" AS ENUM ('male', 'female', 'other');

-- CreateEnum
CREATE TYPE "guardian_relationship" AS ENUM ('father', 'mother', 'brother', 'sister', 'grandparent', 'uncle', 'aunt', 'other');

-- CreateEnum
CREATE TYPE "student_status" AS ENUM ('active', 'inactive', 'alumni');

-- CreateEnum
CREATE TYPE "enrollment_status" AS ENUM ('active', 'transferred', 'promoted', 'completed', 'withdrawn', 'struck_off');

-- CreateEnum
CREATE TYPE "batch_status" AS ENUM ('active', 'closed');

-- CreateEnum
CREATE TYPE "employment_status" AS ENUM ('active', 'on_leave', 'resigned', 'terminated');

-- CreateEnum
CREATE TYPE "attendance_sheet_type" AS ENUM ('student', 'teacher');

-- CreateEnum
CREATE TYPE "attendance_status" AS ENUM ('present', 'absent', 'late', 'leave', 'half_day');

-- CreateEnum
CREATE TYPE "fee_item_type" AS ENUM ('monthly', 'admission', 'registration', 'exam', 'other');

-- CreateEnum
CREATE TYPE "fee_recurrence" AS ENUM ('monthly', 'one_time', 'annual');

-- CreateEnum
CREATE TYPE "invoice_line_type" AS ENUM ('charge', 'discount', 'fine');

-- CreateEnum
CREATE TYPE "fee_invoice_status" AS ENUM ('issued', 'partially_paid', 'paid', 'cancelled');

-- CreateEnum
CREATE TYPE "payment_method" AS ENUM ('cash', 'bank_transfer', 'jazzcash', 'easypaisa', 'cheque', 'card', 'other');

-- CreateEnum
CREATE TYPE "payment_status" AS ENUM ('confirmed', 'held', 'voided');

-- CreateEnum
CREATE TYPE "discount_kind" AS ENUM ('percent', 'fixed');

-- CreateEnum
CREATE TYPE "discount_reason" AS ENUM ('scholarship', 'sibling', 'staff_child', 'financial_aid', 'other');

-- CreateEnum
CREATE TYPE "late_fee_kind" AS ENUM ('fixed', 'per_day', 'percent');

-- CreateEnum
CREATE TYPE "voucher_status" AS ENUM ('recorded', 'approved', 'voided');

-- CreateEnum
CREATE TYPE "file_status" AS ENUM ('pending', 'ready');

-- CreateEnum
CREATE TYPE "recurrence_frequency" AS ENUM ('monthly', 'quarterly', 'yearly');

-- CreateEnum
CREATE TYPE "announcement_status" AS ENUM ('draft', 'scheduled', 'published', 'expired', 'cancelled');

-- CreateEnum
CREATE TYPE "announcement_target_type" AS ENUM ('all_students', 'class', 'section', 'batch', 'teachers', 'parents');

-- CreateEnum
CREATE TYPE "question_type" AS ENUM ('mcq', 'short', 'long', 'true_false');

-- CreateEnum
CREATE TYPE "question_source" AS ENUM ('manual', 'ai');

-- CreateEnum
CREATE TYPE "difficulty" AS ENUM ('easy', 'medium', 'hard');

-- CreateEnum
CREATE TYPE "paper_source" AS ENUM ('manual', 'random', 'ai');

-- CreateEnum
CREATE TYPE "paper_status" AS ENUM ('draft', 'finalized', 'archived');

-- CreateEnum
CREATE TYPE "test_session_type" AS ENUM ('monthly', 'mid_term', 'final', 'custom');

-- CreateEnum
CREATE TYPE "test_session_status" AS ENUM ('draft', 'scheduled', 'ongoing', 'completed', 'published');

-- CreateEnum
CREATE TYPE "payslip_status" AS ENUM ('draft', 'approved', 'paid');

-- CreateEnum
CREATE TYPE "document_kind" AS ENUM ('b_form', 'cnic', 'photo', 'certificate', 'transfer_letter', 'contract', 'other');

-- CreateEnum
CREATE TYPE "notification_channel" AS ENUM ('in_app', 'sms', 'push');

-- CreateEnum
CREATE TYPE "recipient_kind" AS ENUM ('user', 'guardian');

-- CreateEnum
CREATE TYPE "notification_status" AS ENUM ('queued', 'sending', 'sent', 'delivered', 'failed', 'skipped', 'dead');

-- CreateEnum
CREATE TYPE "outbox_status" AS ENUM ('pending', 'processing', 'processed', 'dead');

-- CreateEnum
CREATE TYPE "delivery_status" AS ENUM ('queued', 'sent', 'delivered', 'failed');

-- CreateTable
CREATE TABLE "academic_sessions" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "start_date" DATE NOT NULL,
    "end_date" DATE NOT NULL,
    "is_current" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "row_version" BIGINT NOT NULL,
    "hlc" TEXT NOT NULL,
    "deleted_at" TIMESTAMPTZ(6),

    CONSTRAINT "academic_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "batches" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "academic_session_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "status" "batch_status" NOT NULL DEFAULT 'active',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "row_version" BIGINT NOT NULL,
    "hlc" TEXT NOT NULL,
    "field_hlc" JSONB NOT NULL DEFAULT '{}',
    "deleted_at" TIMESTAMPTZ(6),

    CONSTRAINT "batches_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "classes" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "level_order" SMALLINT NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "row_version" BIGINT NOT NULL,
    "hlc" TEXT NOT NULL,
    "field_hlc" JSONB NOT NULL DEFAULT '{}',
    "deleted_at" TIMESTAMPTZ(6),

    CONSTRAINT "classes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sections" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "class_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "capacity" SMALLINT NOT NULL DEFAULT 40,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "row_version" BIGINT NOT NULL,
    "hlc" TEXT NOT NULL,
    "field_hlc" JSONB NOT NULL DEFAULT '{}',
    "deleted_at" TIMESTAMPTZ(6),

    CONSTRAINT "sections_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "subjects" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "row_version" BIGINT NOT NULL,
    "hlc" TEXT NOT NULL,
    "field_hlc" JSONB NOT NULL DEFAULT '{}',
    "deleted_at" TIMESTAMPTZ(6),

    CONSTRAINT "subjects_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "teacher_assignments" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "teacher_id" UUID NOT NULL,
    "subject_id" UUID NOT NULL,
    "class_id" UUID NOT NULL,
    "section_id" UUID NOT NULL,
    "batch_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "row_version" BIGINT NOT NULL,
    "hlc" TEXT NOT NULL,
    "field_hlc" JSONB NOT NULL DEFAULT '{}',
    "deleted_at" TIMESTAMPTZ(6),

    CONSTRAINT "teacher_assignments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "class_schedules" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "class_id" UUID NOT NULL,
    "section_id" UUID NOT NULL,
    "batch_id" UUID NOT NULL,
    "subject_id" UUID NOT NULL,
    "teacher_id" UUID,
    "day_of_week" SMALLINT NOT NULL,
    "start_time" TIME(6) NOT NULL,
    "end_time" TIME(6) NOT NULL,
    "room" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "row_version" BIGINT NOT NULL,
    "hlc" TEXT NOT NULL,
    "deleted_at" TIMESTAMPTZ(6),

    CONSTRAINT "class_schedules_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ai_generations" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "requested_by" UUID NOT NULL,
    "mode" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "subject_id" UUID NOT NULL,
    "class_id" UUID NOT NULL,
    "test_session_id" UUID,
    "constraints" JSONB NOT NULL,
    "candidate_question_ids" UUID[],
    "prompt_version" TEXT NOT NULL,
    "result" JSONB,
    "error_code" TEXT,
    "batch_id" TEXT,
    "batch_custom_id" TEXT,
    "input_tokens" INTEGER,
    "output_tokens" INTEGER,
    "cache_read_tokens" INTEGER,
    "cache_write_tokens" INTEGER,
    "cost_usd_micros" BIGINT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "ai_generations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ai_question_drafts" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "generation_id" UUID NOT NULL,
    "subject_id" UUID,
    "topic_id" UUID,
    "question_type" TEXT,
    "difficulty" TEXT,
    "marks_suggested" INTEGER,
    "stem" TEXT,
    "options" JSONB,
    "answer_key" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "similar_question_id" UUID,
    "similarity" REAL,
    "approved_question_id" UUID,
    "reviewed_by" UUID,
    "reviewed_at" TIMESTAMPTZ(6),
    "review_note" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "ai_question_drafts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ai_usage_monthly" (
    "institute_id" UUID NOT NULL,
    "month" DATE NOT NULL,
    "generations" INTEGER NOT NULL DEFAULT 0,
    "input_tokens" BIGINT NOT NULL DEFAULT 0,
    "output_tokens" BIGINT NOT NULL DEFAULT 0,
    "cost_usd_micros" BIGINT NOT NULL DEFAULT 0,

    CONSTRAINT "ai_usage_monthly_pkey" PRIMARY KEY ("institute_id","month")
);

-- CreateTable
CREATE TABLE "announcements" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "status" "announcement_status" NOT NULL DEFAULT 'draft',
    "publish_at" TIMESTAMPTZ(6),
    "expires_at" TIMESTAMPTZ(6),
    "send_sms" BOOLEAN NOT NULL DEFAULT false,
    "approved_by" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "row_version" BIGINT NOT NULL,
    "hlc" TEXT NOT NULL,
    "deleted_at" TIMESTAMPTZ(6),

    CONSTRAINT "announcements_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "announcement_targets" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "announcement_id" UUID NOT NULL,
    "target_type" "announcement_target_type" NOT NULL,
    "class_id" UUID,
    "section_id" UUID,
    "batch_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "row_version" BIGINT NOT NULL,
    "hlc" TEXT NOT NULL,

    CONSTRAINT "announcement_targets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "announcement_reads" (
    "institute_id" UUID NOT NULL,
    "announcement_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "read_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "announcement_reads_pkey" PRIMARY KEY ("announcement_id","user_id")
);

-- CreateTable
CREATE TABLE "topics" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "subject_id" UUID NOT NULL,
    "class_id" UUID,
    "name" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "deleted_at" TIMESTAMPTZ(6),

    CONSTRAINT "topics_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "questions" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "subject_id" UUID NOT NULL,
    "topic_id" UUID,
    "question_type" "question_type" NOT NULL,
    "difficulty" "difficulty" NOT NULL,
    "body" TEXT NOT NULL,
    "stem_normalized" TEXT NOT NULL,
    "correct_boolean" BOOLEAN,
    "model_answer" TEXT,
    "default_marks" SMALLINT NOT NULL DEFAULT 1,
    "source" "question_source" NOT NULL DEFAULT 'manual',
    "usage_count" INTEGER NOT NULL DEFAULT 0,
    "last_used_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "deleted_at" TIMESTAMPTZ(6),

    CONSTRAINT "questions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "question_options" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "question_id" UUID NOT NULL,
    "body" TEXT NOT NULL,
    "is_correct" BOOLEAN NOT NULL DEFAULT false,
    "sort_order" SMALLINT NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "question_options_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "papers" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "subject_id" UUID NOT NULL,
    "class_id" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "generation" "paper_source" NOT NULL,
    "generation_meta" JSONB NOT NULL DEFAULT '{}',
    "total_marks" SMALLINT NOT NULL,
    "duration_minutes" SMALLINT NOT NULL,
    "status" "paper_status" NOT NULL DEFAULT 'draft',
    "pdf_file_id" UUID,
    "answer_key_file_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "deleted_at" TIMESTAMPTZ(6),

    CONSTRAINT "papers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "paper_questions" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "paper_id" UUID NOT NULL,
    "question_id" UUID NOT NULL,
    "section_label" TEXT,
    "sort_order" SMALLINT NOT NULL,
    "marks_override" SMALLINT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "paper_questions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "grading_schemes" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "is_default" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "row_version" BIGINT NOT NULL,
    "hlc" TEXT NOT NULL,
    "deleted_at" TIMESTAMPTZ(6),

    CONSTRAINT "grading_schemes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "grading_scheme_bands" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "grading_scheme_id" UUID NOT NULL,
    "min_percent_bp" INTEGER NOT NULL,
    "max_percent_bp" INTEGER NOT NULL,
    "grade" TEXT NOT NULL,
    "remarks" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "row_version" BIGINT NOT NULL,
    "hlc" TEXT NOT NULL,

    CONSTRAINT "grading_scheme_bands_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "test_sessions" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "academic_session_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "session_type" "test_session_type" NOT NULL,
    "grading_scheme_id" UUID NOT NULL,
    "start_date" DATE NOT NULL,
    "end_date" DATE NOT NULL,
    "status" "test_session_status" NOT NULL DEFAULT 'draft',
    "published_by" UUID,
    "published_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "row_version" BIGINT NOT NULL,
    "hlc" TEXT NOT NULL,
    "deleted_at" TIMESTAMPTZ(6),

    CONSTRAINT "test_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "tests" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "test_session_id" UUID NOT NULL,
    "test_no" TEXT,
    "subject_id" UUID NOT NULL,
    "class_id" UUID NOT NULL,
    "section_id" UUID,
    "batch_id" UUID NOT NULL,
    "teacher_id" UUID,
    "paper_id" UUID,
    "test_date" DATE NOT NULL,
    "duration_minutes" SMALLINT NOT NULL,
    "total_marks" SMALLINT NOT NULL,
    "passing_marks" SMALLINT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "row_version" BIGINT NOT NULL,
    "hlc" TEXT NOT NULL,
    "deleted_at" TIMESTAMPTZ(6),

    CONSTRAINT "tests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "mark_entries" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "test_id" UUID NOT NULL,
    "test_session_id" UUID NOT NULL,
    "subject_id" UUID NOT NULL,
    "student_id" UUID NOT NULL,
    "obtained_marks" SMALLINT,
    "is_absent" BOOLEAN NOT NULL DEFAULT false,
    "remarks" TEXT,
    "entered_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "row_version" BIGINT NOT NULL,
    "hlc" TEXT NOT NULL,

    CONSTRAINT "mark_entries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "report_cards" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "test_session_id" UUID NOT NULL,
    "student_id" UUID NOT NULL,
    "enrollment_id" UUID NOT NULL,
    "total_obtained" INTEGER NOT NULL,
    "total_maximum" INTEGER NOT NULL,
    "percent_bp" INTEGER NOT NULL,
    "grade" TEXT NOT NULL,
    "rank_in_section" SMALLINT,
    "remarks" TEXT,
    "snapshot" JSONB NOT NULL,
    "published_at" TIMESTAMPTZ(6),
    "pdf_file_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "deleted_at" TIMESTAMPTZ(6),

    CONSTRAINT "report_cards_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "attendance_sheets" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "sheet_type" "attendance_sheet_type" NOT NULL,
    "class_id" UUID,
    "section_id" UUID,
    "batch_id" UUID,
    "attendance_date" DATE NOT NULL,
    "roster_count" SMALLINT,
    "marked_by" UUID NOT NULL,
    "notes" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "row_version" BIGINT NOT NULL,
    "hlc" TEXT NOT NULL,

    CONSTRAINT "attendance_sheets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "attendance_entries" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "sheet_id" UUID NOT NULL,
    "student_id" UUID,
    "teacher_id" UUID,
    "status" "attendance_status" NOT NULL,
    "approval_status" TEXT,
    "remarks" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "row_version" BIGINT NOT NULL,
    "hlc" TEXT NOT NULL,

    CONSTRAINT "attendance_entries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "audit_logs" (
    "occurred_at" TIMESTAMPTZ(6) NOT NULL,
    "id" UUID NOT NULL,
    "institute_id" UUID,
    "actor_id" UUID NOT NULL,
    "actor_role" "user_role" NOT NULL,
    "on_behalf_of" UUID,
    "action" TEXT NOT NULL,
    "entity_type" TEXT,
    "entity_id" UUID,
    "before" JSONB,
    "after" JSONB,
    "request_id" TEXT,
    "source" TEXT NOT NULL,
    "ip" INET,
    "user_agent" TEXT,

    CONSTRAINT "audit_logs_pkey" PRIMARY KEY ("occurred_at","id")
);

-- CreateTable
CREATE TABLE "expense_categories" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "is_system" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "row_version" BIGINT NOT NULL,
    "hlc" TEXT NOT NULL,
    "deleted_at" TIMESTAMPTZ(6),

    CONSTRAINT "expense_categories_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "expense_vouchers" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "category_id" UUID NOT NULL,
    "voucher_no" TEXT,
    "provisional_voucher_no" TEXT,
    "amount_paisa" BIGINT NOT NULL,
    "expense_date" DATE NOT NULL,
    "payee_name" TEXT,
    "method" "payment_method" NOT NULL,
    "method_ref" TEXT,
    "description" TEXT,
    "recurring_template_id" UUID,
    "status" "voucher_status" NOT NULL DEFAULT 'recorded',
    "approved_by" UUID,
    "approved_at" TIMESTAMPTZ(6),
    "voided_at" TIMESTAMPTZ(6),
    "voided_by" UUID,
    "void_reason" TEXT,
    "device_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "row_version" BIGINT NOT NULL,
    "hlc" TEXT NOT NULL,

    CONSTRAINT "expense_vouchers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "recurring_expense_templates" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "category_id" UUID NOT NULL,
    "label" TEXT NOT NULL,
    "amount_paisa" BIGINT NOT NULL,
    "frequency" "recurrence_frequency" NOT NULL,
    "day_of_month" SMALLINT NOT NULL DEFAULT 1,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "last_generated_period" DATE,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "deleted_at" TIMESTAMPTZ(6),

    CONSTRAINT "recurring_expense_templates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "expense_attachments" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "voucher_id" UUID NOT NULL,
    "file_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "expense_attachments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "monthly_finance_summaries" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "period" DATE NOT NULL,
    "fees_billed_paisa" BIGINT NOT NULL,
    "fees_collected_paisa" BIGINT NOT NULL,
    "fees_outstanding_paisa" BIGINT NOT NULL,
    "expense_total_paisa" BIGINT NOT NULL,
    "expense_by_category" JSONB NOT NULL DEFAULT '{}',
    "net_paisa" BIGINT NOT NULL,
    "computed_at" TIMESTAMPTZ(6) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "monthly_finance_summaries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "fee_structures" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "class_id" UUID,
    "batch_id" UUID,
    "effective_from" DATE NOT NULL,
    "superseded_by" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "row_version" BIGINT NOT NULL,
    "hlc" TEXT NOT NULL,
    "deleted_at" TIMESTAMPTZ(6),

    CONSTRAINT "fee_structures_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "fee_structure_items" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "fee_structure_id" UUID NOT NULL,
    "item_type" "fee_item_type" NOT NULL,
    "label" TEXT NOT NULL,
    "amount_paisa" BIGINT NOT NULL,
    "recurrence" "fee_recurrence" NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "row_version" BIGINT NOT NULL,
    "hlc" TEXT NOT NULL,
    "deleted_at" TIMESTAMPTZ(6),

    CONSTRAINT "fee_structure_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "student_fee_assignments" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "enrollment_id" UUID NOT NULL,
    "fee_structure_id" UUID NOT NULL,
    "notes" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "row_version" BIGINT NOT NULL,
    "hlc" TEXT NOT NULL,
    "deleted_at" TIMESTAMPTZ(6),

    CONSTRAINT "student_fee_assignments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "student_discounts" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "student_id" UUID NOT NULL,
    "kind" "discount_kind" NOT NULL,
    "percent_bp" INTEGER,
    "amount_paisa" BIGINT,
    "applies_to" "fee_item_type",
    "reason" "discount_reason" NOT NULL,
    "reason_note" TEXT,
    "approved_by" UUID NOT NULL,
    "effective_from" DATE NOT NULL,
    "effective_to" DATE,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "row_version" BIGINT NOT NULL,
    "hlc" TEXT NOT NULL,
    "deleted_at" TIMESTAMPTZ(6),

    CONSTRAINT "student_discounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "late_fee_rules" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "class_id" UUID,
    "grace_days" SMALLINT NOT NULL DEFAULT 0,
    "kind" "late_fee_kind" NOT NULL,
    "amount_paisa" BIGINT,
    "percent_bp" INTEGER,
    "cap_paisa" BIGINT,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "row_version" BIGINT NOT NULL,
    "hlc" TEXT NOT NULL,
    "deleted_at" TIMESTAMPTZ(6),

    CONSTRAINT "late_fee_rules_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "fee_invoices" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "student_id" UUID NOT NULL,
    "enrollment_id" UUID NOT NULL,
    "invoice_no" TEXT NOT NULL,
    "period" DATE,
    "due_date" DATE NOT NULL,
    "gross_paisa" BIGINT NOT NULL,
    "discount_paisa" BIGINT NOT NULL DEFAULT 0,
    "fine_paisa" BIGINT NOT NULL DEFAULT 0,
    "net_paisa" BIGINT NOT NULL,
    "paid_paisa" BIGINT NOT NULL DEFAULT 0,
    "status" "fee_invoice_status" NOT NULL DEFAULT 'issued',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "row_version" BIGINT NOT NULL,
    "hlc" TEXT NOT NULL,

    CONSTRAINT "fee_invoices_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "fee_invoice_items" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "invoice_id" UUID NOT NULL,
    "line_type" "invoice_line_type" NOT NULL,
    "label" TEXT NOT NULL,
    "amount_paisa" BIGINT NOT NULL,
    "structure_item_id" UUID,
    "discount_id" UUID,
    "late_fee_rule_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "row_version" BIGINT NOT NULL,
    "hlc" TEXT NOT NULL,

    CONSTRAINT "fee_invoice_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "fee_payments" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "student_id" UUID NOT NULL,
    "intended_invoice_id" UUID,
    "amount_paisa" BIGINT NOT NULL,
    "method" "payment_method" NOT NULL,
    "method_ref" TEXT,
    "status" "payment_status" NOT NULL DEFAULT 'confirmed',
    "receipt_no" TEXT,
    "provisional_receipt_no" TEXT,
    "collected_at" TIMESTAMPTZ(6) NOT NULL,
    "recorded_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "device_id" UUID,
    "held_reason" TEXT,
    "held_resolved_by" UUID,
    "held_resolved_at" TIMESTAMPTZ(6),
    "notes" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "row_version" BIGINT NOT NULL,
    "hlc" TEXT NOT NULL,

    CONSTRAINT "fee_payments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payment_allocations" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "payment_id" UUID NOT NULL,
    "invoice_id" UUID NOT NULL,
    "amount_paisa" BIGINT NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "row_version" BIGINT NOT NULL,
    "hlc" TEXT NOT NULL,

    CONSTRAINT "payment_allocations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payment_voids" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "payment_id" UUID NOT NULL,
    "reason" TEXT NOT NULL,
    "approved_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "row_version" BIGINT NOT NULL,
    "hlc" TEXT NOT NULL,

    CONSTRAINT "payment_voids_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "number_sequences" (
    "institute_id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "prefix" TEXT NOT NULL,
    "next_value" BIGINT NOT NULL DEFAULT 1,
    "pad_width" SMALLINT NOT NULL DEFAULT 6,

    CONSTRAINT "number_sequences_pkey" PRIMARY KEY ("institute_id","kind")
);

-- CreateTable
CREATE TABLE "late_fee_applications" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "invoice_id" UUID NOT NULL,
    "rule_id" UUID NOT NULL,
    "applied_on" DATE NOT NULL,
    "item_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "late_fee_applications_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "fee_follow_ups" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "student_id" UUID NOT NULL,
    "note" TEXT NOT NULL,
    "promised_on" DATE,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "fee_follow_ups_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "finance_periods" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "period" DATE NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'open',
    "closed_by" UUID,
    "closed_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "row_version" BIGINT NOT NULL,
    "hlc" TEXT NOT NULL,

    CONSTRAINT "finance_periods_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "outbox_events" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "event_type" TEXT NOT NULL,
    "entity_type" TEXT NOT NULL,
    "entity_id" UUID NOT NULL,
    "payload" JSONB NOT NULL,
    "dedupe_key" TEXT NOT NULL,
    "status" "outbox_status" NOT NULL DEFAULT 'pending',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_error" TEXT,
    "occurred_at" TIMESTAMPTZ(6) NOT NULL,
    "processed_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "outbox_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notifications" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "event_id" UUID,
    "channel" "notification_channel" NOT NULL,
    "template_key" TEXT NOT NULL,
    "locale" TEXT NOT NULL DEFAULT 'en',
    "recipient_kind" "recipient_kind" NOT NULL,
    "recipient_id" UUID NOT NULL,
    "recipient_user_id" UUID,
    "phone_e164" TEXT,
    "title" TEXT,
    "body" TEXT NOT NULL,
    "data" JSONB,
    "dedupe_key" TEXT NOT NULL,
    "status" "notification_status" NOT NULL DEFAULT 'queued',
    "skipped_reason" TEXT,
    "scheduled_for" TIMESTAMPTZ(6),
    "expires_at" TIMESTAMPTZ(6),
    "attempts" SMALLINT NOT NULL DEFAULT 0,
    "last_error_code" TEXT,
    "sms_segments" INTEGER,
    "cost_paisa" BIGINT,
    "sent_at" TIMESTAMPTZ(6),
    "delivered_at" TIMESTAMPTZ(6),
    "failed_at" TIMESTAMPTZ(6),
    "read_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "notifications_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notification_deliveries" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "notification_id" UUID NOT NULL,
    "attempt_no" INTEGER NOT NULL,
    "provider" TEXT NOT NULL,
    "provider_message_id" TEXT,
    "status" "delivery_status" NOT NULL,
    "error_code" TEXT,
    "error_message" TEXT,
    "segments" INTEGER,
    "cost_paisa" BIGINT,
    "requested_at" TIMESTAMPTZ(6) NOT NULL,
    "completed_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "notification_deliveries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notification_templates" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "template_key" TEXT NOT NULL,
    "channel" "notification_channel" NOT NULL,
    "locale" TEXT NOT NULL,
    "title" TEXT,
    "body" TEXT NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "deleted_at" TIMESTAMPTZ(6),

    CONSTRAINT "notification_templates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notification_preferences" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "recipient_kind" "recipient_kind" NOT NULL,
    "recipient_id" UUID NOT NULL,
    "channel" "notification_channel" NOT NULL,
    "category" TEXT NOT NULL DEFAULT 'all',
    "opted_out" BOOLEAN NOT NULL DEFAULT false,
    "muted_until" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "notification_preferences_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "push_subscriptions" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "device_id" UUID,
    "endpoint" TEXT NOT NULL,
    "p256dh" TEXT NOT NULL,
    "auth" TEXT NOT NULL,
    "user_agent" TEXT,
    "last_success_at" TIMESTAMPTZ(6),
    "expired_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "push_subscriptions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "institute_sms_settings" (
    "institute_id" UUID NOT NULL,
    "provider" TEXT NOT NULL DEFAULT 'eocean',
    "sender_id" TEXT,
    "default_locale" TEXT NOT NULL DEFAULT 'en',
    "monthly_quota_segments" INTEGER NOT NULL DEFAULT 3000,
    "daily_cap_segments" INTEGER NOT NULL DEFAULT 500,
    "balance_paisa" BIGINT NOT NULL DEFAULT 0,
    "rate_paisa_per_segment" BIGINT NOT NULL,
    "low_balance_threshold_paisa" BIGINT NOT NULL DEFAULT 50000,
    "quiet_hours_start" SMALLINT NOT NULL DEFAULT 21,
    "quiet_hours_end" SMALLINT NOT NULL DEFAULT 8,
    "credentials_encrypted" BYTEA,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "institute_sms_settings_pkey" PRIMARY KEY ("institute_id")
);

-- CreateTable
CREATE TABLE "sms_usage_counters" (
    "institute_id" UUID NOT NULL,
    "month" CHAR(7) NOT NULL,
    "segments_sent" INTEGER NOT NULL DEFAULT 0,
    "cost_paisa" BIGINT NOT NULL DEFAULT 0,

    CONSTRAINT "sms_usage_counters_pkey" PRIMARY KEY ("institute_id","month")
);

-- CreateTable
CREATE TABLE "job_runs" (
    "id" UUID NOT NULL,
    "job_key" TEXT NOT NULL,
    "institute_id" UUID,
    "period_key" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "started_at" TIMESTAMPTZ(6),
    "finished_at" TIMESTAMPTZ(6),
    "stats" JSONB,
    "error" TEXT,

    CONSTRAINT "job_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "institutes" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "status" "institute_status" NOT NULL DEFAULT 'active',
    "database_url_override" TEXT,
    "academy_group_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "deleted_at" TIMESTAMPTZ(6),

    CONSTRAINT "institutes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "academy_groups" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "owner_user_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "academy_groups_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "institute_settings" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "timezone" TEXT NOT NULL DEFAULT 'Asia/Karachi',
    "locale" TEXT NOT NULL DEFAULT 'en',
    "currency" CHAR(3) NOT NULL DEFAULT 'PKR',
    "academic_year_start_month" SMALLINT NOT NULL DEFAULT 4,
    "billing_day" SMALLINT NOT NULL DEFAULT 1,
    "fee_due_day" SMALLINT NOT NULL DEFAULT 10,
    "proration" TEXT NOT NULL DEFAULT 'none',
    "fee_reminder_stages" SMALLINT[] DEFAULT ARRAY[-3, 0, 3, 7, 14]::SMALLINT[],
    "attendance_backdate_limit_days" SMALLINT NOT NULL DEFAULT 3,
    "ai_enabled" BOOLEAN NOT NULL DEFAULT true,
    "ai_select_model" TEXT,
    "ai_monthly_generation_limit" INTEGER NOT NULL DEFAULT 300,
    "ai_monthly_cost_ceiling_usd_micros" BIGINT NOT NULL DEFAULT 25000000,
    "receipt_footer" TEXT,
    "logo_file_id" UUID,
    "extras" JSONB NOT NULL DEFAULT '{}',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "row_version" BIGINT NOT NULL,
    "hlc" TEXT NOT NULL,

    CONSTRAINT "institute_settings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "users" (
    "id" UUID NOT NULL,
    "institute_id" UUID,
    "role" "user_role" NOT NULL,
    "email" CITEXT NOT NULL,
    "phone" TEXT,
    "password_hash" TEXT NOT NULL,
    "must_change_password" BOOLEAN NOT NULL DEFAULT false,
    "full_name" TEXT NOT NULL,
    "status" "user_status" NOT NULL DEFAULT 'active',
    "last_login_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "deleted_at" TIMESTAMPTZ(6),

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sessions" (
    "id" UUID NOT NULL,
    "institute_id" UUID,
    "user_id" UUID NOT NULL,
    "refresh_token_hash" TEXT NOT NULL,
    "previous_token_hash" TEXT,
    "previous_valid_until" TIMESTAMPTZ(6),
    "rotation_count" INTEGER NOT NULL DEFAULT 0,
    "device_id" UUID,
    "ip" INET,
    "user_agent" TEXT,
    "platform" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_used_at" TIMESTAMPTZ(6),
    "absolute_expires_at" TIMESTAMPTZ(6) NOT NULL,
    "revoked_at" TIMESTAMPTZ(6),
    "revoke_reason" TEXT,

    CONSTRAINT "sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "login_history" (
    "id" UUID NOT NULL,
    "institute_id" UUID,
    "user_id" UUID,
    "identifier" TEXT NOT NULL,
    "event" "login_event" NOT NULL,
    "session_id" UUID,
    "device_id" UUID,
    "ip" INET,
    "user_agent" TEXT,
    "occurred_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "login_history_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "impersonation_sessions" (
    "id" UUID NOT NULL,
    "super_admin_id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "reason" TEXT NOT NULL,
    "started_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(6) NOT NULL,
    "ended_at" TIMESTAMPTZ(6),

    CONSTRAINT "impersonation_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "files" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "bucket" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "original_name" TEXT NOT NULL,
    "mime_type" TEXT NOT NULL,
    "size_bytes" BIGINT NOT NULL,
    "sha256" TEXT,
    "status" "file_status" NOT NULL DEFAULT 'pending',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "files_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "client_flags" (
    "id" UUID NOT NULL,
    "institute_id" UUID,
    "kill_switch" TEXT NOT NULL DEFAULT 'none',
    "message" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "updated_by" UUID,

    CONSTRAINT "client_flags_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "students" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "admission_no" TEXT,
    "full_name" TEXT NOT NULL,
    "father_name" TEXT,
    "gender" "gender" NOT NULL,
    "date_of_birth" DATE,
    "cnic_enc" TEXT,
    "b_form_enc" TEXT,
    "cnic_hash" TEXT,
    "address" TEXT,
    "city" TEXT,
    "photo_file_id" UUID,
    "admission_date" DATE NOT NULL DEFAULT CURRENT_DATE,
    "status" "student_status" NOT NULL DEFAULT 'active',
    "emergency_phone_enc" TEXT,
    "emergency_notes" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "row_version" BIGINT NOT NULL,
    "hlc" TEXT NOT NULL,
    "field_hlc" JSONB NOT NULL DEFAULT '{}',
    "deleted_at" TIMESTAMPTZ(6),

    CONSTRAINT "students_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "guardians" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "student_id" UUID NOT NULL,
    "full_name" TEXT NOT NULL,
    "relationship" "guardian_relationship" NOT NULL,
    "cnic_enc" TEXT,
    "cnic_hash" TEXT,
    "occupation" TEXT,
    "is_primary" BOOLEAN NOT NULL DEFAULT false,
    "is_emergency_contact" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "row_version" BIGINT NOT NULL,
    "hlc" TEXT NOT NULL,
    "field_hlc" JSONB NOT NULL DEFAULT '{}',
    "deleted_at" TIMESTAMPTZ(6),

    CONSTRAINT "guardians_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "student_phones" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "student_id" UUID NOT NULL,
    "guardian_id" UUID,
    "phone_enc" TEXT NOT NULL,
    "phone_hash" TEXT NOT NULL,
    "phone_last4" CHAR(4) NOT NULL,
    "label" TEXT,
    "is_primary" BOOLEAN NOT NULL DEFAULT false,
    "sms_enabled" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "row_version" BIGINT NOT NULL,
    "hlc" TEXT NOT NULL,
    "field_hlc" JSONB NOT NULL DEFAULT '{}',
    "deleted_at" TIMESTAMPTZ(6),

    CONSTRAINT "student_phones_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "enrollments" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "student_id" UUID NOT NULL,
    "class_id" UUID NOT NULL,
    "section_id" UUID NOT NULL,
    "batch_id" UUID NOT NULL,
    "roll_no" TEXT,
    "status" "enrollment_status" NOT NULL DEFAULT 'active',
    "enrolled_on" DATE NOT NULL DEFAULT CURRENT_DATE,
    "ended_on" DATE,
    "end_reason" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "row_version" BIGINT NOT NULL,
    "hlc" TEXT NOT NULL,
    "field_hlc" JSONB NOT NULL DEFAULT '{}',
    "deleted_at" TIMESTAMPTZ(6),

    CONSTRAINT "enrollments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "student_subjects" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "enrollment_id" UUID NOT NULL,
    "subject_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "row_version" BIGINT NOT NULL,
    "hlc" TEXT NOT NULL,
    "deleted_at" TIMESTAMPTZ(6),

    CONSTRAINT "student_subjects_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "student_notes" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "student_id" UUID NOT NULL,
    "body" TEXT NOT NULL,
    "is_pinned" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "deleted_at" TIMESTAMPTZ(6),

    CONSTRAINT "student_notes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "student_documents" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "student_id" UUID NOT NULL,
    "file_id" UUID NOT NULL,
    "kind" "document_kind" NOT NULL,
    "title" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "deleted_at" TIMESTAMPTZ(6),

    CONSTRAINT "student_documents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sync_devices" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "device_code" TEXT NOT NULL,
    "platform" TEXT,
    "client_build" TEXT,
    "client_schema_version" INTEGER NOT NULL DEFAULT 1,
    "last_mutation_id" BIGINT NOT NULL DEFAULT 0,
    "last_seen_at" TIMESTAMPTZ(6),
    "revoked_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sync_devices_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sync_mutations" (
    "device_id" UUID NOT NULL,
    "mutation_id" BIGINT NOT NULL,
    "institute_id" UUID NOT NULL,
    "type" TEXT NOT NULL,
    "op_schema" INTEGER NOT NULL,
    "args" JSONB NOT NULL,
    "hlc" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "result" JSONB,
    "applied_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sync_mutations_pkey" PRIMARY KEY ("device_id","mutation_id")
);

-- CreateTable
CREATE TABLE "sync_conflicts" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "table_name" TEXT NOT NULL,
    "entity_id" UUID NOT NULL,
    "field" TEXT,
    "losing_value" JSONB,
    "losing_hlc" TEXT NOT NULL,
    "winning_hlc" TEXT NOT NULL,
    "losing_mutation_device_id" UUID,
    "losing_mutation_id" BIGINT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolved_at" TIMESTAMPTZ(6),
    "resolved_by" UUID,

    CONSTRAINT "sync_conflicts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sync_dead_letters" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "device_id" UUID NOT NULL,
    "mutation" JSONB NOT NULL,
    "error_code" TEXT NOT NULL,
    "parked_entity_ids" UUID[],
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "replayed_at" TIMESTAMPTZ(6),
    "replayed_by" UUID,

    CONSTRAINT "sync_dead_letters_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sync_scope_versions" (
    "user_id" UUID NOT NULL,
    "scope_version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "sync_scope_versions_pkey" PRIMARY KEY ("user_id")
);

-- CreateTable
CREATE TABLE "institute_sync_counters" (
    "institute_id" UUID NOT NULL,
    "last_version" BIGINT NOT NULL DEFAULT 0,
    "epoch" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "institute_sync_counters_pkey" PRIMARY KEY ("institute_id")
);

-- CreateTable
CREATE TABLE "teachers" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "user_id" UUID,
    "employee_no" TEXT,
    "full_name" TEXT NOT NULL,
    "gender" "gender" NOT NULL,
    "cnic_enc" TEXT,
    "cnic_hash" TEXT,
    "phone_e164" TEXT,
    "address" TEXT,
    "photo_file_id" UUID,
    "joining_date" DATE NOT NULL,
    "experience_years" SMALLINT,
    "monthly_salary_paisa" BIGINT NOT NULL DEFAULT 0,
    "employment_status" "employment_status" NOT NULL DEFAULT 'active',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "row_version" BIGINT NOT NULL,
    "hlc" TEXT NOT NULL,
    "field_hlc" JSONB NOT NULL DEFAULT '{}',
    "deleted_at" TIMESTAMPTZ(6),

    CONSTRAINT "teachers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "teacher_qualifications" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "teacher_id" UUID NOT NULL,
    "degree" TEXT NOT NULL,
    "institution" TEXT,
    "year_completed" SMALLINT,
    "grade" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "deleted_at" TIMESTAMPTZ(6),

    CONSTRAINT "teacher_qualifications_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "teacher_documents" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "teacher_id" UUID NOT NULL,
    "file_id" UUID NOT NULL,
    "kind" "document_kind" NOT NULL,
    "title" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "deleted_at" TIMESTAMPTZ(6),

    CONSTRAINT "teacher_documents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "teacher_performance_notes" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "teacher_id" UUID NOT NULL,
    "body" TEXT NOT NULL,
    "rating" SMALLINT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "deleted_at" TIMESTAMPTZ(6),

    CONSTRAINT "teacher_performance_notes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "teacher_salary_revisions" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "teacher_id" UUID NOT NULL,
    "effective_from" DATE NOT NULL,
    "monthly_salary_paisa" BIGINT NOT NULL,
    "reason" TEXT,
    "approved_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "teacher_salary_revisions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "salary_payslips" (
    "id" UUID NOT NULL,
    "institute_id" UUID NOT NULL,
    "teacher_id" UUID NOT NULL,
    "period" DATE NOT NULL,
    "gross_paisa" BIGINT NOT NULL,
    "allowances_paisa" BIGINT NOT NULL DEFAULT 0,
    "deductions_paisa" BIGINT NOT NULL DEFAULT 0,
    "net_paisa" BIGINT NOT NULL,
    "status" "payslip_status" NOT NULL DEFAULT 'draft',
    "paid_at" TIMESTAMPTZ(6),
    "expense_voucher_id" UUID,
    "pdf_file_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "row_version" BIGINT NOT NULL,
    "hlc" TEXT NOT NULL,

    CONSTRAINT "salary_payslips_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "idx_academic_sessions_institute_id_row_version" ON "academic_sessions"("institute_id", "row_version");

-- CreateIndex
CREATE INDEX "idx_batches_institute_id_academic_session_id" ON "batches"("institute_id", "academic_session_id");

-- CreateIndex
CREATE INDEX "idx_batches_institute_id_row_version" ON "batches"("institute_id", "row_version");

-- CreateIndex
CREATE INDEX "idx_classes_institute_id_row_version" ON "classes"("institute_id", "row_version");

-- CreateIndex
CREATE INDEX "idx_sections_institute_id_row_version" ON "sections"("institute_id", "row_version");

-- CreateIndex
CREATE UNIQUE INDEX "uq_sections_id_class_id" ON "sections"("id", "class_id");

-- CreateIndex
CREATE INDEX "idx_subjects_institute_id_row_version" ON "subjects"("institute_id", "row_version");

-- CreateIndex
CREATE INDEX "idx_teacher_assignments_institute_id_teacher_id" ON "teacher_assignments"("institute_id", "teacher_id");

-- CreateIndex
CREATE INDEX "idx_teacher_assignments_group" ON "teacher_assignments"("institute_id", "class_id", "section_id", "batch_id");

-- CreateIndex
CREATE INDEX "idx_teacher_assignments_institute_id_row_version" ON "teacher_assignments"("institute_id", "row_version");

-- CreateIndex
CREATE INDEX "idx_class_schedules_institute_id_teacher_id" ON "class_schedules"("institute_id", "teacher_id");

-- CreateIndex
CREATE INDEX "idx_class_schedules_institute_id_row_version" ON "class_schedules"("institute_id", "row_version");

-- CreateIndex
CREATE INDEX "idx_ai_generations_institute_id_created_at" ON "ai_generations"("institute_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "idx_announcements_institute_id_status_publish_at" ON "announcements"("institute_id", "status", "publish_at");

-- CreateIndex
CREATE INDEX "idx_announcements_institute_id_row_version" ON "announcements"("institute_id", "row_version");

-- CreateIndex
CREATE INDEX "idx_announcement_targets_announcement_id" ON "announcement_targets"("announcement_id");

-- CreateIndex
CREATE INDEX "idx_announcement_targets_institute_id_row_version" ON "announcement_targets"("institute_id", "row_version");

-- CreateIndex
CREATE INDEX "idx_questions_bank" ON "questions"("institute_id", "subject_id", "topic_id", "difficulty", "question_type");

-- CreateIndex
CREATE INDEX "idx_questions_institute_id_created_by" ON "questions"("institute_id", "created_by");

-- CreateIndex
CREATE UNIQUE INDEX "uq_question_options_question_id_sort_order" ON "question_options"("question_id", "sort_order");

-- CreateIndex
CREATE INDEX "idx_papers_institute_id_subject_id_class_id" ON "papers"("institute_id", "subject_id", "class_id");

-- CreateIndex
CREATE UNIQUE INDEX "uq_paper_questions_paper_id_question_id" ON "paper_questions"("paper_id", "question_id");

-- CreateIndex
CREATE UNIQUE INDEX "uq_paper_questions_paper_id_sort_order" ON "paper_questions"("paper_id", "sort_order");

-- CreateIndex
CREATE INDEX "idx_grading_schemes_institute_id_row_version" ON "grading_schemes"("institute_id", "row_version");

-- CreateIndex
CREATE INDEX "idx_grading_scheme_bands_institute_id_row_version" ON "grading_scheme_bands"("institute_id", "row_version");

-- CreateIndex
CREATE UNIQUE INDEX "uq_grading_scheme_bands_scheme_min" ON "grading_scheme_bands"("grading_scheme_id", "min_percent_bp");

-- CreateIndex
CREATE INDEX "idx_test_sessions_institute_id_academic_session_id" ON "test_sessions"("institute_id", "academic_session_id", "start_date");

-- CreateIndex
CREATE INDEX "idx_test_sessions_institute_id_row_version" ON "test_sessions"("institute_id", "row_version");

-- CreateIndex
CREATE INDEX "idx_tests_institute_id_test_date" ON "tests"("institute_id", "test_date");

-- CreateIndex
CREATE INDEX "idx_tests_institute_id_row_version" ON "tests"("institute_id", "row_version");

-- CreateIndex
CREATE INDEX "idx_mark_entries_test_id" ON "mark_entries"("test_id");

-- CreateIndex
CREATE INDEX "idx_mark_entries_institute_id_student_id" ON "mark_entries"("institute_id", "student_id");

-- CreateIndex
CREATE INDEX "idx_mark_entries_institute_id_row_version" ON "mark_entries"("institute_id", "row_version");

-- CreateIndex
CREATE UNIQUE INDEX "uq_mark_entries_test_session_id_student_id_subject_id" ON "mark_entries"("test_session_id", "student_id", "subject_id");

-- CreateIndex
CREATE INDEX "idx_report_cards_institute_id_student_id" ON "report_cards"("institute_id", "student_id");

-- CreateIndex
CREATE UNIQUE INDEX "uq_report_cards_test_session_id_student_id" ON "report_cards"("test_session_id", "student_id");

-- CreateIndex
CREATE INDEX "idx_attendance_sheets_institute_id_attendance_date" ON "attendance_sheets"("institute_id", "attendance_date");

-- CreateIndex
CREATE INDEX "idx_attendance_sheets_institute_id_row_version" ON "attendance_sheets"("institute_id", "row_version");

-- CreateIndex
CREATE INDEX "idx_attendance_entries_institute_id_student_id" ON "attendance_entries"("institute_id", "student_id");

-- CreateIndex
CREATE INDEX "idx_attendance_entries_institute_id_row_version" ON "attendance_entries"("institute_id", "row_version");

-- CreateIndex
CREATE INDEX "idx_audit_logs_institute_id_occurred_at" ON "audit_logs"("institute_id", "occurred_at" DESC);

-- CreateIndex
CREATE INDEX "idx_audit_logs_entity" ON "audit_logs"("institute_id", "entity_type", "entity_id", "occurred_at" DESC);

-- CreateIndex
CREATE INDEX "idx_expense_categories_institute_id_row_version" ON "expense_categories"("institute_id", "row_version");

-- CreateIndex
CREATE INDEX "idx_expense_vouchers_institute_id_expense_date" ON "expense_vouchers"("institute_id", "expense_date");

-- CreateIndex
CREATE INDEX "idx_expense_vouchers_institute_id_category_id_expense_date" ON "expense_vouchers"("institute_id", "category_id", "expense_date");

-- CreateIndex
CREATE INDEX "idx_expense_vouchers_institute_id_row_version" ON "expense_vouchers"("institute_id", "row_version");

-- CreateIndex
CREATE INDEX "idx_expense_attachments_voucher_id" ON "expense_attachments"("voucher_id");

-- CreateIndex
CREATE UNIQUE INDEX "uq_monthly_finance_summaries_institute_id_period" ON "monthly_finance_summaries"("institute_id", "period");

-- CreateIndex
CREATE INDEX "idx_fee_structures_institute_id_class_id" ON "fee_structures"("institute_id", "class_id");

-- CreateIndex
CREATE INDEX "idx_fee_structures_institute_id_row_version" ON "fee_structures"("institute_id", "row_version");

-- CreateIndex
CREATE INDEX "idx_fee_structure_items_fee_structure_id" ON "fee_structure_items"("fee_structure_id");

-- CreateIndex
CREATE INDEX "idx_fee_structure_items_institute_id_row_version" ON "fee_structure_items"("institute_id", "row_version");

-- CreateIndex
CREATE INDEX "idx_student_fee_assignments_institute_id_row_version" ON "student_fee_assignments"("institute_id", "row_version");

-- CreateIndex
CREATE INDEX "idx_student_discounts_institute_id_student_id" ON "student_discounts"("institute_id", "student_id");

-- CreateIndex
CREATE INDEX "idx_student_discounts_institute_id_row_version" ON "student_discounts"("institute_id", "row_version");

-- CreateIndex
CREATE INDEX "idx_late_fee_rules_institute_id_row_version" ON "late_fee_rules"("institute_id", "row_version");

-- CreateIndex
CREATE INDEX "idx_fee_invoices_institute_id_status_due_date" ON "fee_invoices"("institute_id", "status", "due_date");

-- CreateIndex
CREATE INDEX "idx_fee_invoices_institute_id_student_id" ON "fee_invoices"("institute_id", "student_id");

-- CreateIndex
CREATE INDEX "idx_fee_invoices_institute_id_row_version" ON "fee_invoices"("institute_id", "row_version");

-- CreateIndex
CREATE UNIQUE INDEX "uq_fee_invoices_institute_id_invoice_no" ON "fee_invoices"("institute_id", "invoice_no");

-- CreateIndex
CREATE INDEX "idx_fee_invoice_items_invoice_id" ON "fee_invoice_items"("invoice_id");

-- CreateIndex
CREATE INDEX "idx_fee_invoice_items_institute_id_row_version" ON "fee_invoice_items"("institute_id", "row_version");

-- CreateIndex
CREATE INDEX "idx_fee_payments_institute_id_student_id_recorded_at" ON "fee_payments"("institute_id", "student_id", "recorded_at" DESC);

-- CreateIndex
CREATE INDEX "idx_fee_payments_institute_id_recorded_at" ON "fee_payments"("institute_id", "recorded_at");

-- CreateIndex
CREATE INDEX "idx_fee_payments_institute_id_row_version" ON "fee_payments"("institute_id", "row_version");

-- CreateIndex
CREATE INDEX "idx_payment_allocations_invoice_id" ON "payment_allocations"("invoice_id");

-- CreateIndex
CREATE INDEX "idx_payment_allocations_institute_id_row_version" ON "payment_allocations"("institute_id", "row_version");

-- CreateIndex
CREATE UNIQUE INDEX "uq_payment_allocations_payment_id_invoice_id" ON "payment_allocations"("payment_id", "invoice_id");

-- CreateIndex
CREATE UNIQUE INDEX "uq_payment_voids_payment_id" ON "payment_voids"("payment_id");

-- CreateIndex
CREATE INDEX "idx_payment_voids_institute_id_row_version" ON "payment_voids"("institute_id", "row_version");

-- CreateIndex
CREATE UNIQUE INDEX "uq_late_fee_applications_invoice_id_rule_id_applied_on" ON "late_fee_applications"("invoice_id", "rule_id", "applied_on");

-- CreateIndex
CREATE INDEX "idx_fee_follow_ups_institute_id_student_id" ON "fee_follow_ups"("institute_id", "student_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "idx_finance_periods_institute_id_row_version" ON "finance_periods"("institute_id", "row_version");

-- CreateIndex
CREATE UNIQUE INDEX "uq_finance_periods_institute_id_period" ON "finance_periods"("institute_id", "period");

-- CreateIndex
CREATE UNIQUE INDEX "uq_outbox_events_institute_id_dedupe_key" ON "outbox_events"("institute_id", "dedupe_key");

-- CreateIndex
CREATE UNIQUE INDEX "uq_notifications_institute_id_dedupe_key" ON "notifications"("institute_id", "dedupe_key");

-- CreateIndex
CREATE UNIQUE INDEX "uq_notification_deliveries_notification_id_attempt_no" ON "notification_deliveries"("notification_id", "attempt_no");

-- CreateIndex
CREATE UNIQUE INDEX "uq_notification_preferences" ON "notification_preferences"("institute_id", "recipient_kind", "recipient_id", "channel", "category");

-- CreateIndex
CREATE UNIQUE INDEX "uq_push_subscriptions_endpoint" ON "push_subscriptions"("endpoint");

-- CreateIndex
CREATE INDEX "idx_push_subscriptions_institute_id_user_id" ON "push_subscriptions"("institute_id", "user_id");

-- CreateIndex
CREATE UNIQUE INDEX "uq_job_runs_job_key_institute_id_period_key" ON "job_runs"("job_key", "institute_id", "period_key");

-- CreateIndex
CREATE UNIQUE INDEX "uq_institute_settings_institute_id" ON "institute_settings"("institute_id");

-- CreateIndex
CREATE INDEX "idx_institute_settings_institute_id_row_version" ON "institute_settings"("institute_id", "row_version");

-- CreateIndex
CREATE INDEX "idx_users_institute_id_role" ON "users"("institute_id", "role");

-- CreateIndex
CREATE UNIQUE INDEX "uq_sessions_refresh_token_hash" ON "sessions"("refresh_token_hash");

-- CreateIndex
CREATE INDEX "idx_sessions_user_id_last_used_at" ON "sessions"("user_id", "last_used_at" DESC);

-- CreateIndex
CREATE INDEX "idx_login_history_user_id_occurred_at" ON "login_history"("user_id", "occurred_at" DESC);

-- CreateIndex
CREATE INDEX "idx_login_history_institute_id_occurred_at" ON "login_history"("institute_id", "occurred_at" DESC);

-- CreateIndex
CREATE INDEX "idx_impersonation_sessions_super_admin_id_started_at" ON "impersonation_sessions"("super_admin_id", "started_at" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "uq_files_bucket_path" ON "files"("bucket", "path");

-- CreateIndex
CREATE INDEX "idx_students_institute_id_status_full_name" ON "students"("institute_id", "status", "full_name");

-- CreateIndex
CREATE INDEX "idx_students_institute_id_row_version" ON "students"("institute_id", "row_version");

-- CreateIndex
CREATE INDEX "idx_guardians_institute_id_student_id" ON "guardians"("institute_id", "student_id");

-- CreateIndex
CREATE INDEX "idx_guardians_institute_id_row_version" ON "guardians"("institute_id", "row_version");

-- CreateIndex
CREATE INDEX "idx_student_phones_institute_id_phone_hash" ON "student_phones"("institute_id", "phone_hash");

-- CreateIndex
CREATE INDEX "idx_student_phones_student_id" ON "student_phones"("student_id");

-- CreateIndex
CREATE INDEX "idx_student_phones_institute_id_row_version" ON "student_phones"("institute_id", "row_version");

-- CreateIndex
CREATE INDEX "idx_enrollments_group" ON "enrollments"("institute_id", "class_id", "section_id", "batch_id", "status");

-- CreateIndex
CREATE INDEX "idx_enrollments_student_id" ON "enrollments"("student_id");

-- CreateIndex
CREATE INDEX "idx_enrollments_institute_id_row_version" ON "enrollments"("institute_id", "row_version");

-- CreateIndex
CREATE INDEX "idx_student_subjects_institute_id_subject_id" ON "student_subjects"("institute_id", "subject_id");

-- CreateIndex
CREATE INDEX "idx_student_subjects_institute_id_row_version" ON "student_subjects"("institute_id", "row_version");

-- CreateIndex
CREATE INDEX "idx_student_notes_student_id_created_at" ON "student_notes"("student_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "idx_student_documents_student_id" ON "student_documents"("student_id");

-- CreateIndex
CREATE INDEX "idx_sync_devices_institute_id_last_seen_at" ON "sync_devices"("institute_id", "last_seen_at");

-- CreateIndex
CREATE UNIQUE INDEX "uq_sync_devices_institute_id_device_code" ON "sync_devices"("institute_id", "device_code");

-- CreateIndex
CREATE INDEX "idx_sync_mutations_institute_id_applied_at" ON "sync_mutations"("institute_id", "applied_at" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "uq_teachers_user_id" ON "teachers"("user_id");

-- CreateIndex
CREATE INDEX "idx_teachers_institute_id_status" ON "teachers"("institute_id", "employment_status");

-- CreateIndex
CREATE INDEX "idx_teachers_institute_id_row_version" ON "teachers"("institute_id", "row_version");

-- CreateIndex
CREATE INDEX "idx_teacher_qualifications_teacher_id" ON "teacher_qualifications"("teacher_id");

-- CreateIndex
CREATE INDEX "idx_teacher_documents_teacher_id" ON "teacher_documents"("teacher_id");

-- CreateIndex
CREATE INDEX "idx_teacher_performance_notes_teacher_id_created_at" ON "teacher_performance_notes"("teacher_id", "created_at" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "uq_teacher_salary_revisions_teacher_id_effective_from" ON "teacher_salary_revisions"("teacher_id", "effective_from");

-- CreateIndex
CREATE INDEX "idx_salary_payslips_institute_id_period" ON "salary_payslips"("institute_id", "period");

-- CreateIndex
CREATE INDEX "idx_salary_payslips_institute_id_row_version" ON "salary_payslips"("institute_id", "row_version");

-- CreateIndex
CREATE UNIQUE INDEX "uq_salary_payslips_teacher_id_period" ON "salary_payslips"("teacher_id", "period");

-- AddForeignKey
ALTER TABLE "academic_sessions" ADD CONSTRAINT "academic_sessions_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "batches" ADD CONSTRAINT "batches_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "batches" ADD CONSTRAINT "batches_academic_session_id_fkey" FOREIGN KEY ("academic_session_id") REFERENCES "academic_sessions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "classes" ADD CONSTRAINT "classes_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sections" ADD CONSTRAINT "sections_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sections" ADD CONSTRAINT "sections_class_id_fkey" FOREIGN KEY ("class_id") REFERENCES "classes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "subjects" ADD CONSTRAINT "subjects_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "teacher_assignments" ADD CONSTRAINT "teacher_assignments_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "teacher_assignments" ADD CONSTRAINT "teacher_assignments_teacher_id_fkey" FOREIGN KEY ("teacher_id") REFERENCES "teachers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "teacher_assignments" ADD CONSTRAINT "teacher_assignments_subject_id_fkey" FOREIGN KEY ("subject_id") REFERENCES "subjects"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "teacher_assignments" ADD CONSTRAINT "teacher_assignments_class_id_fkey" FOREIGN KEY ("class_id") REFERENCES "classes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "teacher_assignments" ADD CONSTRAINT "fk_teacher_assignments_section_class" FOREIGN KEY ("section_id", "class_id") REFERENCES "sections"("id", "class_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "teacher_assignments" ADD CONSTRAINT "teacher_assignments_batch_id_fkey" FOREIGN KEY ("batch_id") REFERENCES "batches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "class_schedules" ADD CONSTRAINT "class_schedules_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "class_schedules" ADD CONSTRAINT "class_schedules_class_id_fkey" FOREIGN KEY ("class_id") REFERENCES "classes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "class_schedules" ADD CONSTRAINT "fk_class_schedules_section_class" FOREIGN KEY ("section_id", "class_id") REFERENCES "sections"("id", "class_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "class_schedules" ADD CONSTRAINT "class_schedules_batch_id_fkey" FOREIGN KEY ("batch_id") REFERENCES "batches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "class_schedules" ADD CONSTRAINT "class_schedules_subject_id_fkey" FOREIGN KEY ("subject_id") REFERENCES "subjects"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "class_schedules" ADD CONSTRAINT "class_schedules_teacher_id_fkey" FOREIGN KEY ("teacher_id") REFERENCES "teachers"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_generations" ADD CONSTRAINT "ai_generations_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_generations" ADD CONSTRAINT "ai_generations_requested_by_fkey" FOREIGN KEY ("requested_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_generations" ADD CONSTRAINT "ai_generations_subject_id_fkey" FOREIGN KEY ("subject_id") REFERENCES "subjects"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_generations" ADD CONSTRAINT "ai_generations_class_id_fkey" FOREIGN KEY ("class_id") REFERENCES "classes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_generations" ADD CONSTRAINT "ai_generations_test_session_id_fkey" FOREIGN KEY ("test_session_id") REFERENCES "test_sessions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_question_drafts" ADD CONSTRAINT "ai_question_drafts_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_question_drafts" ADD CONSTRAINT "ai_question_drafts_generation_id_fkey" FOREIGN KEY ("generation_id") REFERENCES "ai_generations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_question_drafts" ADD CONSTRAINT "ai_question_drafts_subject_id_fkey" FOREIGN KEY ("subject_id") REFERENCES "subjects"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_question_drafts" ADD CONSTRAINT "ai_question_drafts_topic_id_fkey" FOREIGN KEY ("topic_id") REFERENCES "topics"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_question_drafts" ADD CONSTRAINT "ai_question_drafts_similar_question_id_fkey" FOREIGN KEY ("similar_question_id") REFERENCES "questions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_question_drafts" ADD CONSTRAINT "ai_question_drafts_approved_question_id_fkey" FOREIGN KEY ("approved_question_id") REFERENCES "questions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_usage_monthly" ADD CONSTRAINT "ai_usage_monthly_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "announcements" ADD CONSTRAINT "announcements_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "announcement_targets" ADD CONSTRAINT "announcement_targets_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "announcement_targets" ADD CONSTRAINT "announcement_targets_announcement_id_fkey" FOREIGN KEY ("announcement_id") REFERENCES "announcements"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "announcement_targets" ADD CONSTRAINT "announcement_targets_class_id_fkey" FOREIGN KEY ("class_id") REFERENCES "classes"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "announcement_targets" ADD CONSTRAINT "announcement_targets_section_id_fkey" FOREIGN KEY ("section_id") REFERENCES "sections"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "announcement_targets" ADD CONSTRAINT "announcement_targets_batch_id_fkey" FOREIGN KEY ("batch_id") REFERENCES "batches"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "announcement_reads" ADD CONSTRAINT "announcement_reads_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "announcement_reads" ADD CONSTRAINT "announcement_reads_announcement_id_fkey" FOREIGN KEY ("announcement_id") REFERENCES "announcements"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "announcement_reads" ADD CONSTRAINT "announcement_reads_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "topics" ADD CONSTRAINT "topics_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "topics" ADD CONSTRAINT "topics_subject_id_fkey" FOREIGN KEY ("subject_id") REFERENCES "subjects"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "questions" ADD CONSTRAINT "questions_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "questions" ADD CONSTRAINT "questions_subject_id_fkey" FOREIGN KEY ("subject_id") REFERENCES "subjects"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "questions" ADD CONSTRAINT "questions_topic_id_fkey" FOREIGN KEY ("topic_id") REFERENCES "topics"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "question_options" ADD CONSTRAINT "question_options_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "question_options" ADD CONSTRAINT "question_options_question_id_fkey" FOREIGN KEY ("question_id") REFERENCES "questions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "papers" ADD CONSTRAINT "papers_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "papers" ADD CONSTRAINT "papers_subject_id_fkey" FOREIGN KEY ("subject_id") REFERENCES "subjects"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "papers" ADD CONSTRAINT "papers_pdf_file_id_fkey" FOREIGN KEY ("pdf_file_id") REFERENCES "files"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "papers" ADD CONSTRAINT "papers_answer_key_file_id_fkey" FOREIGN KEY ("answer_key_file_id") REFERENCES "files"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "paper_questions" ADD CONSTRAINT "paper_questions_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "paper_questions" ADD CONSTRAINT "paper_questions_paper_id_fkey" FOREIGN KEY ("paper_id") REFERENCES "papers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "paper_questions" ADD CONSTRAINT "paper_questions_question_id_fkey" FOREIGN KEY ("question_id") REFERENCES "questions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "grading_schemes" ADD CONSTRAINT "grading_schemes_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "grading_scheme_bands" ADD CONSTRAINT "grading_scheme_bands_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "grading_scheme_bands" ADD CONSTRAINT "grading_scheme_bands_grading_scheme_id_fkey" FOREIGN KEY ("grading_scheme_id") REFERENCES "grading_schemes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "test_sessions" ADD CONSTRAINT "test_sessions_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "test_sessions" ADD CONSTRAINT "test_sessions_academic_session_id_fkey" FOREIGN KEY ("academic_session_id") REFERENCES "academic_sessions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "test_sessions" ADD CONSTRAINT "test_sessions_grading_scheme_id_fkey" FOREIGN KEY ("grading_scheme_id") REFERENCES "grading_schemes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tests" ADD CONSTRAINT "tests_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tests" ADD CONSTRAINT "tests_test_session_id_fkey" FOREIGN KEY ("test_session_id") REFERENCES "test_sessions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tests" ADD CONSTRAINT "tests_subject_id_fkey" FOREIGN KEY ("subject_id") REFERENCES "subjects"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tests" ADD CONSTRAINT "tests_class_id_fkey" FOREIGN KEY ("class_id") REFERENCES "classes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tests" ADD CONSTRAINT "tests_section_id_fkey" FOREIGN KEY ("section_id") REFERENCES "sections"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tests" ADD CONSTRAINT "tests_batch_id_fkey" FOREIGN KEY ("batch_id") REFERENCES "batches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tests" ADD CONSTRAINT "tests_teacher_id_fkey" FOREIGN KEY ("teacher_id") REFERENCES "teachers"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tests" ADD CONSTRAINT "tests_paper_id_fkey" FOREIGN KEY ("paper_id") REFERENCES "papers"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "mark_entries" ADD CONSTRAINT "mark_entries_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "mark_entries" ADD CONSTRAINT "mark_entries_test_id_fkey" FOREIGN KEY ("test_id") REFERENCES "tests"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "mark_entries" ADD CONSTRAINT "mark_entries_test_session_id_fkey" FOREIGN KEY ("test_session_id") REFERENCES "test_sessions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "mark_entries" ADD CONSTRAINT "mark_entries_subject_id_fkey" FOREIGN KEY ("subject_id") REFERENCES "subjects"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "mark_entries" ADD CONSTRAINT "mark_entries_student_id_fkey" FOREIGN KEY ("student_id") REFERENCES "students"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "report_cards" ADD CONSTRAINT "report_cards_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "report_cards" ADD CONSTRAINT "report_cards_test_session_id_fkey" FOREIGN KEY ("test_session_id") REFERENCES "test_sessions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "report_cards" ADD CONSTRAINT "report_cards_student_id_fkey" FOREIGN KEY ("student_id") REFERENCES "students"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "report_cards" ADD CONSTRAINT "report_cards_enrollment_id_fkey" FOREIGN KEY ("enrollment_id") REFERENCES "enrollments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "report_cards" ADD CONSTRAINT "report_cards_pdf_file_id_fkey" FOREIGN KEY ("pdf_file_id") REFERENCES "files"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "attendance_sheets" ADD CONSTRAINT "attendance_sheets_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "attendance_sheets" ADD CONSTRAINT "attendance_sheets_class_id_fkey" FOREIGN KEY ("class_id") REFERENCES "classes"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "attendance_sheets" ADD CONSTRAINT "attendance_sheets_section_id_fkey" FOREIGN KEY ("section_id") REFERENCES "sections"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "attendance_sheets" ADD CONSTRAINT "attendance_sheets_batch_id_fkey" FOREIGN KEY ("batch_id") REFERENCES "batches"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "attendance_entries" ADD CONSTRAINT "attendance_entries_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "attendance_entries" ADD CONSTRAINT "attendance_entries_sheet_id_fkey" FOREIGN KEY ("sheet_id") REFERENCES "attendance_sheets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "attendance_entries" ADD CONSTRAINT "attendance_entries_student_id_fkey" FOREIGN KEY ("student_id") REFERENCES "students"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "attendance_entries" ADD CONSTRAINT "attendance_entries_teacher_id_fkey" FOREIGN KEY ("teacher_id") REFERENCES "teachers"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "expense_categories" ADD CONSTRAINT "expense_categories_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "expense_vouchers" ADD CONSTRAINT "expense_vouchers_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "expense_vouchers" ADD CONSTRAINT "expense_vouchers_category_id_fkey" FOREIGN KEY ("category_id") REFERENCES "expense_categories"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "expense_vouchers" ADD CONSTRAINT "expense_vouchers_recurring_template_id_fkey" FOREIGN KEY ("recurring_template_id") REFERENCES "recurring_expense_templates"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "expense_vouchers" ADD CONSTRAINT "expense_vouchers_device_id_fkey" FOREIGN KEY ("device_id") REFERENCES "sync_devices"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "recurring_expense_templates" ADD CONSTRAINT "recurring_expense_templates_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "recurring_expense_templates" ADD CONSTRAINT "recurring_expense_templates_category_id_fkey" FOREIGN KEY ("category_id") REFERENCES "expense_categories"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "expense_attachments" ADD CONSTRAINT "expense_attachments_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "expense_attachments" ADD CONSTRAINT "expense_attachments_voucher_id_fkey" FOREIGN KEY ("voucher_id") REFERENCES "expense_vouchers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "expense_attachments" ADD CONSTRAINT "expense_attachments_file_id_fkey" FOREIGN KEY ("file_id") REFERENCES "files"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "monthly_finance_summaries" ADD CONSTRAINT "monthly_finance_summaries_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fee_structures" ADD CONSTRAINT "fee_structures_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fee_structures" ADD CONSTRAINT "fee_structures_class_id_fkey" FOREIGN KEY ("class_id") REFERENCES "classes"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fee_structures" ADD CONSTRAINT "fee_structures_batch_id_fkey" FOREIGN KEY ("batch_id") REFERENCES "batches"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fee_structures" ADD CONSTRAINT "fee_structures_superseded_by_fkey" FOREIGN KEY ("superseded_by") REFERENCES "fee_structures"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fee_structure_items" ADD CONSTRAINT "fee_structure_items_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fee_structure_items" ADD CONSTRAINT "fee_structure_items_fee_structure_id_fkey" FOREIGN KEY ("fee_structure_id") REFERENCES "fee_structures"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "student_fee_assignments" ADD CONSTRAINT "student_fee_assignments_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "student_fee_assignments" ADD CONSTRAINT "student_fee_assignments_enrollment_id_fkey" FOREIGN KEY ("enrollment_id") REFERENCES "enrollments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "student_fee_assignments" ADD CONSTRAINT "student_fee_assignments_fee_structure_id_fkey" FOREIGN KEY ("fee_structure_id") REFERENCES "fee_structures"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "student_discounts" ADD CONSTRAINT "student_discounts_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "student_discounts" ADD CONSTRAINT "student_discounts_student_id_fkey" FOREIGN KEY ("student_id") REFERENCES "students"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "late_fee_rules" ADD CONSTRAINT "late_fee_rules_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fee_invoices" ADD CONSTRAINT "fee_invoices_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fee_invoices" ADD CONSTRAINT "fee_invoices_student_id_fkey" FOREIGN KEY ("student_id") REFERENCES "students"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fee_invoices" ADD CONSTRAINT "fee_invoices_enrollment_id_fkey" FOREIGN KEY ("enrollment_id") REFERENCES "enrollments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fee_invoice_items" ADD CONSTRAINT "fee_invoice_items_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fee_invoice_items" ADD CONSTRAINT "fee_invoice_items_invoice_id_fkey" FOREIGN KEY ("invoice_id") REFERENCES "fee_invoices"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fee_invoice_items" ADD CONSTRAINT "fee_invoice_items_structure_item_id_fkey" FOREIGN KEY ("structure_item_id") REFERENCES "fee_structure_items"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fee_invoice_items" ADD CONSTRAINT "fee_invoice_items_discount_id_fkey" FOREIGN KEY ("discount_id") REFERENCES "student_discounts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fee_invoice_items" ADD CONSTRAINT "fee_invoice_items_late_fee_rule_id_fkey" FOREIGN KEY ("late_fee_rule_id") REFERENCES "late_fee_rules"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fee_payments" ADD CONSTRAINT "fee_payments_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fee_payments" ADD CONSTRAINT "fee_payments_student_id_fkey" FOREIGN KEY ("student_id") REFERENCES "students"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fee_payments" ADD CONSTRAINT "fee_payments_intended_invoice_id_fkey" FOREIGN KEY ("intended_invoice_id") REFERENCES "fee_invoices"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fee_payments" ADD CONSTRAINT "fee_payments_device_id_fkey" FOREIGN KEY ("device_id") REFERENCES "sync_devices"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_allocations" ADD CONSTRAINT "payment_allocations_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_allocations" ADD CONSTRAINT "payment_allocations_payment_id_fkey" FOREIGN KEY ("payment_id") REFERENCES "fee_payments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_allocations" ADD CONSTRAINT "payment_allocations_invoice_id_fkey" FOREIGN KEY ("invoice_id") REFERENCES "fee_invoices"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_voids" ADD CONSTRAINT "payment_voids_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_voids" ADD CONSTRAINT "payment_voids_payment_id_fkey" FOREIGN KEY ("payment_id") REFERENCES "fee_payments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "number_sequences" ADD CONSTRAINT "number_sequences_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "late_fee_applications" ADD CONSTRAINT "late_fee_applications_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "late_fee_applications" ADD CONSTRAINT "late_fee_applications_invoice_id_fkey" FOREIGN KEY ("invoice_id") REFERENCES "fee_invoices"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "late_fee_applications" ADD CONSTRAINT "late_fee_applications_rule_id_fkey" FOREIGN KEY ("rule_id") REFERENCES "late_fee_rules"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "late_fee_applications" ADD CONSTRAINT "late_fee_applications_item_id_fkey" FOREIGN KEY ("item_id") REFERENCES "fee_invoice_items"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fee_follow_ups" ADD CONSTRAINT "fee_follow_ups_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fee_follow_ups" ADD CONSTRAINT "fee_follow_ups_student_id_fkey" FOREIGN KEY ("student_id") REFERENCES "students"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "finance_periods" ADD CONSTRAINT "finance_periods_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "outbox_events" ADD CONSTRAINT "outbox_events_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_event_id_fkey" FOREIGN KEY ("event_id") REFERENCES "outbox_events"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_recipient_user_id_fkey" FOREIGN KEY ("recipient_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notification_deliveries" ADD CONSTRAINT "notification_deliveries_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notification_deliveries" ADD CONSTRAINT "notification_deliveries_notification_id_fkey" FOREIGN KEY ("notification_id") REFERENCES "notifications"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notification_templates" ADD CONSTRAINT "notification_templates_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notification_preferences" ADD CONSTRAINT "notification_preferences_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "push_subscriptions" ADD CONSTRAINT "push_subscriptions_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "push_subscriptions" ADD CONSTRAINT "push_subscriptions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "push_subscriptions" ADD CONSTRAINT "push_subscriptions_device_id_fkey" FOREIGN KEY ("device_id") REFERENCES "sync_devices"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "institute_sms_settings" ADD CONSTRAINT "institute_sms_settings_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sms_usage_counters" ADD CONSTRAINT "sms_usage_counters_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "job_runs" ADD CONSTRAINT "job_runs_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "institutes" ADD CONSTRAINT "institutes_academy_group_id_fkey" FOREIGN KEY ("academy_group_id") REFERENCES "academy_groups"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "academy_groups" ADD CONSTRAINT "academy_groups_owner_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "institute_settings" ADD CONSTRAINT "institute_settings_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "institute_settings" ADD CONSTRAINT "institute_settings_logo_file_id_fkey" FOREIGN KEY ("logo_file_id") REFERENCES "files"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "users" ADD CONSTRAINT "users_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_device_id_fkey" FOREIGN KEY ("device_id") REFERENCES "sync_devices"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "impersonation_sessions" ADD CONSTRAINT "impersonation_sessions_super_admin_id_fkey" FOREIGN KEY ("super_admin_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "impersonation_sessions" ADD CONSTRAINT "impersonation_sessions_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "files" ADD CONSTRAINT "files_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "client_flags" ADD CONSTRAINT "client_flags_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "students" ADD CONSTRAINT "students_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "students" ADD CONSTRAINT "students_photo_file_id_fkey" FOREIGN KEY ("photo_file_id") REFERENCES "files"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "guardians" ADD CONSTRAINT "guardians_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "guardians" ADD CONSTRAINT "guardians_student_id_fkey" FOREIGN KEY ("student_id") REFERENCES "students"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "student_phones" ADD CONSTRAINT "student_phones_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "student_phones" ADD CONSTRAINT "student_phones_student_id_fkey" FOREIGN KEY ("student_id") REFERENCES "students"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "student_phones" ADD CONSTRAINT "student_phones_guardian_id_fkey" FOREIGN KEY ("guardian_id") REFERENCES "guardians"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "enrollments" ADD CONSTRAINT "enrollments_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "enrollments" ADD CONSTRAINT "enrollments_student_id_fkey" FOREIGN KEY ("student_id") REFERENCES "students"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "enrollments" ADD CONSTRAINT "enrollments_class_id_fkey" FOREIGN KEY ("class_id") REFERENCES "classes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "enrollments" ADD CONSTRAINT "fk_enrollments_section_class" FOREIGN KEY ("section_id", "class_id") REFERENCES "sections"("id", "class_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "enrollments" ADD CONSTRAINT "enrollments_batch_id_fkey" FOREIGN KEY ("batch_id") REFERENCES "batches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "student_subjects" ADD CONSTRAINT "student_subjects_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "student_subjects" ADD CONSTRAINT "student_subjects_enrollment_id_fkey" FOREIGN KEY ("enrollment_id") REFERENCES "enrollments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "student_subjects" ADD CONSTRAINT "student_subjects_subject_id_fkey" FOREIGN KEY ("subject_id") REFERENCES "subjects"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "student_notes" ADD CONSTRAINT "student_notes_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "student_notes" ADD CONSTRAINT "student_notes_student_id_fkey" FOREIGN KEY ("student_id") REFERENCES "students"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "student_documents" ADD CONSTRAINT "student_documents_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "student_documents" ADD CONSTRAINT "student_documents_student_id_fkey" FOREIGN KEY ("student_id") REFERENCES "students"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "student_documents" ADD CONSTRAINT "student_documents_file_id_fkey" FOREIGN KEY ("file_id") REFERENCES "files"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sync_devices" ADD CONSTRAINT "sync_devices_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sync_mutations" ADD CONSTRAINT "sync_mutations_device_id_fkey" FOREIGN KEY ("device_id") REFERENCES "sync_devices"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sync_scope_versions" ADD CONSTRAINT "sync_scope_versions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "institute_sync_counters" ADD CONSTRAINT "institute_sync_counters_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "teachers" ADD CONSTRAINT "teachers_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "teachers" ADD CONSTRAINT "teachers_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "teachers" ADD CONSTRAINT "teachers_photo_file_id_fkey" FOREIGN KEY ("photo_file_id") REFERENCES "files"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "teacher_qualifications" ADD CONSTRAINT "teacher_qualifications_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "teacher_qualifications" ADD CONSTRAINT "teacher_qualifications_teacher_id_fkey" FOREIGN KEY ("teacher_id") REFERENCES "teachers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "teacher_documents" ADD CONSTRAINT "teacher_documents_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "teacher_documents" ADD CONSTRAINT "teacher_documents_teacher_id_fkey" FOREIGN KEY ("teacher_id") REFERENCES "teachers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "teacher_documents" ADD CONSTRAINT "teacher_documents_file_id_fkey" FOREIGN KEY ("file_id") REFERENCES "files"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "teacher_performance_notes" ADD CONSTRAINT "teacher_performance_notes_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "teacher_performance_notes" ADD CONSTRAINT "teacher_performance_notes_teacher_id_fkey" FOREIGN KEY ("teacher_id") REFERENCES "teachers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "teacher_salary_revisions" ADD CONSTRAINT "teacher_salary_revisions_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "teacher_salary_revisions" ADD CONSTRAINT "teacher_salary_revisions_teacher_id_fkey" FOREIGN KEY ("teacher_id") REFERENCES "teachers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "salary_payslips" ADD CONSTRAINT "salary_payslips_institute_id_fkey" FOREIGN KEY ("institute_id") REFERENCES "institutes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "salary_payslips" ADD CONSTRAINT "salary_payslips_teacher_id_fkey" FOREIGN KEY ("teacher_id") REFERENCES "teachers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "salary_payslips" ADD CONSTRAINT "salary_payslips_expense_voucher_id_fkey" FOREIGN KEY ("expense_voucher_id") REFERENCES "expense_vouchers"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "salary_payslips" ADD CONSTRAINT "salary_payslips_pdf_file_id_fkey" FOREIGN KEY ("pdf_file_id") REFERENCES "files"("id") ON DELETE SET NULL ON UPDATE CASCADE;
-- ============================================================================
-- Hand-written physical artifacts (02 §15.3, §16.3) — appended after the
-- Prisma-generated DDL.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. timerange — range type over TIME for the class_schedules EXCLUDE
--    constraints (no built-in range type exists for time).
-- ----------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'timerange') THEN
    CREATE TYPE timerange AS RANGE (subtype = time);
  END IF;
END
$$;

-- ----------------------------------------------------------------------------
-- 2. CHECK constraints (02 per-table listings; not expressible in PSL)
-- ----------------------------------------------------------------------------
ALTER TABLE "users" ADD CONSTRAINT "chk_users_super_admin_tenant"
  CHECK ((role = 'super_admin') = (institute_id IS NULL));

ALTER TABLE "institute_settings" ADD CONSTRAINT "chk_institute_settings_academic_year_start_month"
  CHECK (academic_year_start_month BETWEEN 1 AND 12);
ALTER TABLE "institute_settings" ADD CONSTRAINT "chk_institute_settings_billing_day"
  CHECK (billing_day BETWEEN 1 AND 28);
ALTER TABLE "institute_settings" ADD CONSTRAINT "chk_institute_settings_fee_due_day"
  CHECK (fee_due_day BETWEEN 1 AND 28);
ALTER TABLE "institute_settings" ADD CONSTRAINT "chk_institute_settings_proration"
  CHECK (proration IN ('none', 'half', 'daily'));

ALTER TABLE "audit_logs" ADD CONSTRAINT "chk_audit_logs_source"
  CHECK (source IN ('online', 'sync'));

ALTER TABLE "academic_sessions" ADD CONSTRAINT "chk_academic_sessions_range"
  CHECK (start_date < end_date);

ALTER TABLE "sections" ADD CONSTRAINT "chk_sections_capacity"
  CHECK (capacity > 0);

ALTER TABLE "class_schedules" ADD CONSTRAINT "chk_class_schedules_day_of_week"
  CHECK (day_of_week BETWEEN 1 AND 7);
ALTER TABLE "class_schedules" ADD CONSTRAINT "chk_class_schedules_time_range"
  CHECK (start_time < end_time);

ALTER TABLE "attendance_sheets" ADD CONSTRAINT "chk_attendance_sheets_scope"
  CHECK (
    (sheet_type = 'student' AND class_id IS NOT NULL AND section_id IS NOT NULL AND batch_id IS NOT NULL)
    OR (sheet_type = 'teacher' AND class_id IS NULL AND section_id IS NULL AND batch_id IS NULL)
  );

ALTER TABLE "attendance_entries" ADD CONSTRAINT "chk_attendance_entries_subject"
  CHECK ((student_id IS NULL) <> (teacher_id IS NULL));
ALTER TABLE "attendance_entries" ADD CONSTRAINT "chk_attendance_entries_approval_status"
  CHECK (approval_status IS NULL OR approval_status IN ('pending', 'approved', 'rejected'));

ALTER TABLE "fee_structure_items" ADD CONSTRAINT "chk_fee_structure_items_amount"
  CHECK (amount_paisa >= 0);

ALTER TABLE "student_discounts" ADD CONSTRAINT "chk_student_discounts_value"
  CHECK (((kind = 'percent') = (percent_bp IS NOT NULL)) AND ((kind = 'fixed') = (amount_paisa IS NOT NULL)));
ALTER TABLE "student_discounts" ADD CONSTRAINT "chk_student_discounts_percent_bp"
  CHECK (percent_bp IS NULL OR percent_bp BETWEEN 0 AND 10000);

ALTER TABLE "late_fee_rules" ADD CONSTRAINT "chk_late_fee_rules_value"
  CHECK (((kind = 'percent') = (percent_bp IS NOT NULL)) AND ((kind <> 'percent') = (amount_paisa IS NOT NULL)));

ALTER TABLE "fee_invoices" ADD CONSTRAINT "chk_fee_invoices_net"
  CHECK (net_paisa = gross_paisa - discount_paisa + fine_paisa);

ALTER TABLE "fee_payments" ADD CONSTRAINT "chk_fee_payments_amount"
  CHECK (amount_paisa > 0);

ALTER TABLE "payment_allocations" ADD CONSTRAINT "chk_payment_allocations_amount"
  CHECK (amount_paisa > 0);

ALTER TABLE "finance_periods" ADD CONSTRAINT "chk_finance_periods_status"
  CHECK (status IN ('open', 'closed'));

ALTER TABLE "expense_vouchers" ADD CONSTRAINT "chk_expense_vouchers_amount"
  CHECK (amount_paisa > 0);

ALTER TABLE "recurring_expense_templates" ADD CONSTRAINT "chk_recurring_expense_templates_day_of_month"
  CHECK (day_of_month BETWEEN 1 AND 28);

ALTER TABLE "teacher_performance_notes" ADD CONSTRAINT "chk_teacher_performance_notes_rating"
  CHECK (rating IS NULL OR rating BETWEEN 1 AND 5);

ALTER TABLE "teacher_salary_revisions" ADD CONSTRAINT "chk_teacher_salary_revisions_salary"
  CHECK (monthly_salary_paisa >= 0);

ALTER TABLE "salary_payslips" ADD CONSTRAINT "chk_salary_payslips_net"
  CHECK (net_paisa = gross_paisa + allowances_paisa - deductions_paisa);

ALTER TABLE "grading_scheme_bands" ADD CONSTRAINT "chk_grading_scheme_bands_range"
  CHECK (min_percent_bp <= max_percent_bp AND min_percent_bp >= 0 AND max_percent_bp <= 10000);

ALTER TABLE "tests" ADD CONSTRAINT "chk_tests_total_marks"
  CHECK (total_marks > 0);

ALTER TABLE "mark_entries" ADD CONSTRAINT "chk_mark_entries_absent"
  CHECK (is_absent = (obtained_marks IS NULL));
ALTER TABLE "mark_entries" ADD CONSTRAINT "chk_mark_entries_marks"
  CHECK (obtained_marks IS NULL OR obtained_marks >= 0);

ALTER TABLE "questions" ADD CONSTRAINT "chk_questions_tf_answer"
  CHECK ((question_type = 'true_false') = (correct_boolean IS NOT NULL));

-- 02 §8: "scope columns NULL unless target_type requires them", physicalized:
-- class → class_id; section → class_id + section_id; batch → batch_id;
-- audience types (all_students/teachers/parents) → no scope columns.
ALTER TABLE "announcement_targets" ADD CONSTRAINT "chk_announcement_targets_scope"
  CHECK (
    (target_type IN ('all_students', 'teachers', 'parents')
      AND class_id IS NULL AND section_id IS NULL AND batch_id IS NULL)
    OR (target_type = 'class' AND class_id IS NOT NULL AND section_id IS NULL AND batch_id IS NULL)
    OR (target_type = 'section' AND class_id IS NOT NULL AND section_id IS NOT NULL AND batch_id IS NULL)
    OR (target_type = 'batch' AND batch_id IS NOT NULL AND class_id IS NULL AND section_id IS NULL)
  );

ALTER TABLE "ai_generations" ADD CONSTRAINT "chk_ai_generations_mode"
  CHECK (mode IN ('select', 'draft'));
ALTER TABLE "ai_generations" ADD CONSTRAINT "chk_ai_generations_channel"
  CHECK (channel IN ('interactive', 'batch'));
ALTER TABLE "ai_generations" ADD CONSTRAINT "chk_ai_generations_status"
  CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'fell_back'));

ALTER TABLE "ai_question_drafts" ADD CONSTRAINT "chk_ai_question_drafts_status"
  CHECK (status IN ('pending', 'approved', 'rejected'));

ALTER TABLE "job_runs" ADD CONSTRAINT "chk_job_runs_status"
  CHECK (status IN ('running', 'succeeded', 'failed'));

ALTER TABLE "client_flags" ADD CONSTRAINT "chk_client_flags_kill_switch"
  CHECK (kill_switch IN ('none', 'pause-sync', 'freeze-writes', 'disable-offline'));

ALTER TABLE "sync_mutations" ADD CONSTRAINT "chk_sync_mutations_status"
  CHECK (status IN ('applied', 'skipped', 'held', 'rejected'));

-- ----------------------------------------------------------------------------
-- 3. Partial unique / partial / expression / GIN / BRIN indexes
--    (live-row uniqueness per ADR-6; not expressible in PSL)
-- ----------------------------------------------------------------------------
CREATE UNIQUE INDEX "uq_institutes_slug" ON "institutes" (slug) WHERE deleted_at IS NULL;

CREATE UNIQUE INDEX "uq_users_email" ON "users" (email) WHERE deleted_at IS NULL;

CREATE INDEX "idx_files_pending" ON "files" (created_at) WHERE status = 'pending';

-- one kill-switch row per scope; the NULL institute_id (global) row is unique too
CREATE UNIQUE INDEX "uq_client_flags_scope" ON "client_flags" (institute_id) NULLS NOT DISTINCT;

CREATE UNIQUE INDEX "uq_academic_sessions_institute_id_name" ON "academic_sessions" (institute_id, name)
  WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX "uq_academic_sessions_current" ON "academic_sessions" (institute_id)
  WHERE is_current AND deleted_at IS NULL;

CREATE UNIQUE INDEX "uq_batches_institute_id_name" ON "batches" (institute_id, name)
  WHERE deleted_at IS NULL;

CREATE UNIQUE INDEX "uq_classes_institute_id_name" ON "classes" (institute_id, name)
  WHERE deleted_at IS NULL;

CREATE UNIQUE INDEX "uq_sections_class_id_name" ON "sections" (class_id, name)
  WHERE deleted_at IS NULL;

CREATE UNIQUE INDEX "uq_subjects_institute_id_code" ON "subjects" (institute_id, code)
  WHERE deleted_at IS NULL;

CREATE UNIQUE INDEX "uq_teacher_assignments_scope"
  ON "teacher_assignments" (teacher_id, subject_id, class_id, section_id, batch_id)
  WHERE deleted_at IS NULL;

CREATE UNIQUE INDEX "uq_students_institute_id_admission_no" ON "students" (institute_id, admission_no)
  WHERE admission_no IS NOT NULL AND deleted_at IS NULL;
CREATE UNIQUE INDEX "uq_students_institute_id_cnic_hash" ON "students" (institute_id, cnic_hash)
  WHERE cnic_hash IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX "idx_students_full_name_trgm" ON "students" USING gin (full_name gin_trgm_ops);
CREATE INDEX "idx_students_institute_id_dob_month"
  ON "students" (institute_id, (EXTRACT(MONTH FROM date_of_birth)));

CREATE UNIQUE INDEX "uq_guardians_student_primary" ON "guardians" (student_id)
  WHERE is_primary AND deleted_at IS NULL;

CREATE UNIQUE INDEX "uq_student_phones_student_primary" ON "student_phones" (student_id)
  WHERE is_primary AND deleted_at IS NULL;

CREATE UNIQUE INDEX "uq_enrollments_student_active" ON "enrollments" (student_id)
  WHERE status = 'active' AND deleted_at IS NULL;
CREATE UNIQUE INDEX "uq_enrollments_roll"
  ON "enrollments" (institute_id, class_id, section_id, batch_id, roll_no)
  WHERE roll_no IS NOT NULL AND deleted_at IS NULL;

CREATE UNIQUE INDEX "uq_student_subjects_enrollment_id_subject_id"
  ON "student_subjects" (enrollment_id, subject_id)
  WHERE deleted_at IS NULL;

CREATE UNIQUE INDEX "uq_teachers_institute_id_employee_no" ON "teachers" (institute_id, employee_no)
  WHERE employee_no IS NOT NULL AND deleted_at IS NULL;

-- 02 §5.2 fixes this constraint's shape (sync-decision §6); the doc's literal
-- name exceeds Postgres's 63-char identifier limit, so the stored name is the
-- symmetric short form (see uq_attendance_sheets_teacher_day).
CREATE UNIQUE INDEX "uq_attendance_sheets_student_day"
  ON "attendance_sheets" (institute_id, class_id, section_id, batch_id, attendance_date)
  WHERE sheet_type = 'student';
CREATE UNIQUE INDEX "uq_attendance_sheets_teacher_day"
  ON "attendance_sheets" (institute_id, attendance_date)
  WHERE sheet_type = 'teacher';

CREATE UNIQUE INDEX "uq_attendance_entries_sheet_id_student_id" ON "attendance_entries" (sheet_id, student_id)
  WHERE student_id IS NOT NULL;
CREATE UNIQUE INDEX "uq_attendance_entries_sheet_id_teacher_id" ON "attendance_entries" (sheet_id, teacher_id)
  WHERE teacher_id IS NOT NULL;

CREATE UNIQUE INDEX "uq_fee_structures_scope"
  ON "fee_structures" (institute_id, class_id, batch_id, effective_from)
  WHERE deleted_at IS NULL;

CREATE UNIQUE INDEX "uq_student_fee_assignments_enrollment" ON "student_fee_assignments" (enrollment_id)
  WHERE deleted_at IS NULL;

CREATE INDEX "idx_late_fee_rules_institute_id" ON "late_fee_rules" (institute_id) WHERE is_active;

CREATE UNIQUE INDEX "uq_fee_invoices_student_period" ON "fee_invoices" (student_id, period)
  WHERE period IS NOT NULL AND status <> 'cancelled';

CREATE UNIQUE INDEX "uq_fee_payments_institute_id_receipt_no" ON "fee_payments" (institute_id, receipt_no)
  WHERE receipt_no IS NOT NULL;
CREATE INDEX "idx_fee_payments_provisional" ON "fee_payments" (institute_id, provisional_receipt_no)
  WHERE provisional_receipt_no IS NOT NULL;
CREATE INDEX "idx_fee_payments_held" ON "fee_payments" (institute_id) WHERE status = 'held';

CREATE UNIQUE INDEX "uq_expense_categories_institute_id_name" ON "expense_categories" (institute_id, name)
  WHERE deleted_at IS NULL;

CREATE UNIQUE INDEX "uq_expense_vouchers_institute_id_voucher_no" ON "expense_vouchers" (institute_id, voucher_no)
  WHERE voucher_no IS NOT NULL;
CREATE INDEX "idx_expense_vouchers_recorded" ON "expense_vouchers" (institute_id) WHERE status = 'recorded';

CREATE INDEX "idx_recurring_expense_templates_institute_id" ON "recurring_expense_templates" (institute_id)
  WHERE is_active;

CREATE UNIQUE INDEX "uq_topics_subject_id_class_id_name" ON "topics" (subject_id, class_id, name)
  WHERE deleted_at IS NULL;

CREATE INDEX "idx_questions_stem_normalized_trgm" ON "questions" USING gin (stem_normalized gin_trgm_ops);

CREATE UNIQUE INDEX "uq_grading_schemes_default" ON "grading_schemes" (institute_id)
  WHERE is_default AND deleted_at IS NULL;

CREATE UNIQUE INDEX "uq_tests_session_subject_group"
  ON "tests" (test_session_id, subject_id, class_id, section_id, batch_id)
  WHERE deleted_at IS NULL;

CREATE INDEX "idx_outbox_events_pending" ON "outbox_events" (next_attempt_at) WHERE status = 'pending';

CREATE INDEX "idx_notifications_due" ON "notifications" (scheduled_for) WHERE status = 'queued';
CREATE INDEX "idx_notifications_bell" ON "notifications" (institute_id, recipient_user_id, created_at DESC)
  WHERE channel = 'in_app';

CREATE INDEX "idx_notification_deliveries_institute_id_provider_message_id"
  ON "notification_deliveries" (institute_id, provider_message_id)
  WHERE provider_message_id IS NOT NULL;

-- 02 §10's literal name exceeds the 63-char identifier limit; shortened.
CREATE UNIQUE INDEX "uq_notification_templates_key_channel_locale"
  ON "notification_templates" (institute_id, template_key, channel, locale)
  WHERE deleted_at IS NULL;

CREATE INDEX "idx_ai_question_drafts_institute_id_status" ON "ai_question_drafts" (institute_id, status)
  WHERE status = 'pending';

CREATE INDEX "idx_sync_mutations_status" ON "sync_mutations" (institute_id, status)
  WHERE status IN ('held', 'rejected');

CREATE INDEX "idx_sync_conflicts_institute_id_unresolved" ON "sync_conflicts" (institute_id, created_at DESC)
  WHERE resolved_at IS NULL;

CREATE INDEX "idx_sync_dead_letters_institute_id_created_at" ON "sync_dead_letters" (institute_id, created_at DESC)
  WHERE replayed_at IS NULL;

-- audit_logs: BRIN on occurred_at (partition deviation — see header comment)
CREATE INDEX "idx_audit_logs_occurred_at_brin" ON "audit_logs" USING brin (occurred_at);

-- ----------------------------------------------------------------------------
-- 4. EXCLUDE constraints (02 §3.7) — section-period overlap and teacher
--    double-booking are database-impossible, not just UI-checked.
-- ----------------------------------------------------------------------------
ALTER TABLE "class_schedules" ADD CONSTRAINT "excl_class_schedules_room_overlap"
  EXCLUDE USING gist (
    institute_id WITH =, class_id WITH =, section_id WITH =, batch_id WITH =,
    day_of_week WITH =, timerange(start_time, end_time) WITH &&
  ) WHERE (deleted_at IS NULL);

ALTER TABLE "class_schedules" ADD CONSTRAINT "excl_class_schedules_teacher_overlap"
  EXCLUDE USING gist (
    teacher_id WITH =, day_of_week WITH =, timerange(start_time, end_time) WITH &&
  ) WHERE (teacher_id IS NOT NULL AND deleted_at IS NULL);

-- ----------------------------------------------------------------------------
-- 5. Roles & grants (02 §1.3, 04 §4.1) — app_runtime is the non-BYPASSRLS
--    application role; app_migrator owns DDL. Roles are cluster-level, so
--    creation is guarded for shadow-database replays and resets.
-- ----------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_runtime') THEN
    CREATE ROLE app_runtime NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_migrator') THEN
    CREATE ROLE app_migrator NOLOGIN;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO app_runtime;
GRANT USAGE, CREATE ON SCHEMA public TO app_migrator;

GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO app_runtime;
GRANT ALL ON ALL TABLES IN SCHEMA public TO app_migrator;
-- future tables created by the migration role inherit the runtime grants
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_runtime;

-- Financial immutability at the grant level (02 §1.3): cash facts are
-- append-only; corrections are compensating rows, never DELETE/UPDATE.
REVOKE DELETE ON "fee_payments", "payment_voids", "expense_vouchers", "audit_logs" FROM app_runtime;
REVOKE UPDATE ON "fee_payments", "payment_voids", "expense_vouchers", "audit_logs" FROM app_runtime;

-- fee_payments: only resolution/metadata columns are updatable; amount/identity frozen
GRANT UPDATE (status, receipt_no, held_reason, held_resolved_by, held_resolved_at,
              updated_at, updated_by, version, row_version, hlc)
  ON "fee_payments" TO app_runtime;

-- expense_vouchers: approval/void metadata only (02 §7.2); amount/identity frozen
GRANT UPDATE (status, approved_by, approved_at, voided_at, voided_by, void_reason,
              updated_at, updated_by, version, row_version, hlc)
  ON "expense_vouchers" TO app_runtime;

-- ----------------------------------------------------------------------------
-- 6. Row-level security (02 §1.3 template) — identical policy pair on every
--    table carrying institute_id; FORCE so table owners are covered too.
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  t text;
BEGIN
  FOR t IN
    SELECT c.table_name
    FROM information_schema.columns c
    JOIN information_schema.tables tb
      ON tb.table_schema = c.table_schema AND tb.table_name = c.table_name
    WHERE c.table_schema = 'public'
      AND c.column_name = 'institute_id'
      AND tb.table_type = 'BASE TABLE'
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (institute_id = current_setting(''app.institute_id'', true)::uuid)',
      t);
    EXECUTE format(
      'CREATE POLICY platform_access ON %I USING (current_setting(''app.role'', true) = ''super_admin'')',
      t);
  END LOOP;
END
$$;

-- institutes: the tenant key IS the id column
ALTER TABLE "institutes" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "institutes" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "institutes"
  USING (id = current_setting('app.institute_id', true)::uuid);
CREATE POLICY platform_access ON "institutes"
  USING (current_setting('app.role', true) = 'super_admin');

-- academy_groups: platform-only surface (11 §8.6)
ALTER TABLE "academy_groups" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "academy_groups" FORCE ROW LEVEL SECURITY;
CREATE POLICY platform_access ON "academy_groups"
  USING (current_setting('app.role', true) = 'super_admin');

-- Cross-tenant job drain (02 §10, 09 §2.2): the notification pipeline and the
-- cron run-ledger honor app.role = 'platform_job'.
CREATE POLICY platform_job_access ON "outbox_events"
  USING (current_setting('app.role', true) = 'platform_job');
CREATE POLICY platform_job_access ON "notifications"
  USING (current_setting('app.role', true) = 'platform_job');
CREATE POLICY platform_job_access ON "notification_deliveries"
  USING (current_setting('app.role', true) = 'platform_job');
CREATE POLICY platform_job_access ON "job_runs"
  USING (current_setting('app.role', true) = 'platform_job');

-- sync_scope_versions carries no institute_id (user-keyed, 02 §11) — access
-- control stays at the grant + service layer; no RLS policy pair applies.

-- ----------------------------------------------------------------------------
-- 7. student_ledger_entries view (02 §6.9) — security_invoker so the querying
--    role's RLS applies to the underlying tables.
-- ----------------------------------------------------------------------------
CREATE VIEW student_ledger_entries WITH (security_invoker = true) AS
SELECT institute_id, student_id, id AS entry_id, 'invoice' AS entry_type,
       created_at AS occurred_at, net_paisa AS debit_paisa, 0::bigint AS credit_paisa, invoice_no AS ref
FROM fee_invoices WHERE status <> 'cancelled'
UNION ALL
SELECT institute_id, student_id, id, 'payment', recorded_at, 0::bigint, amount_paisa, receipt_no
FROM fee_payments WHERE status = 'confirmed';

GRANT SELECT ON student_ledger_entries TO app_runtime;
GRANT SELECT ON student_ledger_entries TO app_migrator;
