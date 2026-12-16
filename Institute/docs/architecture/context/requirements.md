# Institute-ERP — Full Requirements (Source of Truth)

A production-grade, multi-tenant Academy Management System. Built by/for a private academy owner (Pakistan context: CNIC/B-Form identifiers, SMS-first parent communication, PKR currency), but designed to serve multiple institutes.

## Tech stack (fixed)

- Next.js 16.2 App Router (see `nextjs16-brief.md` — NOT the Next.js from training data), TypeScript, Tailwind CSS v4, shadcn/ui
- PostgreSQL on Supabase (or Neon), Prisma ORM
- Auth.js (NextAuth v5), JWT + refresh tokens
- TanStack React Query, Zod
- Upstash Redis, Vercel deployment, GitHub Actions CI/CD
- **PWA, offline-first** (see below — this is a hard requirement, not an add-on)

## Domain model notes

- Students are enrolled in a **(class, section, batch)** triple. Class = grade level (e.g., 11th), Section = A/B/C, Batch = academic session/year label (e.g., "2026-27").
- Teachers teach assigned subjects to assigned class/section/batch groups.
- Students take monthly and custom tests.
- Parents receive fee reminders (SMS).
- The academy owner (Admin) has complete control of their institute. A Super Admin (the product owner) creates institutes and institute admins.

## Roles (RBAC)

1. **Super Admin** — creates/manages institutes and institute admins; platform-level control.
2. **Admin** (institute owner) — full control within their institute.
3. **Teacher** — portal user: own classes, attendance, tests, marks.
4. **Receptionist** (data-entry operator) — admissions, fee collection, attendance entry; limited destructive rights.

Design proper permission matrices per role. Permission-based route protection, not just role checks.

## Modules

### 1. Dashboard
Widgets: total students, active teachers, monthly income, monthly expenses, pending fees, fee-collection graph, expense graph, attendance summary, upcoming tests, upcoming birthdays, recent announcements, notifications, quick actions. Beautiful charts.

### 2. Student Management
Admission; student profile; guardian details; multiple phone numbers; emergency contact; CNIC/B-Form; address; DOB; gender; class/section; batch/session; subjects; enrollment history; active/inactive status; search; filter; export; notes.

### 3. Teacher Management
Profile; salary; subjects; assigned batches; qualification; joining date; experience; attendance; salary history; documents; performance notes.

### 4. Class Management
Academic session; classes; sections; batches; capacity; schedule.

### 5. Subject Management
Subject CRUD; subject code; assigned teacher; weekly schedule.

### 6. Attendance
Student attendance AND teacher attendance. Statuses: present, absent, late, leave, half-day. Reports, calendar view, monthly summary.
**Key UX rule:** attendance marking is exception-based — everyone defaults to present; the marker only marks absentees. Exactly ONE attendance record set per class-section per day.

### 7. Fee Management (highest priority)
Fee structures (monthly, admission, registration, exam fees); discount; scholarship; fine; late fee; partial payments; advance payments; outstanding balance; payment history; receipt generation/printing/PDF; fee reminders via SMS; automatic reminder before due date; automatic overdue reminder; payment status; monthly fee reports; collection reports; student ledger.

### 8. Expense Management
Categories: teacher salary, rent, electricity, gas, internet, water, cleaning, office supplies, maintenance, misc. Recurring expenses; attachments/invoices; monthly reports; expense charts.

### 9. Announcements
Create announcements targeted at: all students / specific class / specific batch / teachers / parents. SMS delivery, scheduling, expiry date.

### 10. Test Management (question bank & papers)
Question bank: MCQ, short, long, true/false; difficulty; subject; topic. Random paper generation; manual paper creation; **AI paper generation**; print paper; PDF export; answer key.

### 11. Test Sessions
Monthly test, mid-term, final, custom. Assign classes, subjects, teacher; dates; duration; marks; grading system.

### 12. Mark Sheet
Enter marks; grade calculation; percentage; rank/position; remarks; PDF; print; result history; student report card.

### 13. Reports
Student, attendance, fee, expense, teacher, revenue, profit/loss, admission, test reports; top students; defaulters. Export: PDF, Excel, CSV.

### 14. Notifications
Central system: in-app, SMS, push. Reminder scheduler, cron jobs, retry mechanism.

### 15. Teacher Portal
Teacher login; dashboard; own attendance; assigned classes/subjects; student lists; mark attendance; create tests; enter marks; announcements; profile; salary slips; notifications.

## Authentication requirements
Auth.js, JWT, refresh tokens, RBAC, permission-based routes, middleware/proxy protection, protected routes, audit logs, session management, login history.

## Database requirements
Production-level PostgreSQL: ER diagram, tables, relationships, indexes, constraints, naming conventions, normalization, soft deletes, audit tables, timestamps, UUID strategy. Prisma: schema structure, relations, enums, indexes, folder structure, migration strategy, seed strategy.

## Backend requirements
API routes; service layer; repository pattern; validation layer; error handling; logging; caching; transactions; rate limiting; file uploads; image storage; PDF generation.

## Frontend requirements
Folder structure; component architecture; reusable UI; forms + validation; state management; React Query; Server/Client Component split; layouts; theme; dark mode; responsive; accessibility. Professional dashboard UI: sidebar, top nav, cards, tables, dialogs, forms, charts, calendar, notifications, command palette, loading/empty/error states, skeletons.

## Security requirements
OWASP; CSRF; XSS; SQLi prevention; input validation; authn/authz; secure cookies; env vars; secrets management; rate limiting; audit logging; encryption; backups.

## Performance requirements
SSR, RSC, caching, pagination, infinite scrolling, image optimization, lazy loading, virtualization, DB optimization, indexes, Redis caching, CDN.

## Deployment requirements
Vercel; Supabase PostgreSQL (or Neon); Upstash Redis; GitHub Actions; CI/CD; monitoring; backups; logging.

## PWA / Offline-first (critical, verbatim intent)

- The whole app is a PWA with **complete offline operation** and extremely fast page loads.
- Every action is written **local-first** (device-local DB), then synced to the centralized Supabase Postgres when connectivity returns.
- **Multiple users may work offline concurrently** — the design must prevent/resolve concurrency conflicts (e.g., two receptionists collecting fees for the same student offline; attendance marked twice; receipt numbering).
- The system must be **update-friendly**: both feature updates and PWA/service-worker updates must roll out safely without breaking offline data or stranding stale clients.

## Scalability
Explain scaling: 50 → 500 → 5,000 → 50,000 students; multiple academy branches; multi-tenancy; eventual microservices migration path.

## Deliverables (ordering contract — 19 items)

1. High-level architecture
2. Complete feature breakdown
3. System architecture diagram (text)
4. Database schema design
5. ER diagram
6. Folder structure
7. API architecture
8. Authentication architecture
9. Notification architecture
10. AI architecture
11. Deployment architecture
12. Security architecture
13. UI architecture
14. Development roadmap (phases: objectives, features, duration, dependencies, deliverables, testing)
15. Suggested npm packages
16. Risks and mitigation
17. Future improvements
18. Best practices
19. Final implementation sequence

**No feature implementation code.** Schema definitions, folder trees, endpoint tables, type signatures, and small illustrative config snippets are acceptable design artifacts; application code is not.
