/**
 * Demo seed (02 §17.3) — one deterministic demo institute for local dev,
 * preview deployments and e2e CI.
 *
 * @faker-js/faker with a FIXED seed (42) so snapshots are stable. Idempotent
 * by delete-and-recreate of the demo institute (natural key: slug).
 */
import { faker } from '@faker-js/faker';
import {
  allocateNumber,
  blindIndex,
  createRowVersionAllocator,
  encryptPii,
  newId,
  nextHlc,
  normalizePhonePk,
  type Sql,
} from './lib';
import { provisionInstituteFromSeed } from './provision';
import { hashPassword } from './system';

const DEMO_SLUG = 'alfalah-academy';
const DEMO_NAME = 'Alfalah Academy';
const DEMO_TZ = 'Asia/Karachi';
const NOW = new Date('2026-07-26T09:00:00+05:00');
const AUD = { created_at: NOW, updated_at: NOW, version: 1 } as const;

// Deterministic Pakistani name pools (English transliteration).
const MALE_NAMES = [
  'Ahmed', 'Muhammad', 'Ali', 'Hassan', 'Hussain', 'Usman', 'Bilal', 'Hamza',
  'Abdullah', 'Zain', 'Fahad', 'Umar', 'Saad', 'Danish', 'Rehan', 'Shahzaib',
  'Taimoor', 'Waleed', 'Yasir', 'Zubair',
];
const FEMALE_NAMES = [
  'Ayesha', 'Fatima', 'Zainab', 'Maryam', 'Khadija', 'Amna', 'Hira', 'Iqra',
  'Mahnoor', 'Noor', 'Rabia', 'Sana', 'Sadia', 'Tayyaba', 'Uzma', 'Zara',
  'Bushra', 'Farah', 'Kinza', 'Laiba',
];
const LAST_NAMES = [
  'Khan', 'Malik', 'Butt', 'Sheikh', 'Chaudhry', 'Qureshi', 'Siddiqui', 'Awan',
  'Raja', 'Mirza', 'Baig', 'Ansari', 'Hashmi', 'Abbasi', 'Javed', 'Akhtar',
];
const CITIES = ['Lahore', 'Faisalabad', 'Gujranwala', 'Sialkot', 'Sheikhupura'];

function pkMobile(): string {
  const net = faker.helpers.arrayElement(['300', '301', '321', '333', '345', '308']);
  return `+92${net}${faker.string.numeric(7)}`;
}

function cnic13(): string {
  return `35202${faker.string.numeric(8)}`;
}

function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

interface PhoneCols {
  phone_enc: string;
  phone_hash: string;
  phone_last4: string;
}

function phoneCols(raw: string): PhoneCols {
  const e164 = normalizePhonePk(raw);
  return {
    phone_enc: encryptPii(e164),
    phone_hash: blindIndex(e164),
    phone_last4: e164.slice(-4),
  };
}

/** Delete the demo institute and every row keyed to it (idempotent re-runs). */
export async function deleteDemoInstitute(sql: Sql): Promise<void> {
  const found = await sql<{ id: string }[]>`
    SELECT id FROM institutes WHERE slug = ${DEMO_SLUG}
  `;
  const existing = found[0];
  if (!existing) return;

  await sql.begin(async (tx) => {
    // FK triggers off so deletion order is irrelevant (superuser-only, seed-only).
    await tx`SET LOCAL session_replication_role = 'replica'`;
    const tables = await tx<{ table_name: string }[]>`
      SELECT c.table_name
      FROM information_schema.columns c
      JOIN information_schema.tables t
        ON t.table_schema = c.table_schema AND t.table_name = c.table_name
      WHERE c.table_schema = 'public' AND c.column_name = 'institute_id'
        AND t.table_type = 'BASE TABLE'
    `;
    for (const { table_name } of tables) {
      await tx`DELETE FROM ${tx(table_name)} WHERE institute_id = ${existing.id}`;
    }
    await tx`DELETE FROM institutes WHERE id = ${existing.id}`;
  });
  console.log(`[seed:demo] removed previous demo institute (${existing.id})`);
}

export async function seedDemo(sql: Sql): Promise<void> {
  faker.seed(42);
  await deleteDemoInstitute(sql);

  const password = process.env.SEED_DEMO_PASSWORD ?? 'Demo!Pass123';
  const instituteId = newId();

  // Provisioning runs through the runtime service (02 §17.2 — one code path),
  // in its own transaction; demo data continues over postgres.js below,
  // allocating row_versions from where provisioning stopped.
  const { adminUserId, lastRowVersion } = await provisionInstituteFromSeed({
    instituteId,
    name: DEMO_NAME,
    slug: DEMO_SLUG,
    timezone: DEMO_TZ,
    adminEmail: 'admin@example.test',
    adminFullName: 'Imran Malik',
    adminPassword: password,
    adminMustChangePassword: false,
    now: NOW,
  });
  const rowVersions = createRowVersionAllocator(lastRowVersion);

  await sql.begin(async (tx) => {
    const audBy = { ...AUD, created_by: adminUserId, updated_by: adminUserId };
    const sync = () => ({ row_version: rowVersions.next(), hlc: nextHlc(NOW) });

    // -- staff users: 2 teachers + 1 receptionist ------------------------------
    const passwordHash = await hashPassword(password);
    const staff = [
      { email: 'khalid.mehmood@example.test', name: 'Khalid Mehmood', role: 'teacher' },
      { email: 'shazia.parveen@example.test', name: 'Shazia Parveen', role: 'teacher' },
      { email: 'reception@example.test', name: 'Naveed Aslam', role: 'receptionist' },
    ] as const;
    const staffIds = new Map<string, string>();
    for (const s of staff) {
      const id = newId();
      staffIds.set(s.email, id);
      await tx`
        INSERT INTO users ${tx({
          id,
          institute_id: instituteId,
          role: s.role,
          email: s.email,
          password_hash: passwordHash,
          must_change_password: false,
          full_name: s.name,
          status: 'active',
          ...audBy,
        })}
      `;
    }
    const receptionistId = staffIds.get('reception@example.test')!;

    // -- academic session + batch 2026-27 -------------------------------------
    const academicSessionId = newId();
    await tx`
      INSERT INTO academic_sessions ${tx({
        id: academicSessionId,
        institute_id: instituteId,
        name: '2026-27',
        start_date: '2026-04-01',
        end_date: '2027-03-31',
        is_current: true,
        ...audBy,
        ...sync(),
        deleted_at: null,
      })}
    `;
    const batchId = newId();
    await tx`
      INSERT INTO batches ${tx({
        id: batchId,
        institute_id: instituteId,
        academic_session_id: academicSessionId,
        name: '2026-27',
        status: 'active',
        ...audBy,
        ...sync(),
        deleted_at: null,
      })}
    `;

    // -- classes 9th/10th/11th with sections A/B -------------------------------
    const classDefs = [
      { name: '9th', levelOrder: 11, tuitionPaisa: 250000n, dobYear: 2011 },
      { name: '10th', levelOrder: 12, tuitionPaisa: 280000n, dobYear: 2010 },
      { name: '11th', levelOrder: 13, tuitionPaisa: 320000n, dobYear: 2009 },
    ];
    const classes: { id: string; name: string; tuitionPaisa: bigint; dobYear: number }[] = [];
    const sections: { id: string; classId: string; name: string }[] = [];
    for (const def of classDefs) {
      const classId = newId();
      classes.push({ id: classId, name: def.name, tuitionPaisa: def.tuitionPaisa, dobYear: def.dobYear });
      await tx`
        INSERT INTO classes ${tx({
          id: classId,
          institute_id: instituteId,
          name: def.name,
          level_order: def.levelOrder,
          ...audBy,
          ...sync(),
          deleted_at: null,
        })}
      `;
      for (const sectionName of ['A', 'B']) {
        const sectionId = newId();
        sections.push({ id: sectionId, classId, name: sectionName });
        await tx`
          INSERT INTO sections ${tx({
            id: sectionId,
            institute_id: instituteId,
            class_id: classId,
            name: sectionName,
            capacity: 40,
            ...audBy,
            ...sync(),
            deleted_at: null,
          })}
        `;
      }
    }

    // -- 6 subjects -------------------------------------------------------------
    const subjectDefs = [
      { name: 'Urdu', code: 'URD' },
      { name: 'English', code: 'ENG' },
      { name: 'Mathematics', code: 'MTH' },
      { name: 'Physics', code: 'PHY' },
      { name: 'Chemistry', code: 'CHM' },
      { name: 'Biology', code: 'BIO' },
    ];
    const subjects: { id: string; code: string }[] = [];
    for (const def of subjectDefs) {
      const id = newId();
      subjects.push({ id, code: def.code });
      await tx`
        INSERT INTO subjects ${tx({
          id,
          institute_id: instituteId,
          name: def.name,
          code: def.code,
          ...audBy,
          ...sync(),
          deleted_at: null,
        })}
      `;
    }

    // -- teachers (linked to portal users) + assignments ------------------------
    const teacherDefs = [
      { email: 'khalid.mehmood@example.test', name: 'Khalid Mehmood', gender: 'male', salary: 5200000n, subjects: [0, 1, 2] },
      { email: 'shazia.parveen@example.test', name: 'Shazia Parveen', gender: 'female', salary: 4800000n, subjects: [3, 4, 5] },
    ];
    const teachers: { id: string; subjects: number[] }[] = [];
    for (const def of teacherDefs) {
      const id = newId();
      teachers.push({ id, subjects: def.subjects });
      await tx`
        INSERT INTO teachers ${tx({
          id,
          institute_id: instituteId,
          user_id: staffIds.get(def.email)!,
          employee_no: await allocateNumber(tx, instituteId, 'employee'),
          full_name: def.name,
          gender: def.gender,
          phone_e164: pkMobile(),
          joining_date: '2024-04-01',
          experience_years: faker.number.int({ min: 3, max: 15 }),
          monthly_salary_paisa: def.salary,
          employment_status: 'active',
          ...audBy,
          ...sync(),
          deleted_at: null,
        })}
      `;
    }

    // -- teacher qualifications + salary history (teachers module, 07 §4) -----
    const qualificationDefs = [
      { teacherIdx: 0, degree: 'MSc Mathematics', institution: 'University of the Punjab', year: 2015, grade: 'First Division' },
      { teacherIdx: 0, degree: 'B.Ed', institution: 'Allama Iqbal Open University', year: 2017, grade: null },
      { teacherIdx: 1, degree: 'MSc Chemistry', institution: 'GC University Lahore', year: 2013, grade: 'A' },
    ];
    for (const q of qualificationDefs) {
      await tx`
        INSERT INTO teacher_qualifications ${tx({
          id: newId(),
          institute_id: instituteId,
          teacher_id: teachers[q.teacherIdx]!.id,
          degree: q.degree,
          institution: q.institution,
          year_completed: q.year,
          grade: q.grade,
          ...audBy,
          ...sync(),
          deleted_at: null,
        })}
      `;
    }
    // One in-effect revision per teacher: current salary since 2025-04-01
    // (matches teachers.monthly_salary_paisa — the effective-date invariant).
    for (const [teacherIdx, teacher] of teachers.entries()) {
      await tx`
        INSERT INTO teacher_salary_revisions ${tx({
          id: newId(),
          institute_id: instituteId,
          teacher_id: teacher.id,
          effective_from: '2025-04-01',
          monthly_salary_paisa: teacherDefs[teacherIdx]!.salary,
          reason: 'Annual increment',
          approved_by: adminUserId,
          ...audBy,
          ...sync(),
        })}
      `;
    }

    const assignmentRows = [];
    for (const teacher of teachers) {
      for (const subjectIdx of teacher.subjects) {
        for (const section of sections) {
          assignmentRows.push({
            id: newId(),
            institute_id: instituteId,
            teacher_id: teacher.id,
            subject_id: subjects[subjectIdx]!.id,
            class_id: section.classId,
            section_id: section.id,
            batch_id: batchId,
            ...audBy,
            ...sync(),
            deleted_at: null,
          });
        }
      }
    }
    await tx`INSERT INTO teacher_assignments ${tx(assignmentRows)}`;

    // -- weekly schedule ---------------------------------------------------------
    // Each (group g, subject s) pair lands on a globally unique (day, slot), so
    // neither the room-overlap nor the teacher-overlap EXCLUDE can trip.
    const scheduleRows = [];
    for (let g = 0; g < sections.length; g++) {
      const section = sections[g]!;
      for (let s = 0; s < subjects.length; s++) {
        const i = g * subjects.length + s;
        const day = (i % 5) + 1; // Mon..Fri
        const slot = Math.floor(i / 5); // 0..7
        const startMin = 8 * 60 + slot * 45;
        const endMin = startMin + 45;
        const fmt = (m: number) =>
          `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}:00`;
        const teacher = teachers.find((t) => t.subjects.includes(s))!;
        scheduleRows.push({
          id: newId(),
          institute_id: instituteId,
          class_id: section.classId,
          section_id: section.id,
          batch_id: batchId,
          subject_id: subjects[s]!.id,
          teacher_id: teacher.id,
          day_of_week: day,
          start_time: fmt(startMin),
          end_time: fmt(endMin),
          room: `Room ${g + 1}`,
          ...audBy,
          ...sync(),
          deleted_at: null,
        });
      }
    }
    await tx`INSERT INTO class_schedules ${tx(scheduleRows)}`;

    // -- fee structures (per class) with items ----------------------------------
    const structuresByClass = new Map<string, { structureId: string; monthlyItemId: string; tuitionPaisa: bigint }>();
    for (const cls of classes) {
      const structureId = newId();
      await tx`
        INSERT INTO fee_structures ${tx({
          id: structureId,
          institute_id: instituteId,
          name: `Class ${cls.name} ${DEMO_NAME} 2026-27`,
          class_id: cls.id,
          batch_id: batchId,
          effective_from: '2026-04-01',
          superseded_by: null,
          ...audBy,
          ...sync(),
          deleted_at: null,
        })}
      `;
      const monthlyItemId = newId();
      const itemRows = [
        {
          id: monthlyItemId,
          item_type: 'monthly',
          label: 'Tuition Fee',
          amount_paisa: cls.tuitionPaisa,
          recurrence: 'monthly',
        },
        {
          id: newId(),
          item_type: 'admission',
          label: 'Admission Fee',
          amount_paisa: 500000n,
          recurrence: 'one_time',
        },
        {
          id: newId(),
          item_type: 'exam',
          label: 'Examination Fee',
          amount_paisa: 150000n,
          recurrence: 'annual',
        },
      ].map((item) => ({
        ...item,
        institute_id: instituteId,
        fee_structure_id: structureId,
        ...audBy,
        ...sync(),
        deleted_at: null,
      }));
      await tx`INSERT INTO fee_structure_items ${tx(itemRows)}`;
      structuresByClass.set(cls.id, { structureId, monthlyItemId, tuitionPaisa: cls.tuitionPaisa });
    }

    // -- 60 students with guardians, phones, enrollments ------------------------
    interface SeededStudent {
      studentId: string;
      enrollmentId: string;
      classId: string;
      sectionId: string;
      fullName: string;
    }
    const students: SeededStudent[] = [];

    for (const section of sections) {
      const cls = classes.find((c) => c.id === section.classId)!;
      // per-group roll-number book (ADR-3 kind format)
      const rollKind = `roll:${section.classId}:${section.id}:${batchId}`;
      await tx`
        INSERT INTO number_sequences ${tx({
          institute_id: instituteId,
          kind: rollKind,
          prefix: '',
          next_value: 1n,
          pad_width: 2,
        })}
      `;

      for (let i = 0; i < 10; i++) {
        const gender = faker.helpers.arrayElement(['male', 'female'] as const);
        const firstName = faker.helpers.arrayElement(gender === 'male' ? MALE_NAMES : FEMALE_NAMES);
        const lastName = faker.helpers.arrayElement(LAST_NAMES);
        const fatherFirst = faker.helpers.arrayElement(MALE_NAMES);
        const fatherName = `${fatherFirst} ${lastName}`;
        const dob = faker.date.between({
          from: `${cls.dobYear}-01-01`,
          to: `${cls.dobYear}-12-31`,
        });
        const admissionDate = faker.date.between({ from: '2026-04-01', to: '2026-06-15' });
        const hasBForm = faker.datatype.boolean({ probability: 0.6 });
        const bForm = hasBForm ? cnic13() : null;

        const studentId = newId();
        await tx`
          INSERT INTO students ${tx({
            id: studentId,
            institute_id: instituteId,
            admission_no: await allocateNumber(tx, instituteId, 'admission'),
            full_name: `${firstName} ${lastName}`,
            father_name: fatherName,
            gender,
            date_of_birth: isoDate(dob),
            cnic_enc: null,
            b_form_enc: bForm ? encryptPii(bForm) : null,
            cnic_hash: bForm ? blindIndex(bForm) : null,
            address: `House ${faker.number.int({ min: 1, max: 400 })}, Street ${faker.number.int({ min: 1, max: 40 })}, ${faker.helpers.arrayElement(['Model Town', 'Gulberg', 'Samanabad', 'Shadman', 'Wapda Town'])}`,
            city: faker.helpers.arrayElement(CITIES),
            admission_date: isoDate(admissionDate),
            status: 'active',
            emergency_notes: null,
            ...audBy,
            ...sync(),
            deleted_at: null,
          })}
        `;

        // guardians: father (primary) + mother (40%)
        const fatherId = newId();
        await tx`
          INSERT INTO guardians ${tx({
            id: fatherId,
            institute_id: instituteId,
            student_id: studentId,
            full_name: fatherName,
            relationship: 'father',
            cnic_enc: encryptPii(cnic13()),
            cnic_hash: null, // non-unique blind index deliberately omitted in demo
            occupation: faker.helpers.arrayElement(['Shopkeeper', 'Government Servant', 'Farmer', 'Driver', 'Teacher', 'Businessman']),
            is_primary: true,
            is_emergency_contact: true,
            ...audBy,
            ...sync(),
            deleted_at: null,
          })}
        `;
        if (faker.datatype.boolean({ probability: 0.4 })) {
          await tx`
            INSERT INTO guardians ${tx({
              id: newId(),
              institute_id: instituteId,
              student_id: studentId,
              full_name: `${faker.helpers.arrayElement(FEMALE_NAMES)} ${lastName}`,
              relationship: 'mother',
              cnic_enc: null,
              cnic_hash: null,
              occupation: 'Housewife',
              is_primary: false,
              is_emergency_contact: false,
              ...audBy,
              ...sync(),
              deleted_at: null,
            })}
          `;
        }

        // phones: father's number (primary), sometimes a second number
        await tx`
          INSERT INTO student_phones ${tx({
            id: newId(),
            institute_id: instituteId,
            student_id: studentId,
            guardian_id: fatherId,
            ...phoneCols(pkMobile()),
            label: 'Father',
            is_primary: true,
            sms_enabled: true,
            ...audBy,
            ...sync(),
            deleted_at: null,
          })}
        `;
        if (faker.datatype.boolean({ probability: 0.3 })) {
          await tx`
            INSERT INTO student_phones ${tx({
              id: newId(),
              institute_id: instituteId,
              student_id: studentId,
              guardian_id: null,
              ...phoneCols(pkMobile()),
              label: 'Home',
              is_primary: false,
              sms_enabled: true,
              ...audBy,
              ...sync(),
              deleted_at: null,
            })}
          `;
        }

        // enrollment (active) + roll number + subject choices + fee assignment
        const enrollmentId = newId();
        await tx`
          INSERT INTO enrollments ${tx({
            id: enrollmentId,
            institute_id: instituteId,
            student_id: studentId,
            class_id: section.classId,
            section_id: section.id,
            batch_id: batchId,
            roll_no: await allocateNumber(tx, instituteId, rollKind),
            status: 'active',
            enrolled_on: isoDate(admissionDate),
            ended_on: null,
            end_reason: null,
            ...audBy,
            ...sync(),
            deleted_at: null,
          })}
        `;
        const subjectRows = subjects.map((subject) => ({
          id: newId(),
          institute_id: instituteId,
          enrollment_id: enrollmentId,
          subject_id: subject.id,
          ...audBy,
          ...sync(),
          deleted_at: null,
        }));
        await tx`INSERT INTO student_subjects ${tx(subjectRows)}`;
        await tx`
          INSERT INTO student_fee_assignments ${tx({
            id: newId(),
            institute_id: instituteId,
            enrollment_id: enrollmentId,
            fee_structure_id: structuresByClass.get(section.classId)!.structureId,
            notes: null,
            ...audBy,
            ...sync(),
            deleted_at: null,
          })}
        `;

        students.push({
          studentId,
          enrollmentId,
          classId: section.classId,
          sectionId: section.id,
          fullName: `${firstName} ${lastName}`,
        });
      }
    }

    // -- current-month invoices (period 2026-07) --------------------------------
    interface SeededInvoice {
      invoiceId: string;
      studentId: string;
      netPaisa: bigint;
    }
    const invoices: SeededInvoice[] = [];
    for (const student of students) {
      const structure = structuresByClass.get(student.classId)!;
      const invoiceId = newId();
      invoices.push({ invoiceId, studentId: student.studentId, netPaisa: structure.tuitionPaisa });
      await tx`
        INSERT INTO fee_invoices ${tx({
          id: invoiceId,
          institute_id: instituteId,
          student_id: student.studentId,
          enrollment_id: student.enrollmentId,
          invoice_no: await allocateNumber(tx, instituteId, 'invoice'),
          period: '2026-07-01',
          due_date: '2026-07-10',
          gross_paisa: structure.tuitionPaisa,
          discount_paisa: 0n,
          fine_paisa: 0n,
          net_paisa: structure.tuitionPaisa,
          paid_paisa: 0n,
          status: 'issued',
          ...audBy,
          ...sync(),
        })}
      `;
      await tx`
        INSERT INTO fee_invoice_items ${tx({
          id: newId(),
          institute_id: instituteId,
          invoice_id: invoiceId,
          line_type: 'charge',
          label: 'Tuition Fee — July 2026',
          amount_paisa: structure.tuitionPaisa,
          structure_item_id: structure.monthlyItemId,
          discount_id: null,
          late_fee_rule_id: null,
          ...audBy,
          ...sync(),
        })}
      `;
    }

    // -- payments: 12 full + 4 partial, receipts from number_sequences ----------
    const payingInvoices = invoices.slice(0, 16);
    for (let i = 0; i < payingInvoices.length; i++) {
      const invoice = payingInvoices[i]!;
      const partial = i >= 12;
      const amount = partial ? invoice.netPaisa / 2n : invoice.netPaisa;
      const collectedAt = new Date(NOW.getTime() - (16 - i) * 24 * 3600 * 1000);
      const paymentId = newId();
      await tx`
        INSERT INTO fee_payments ${tx({
          id: paymentId,
          institute_id: instituteId,
          student_id: invoice.studentId,
          intended_invoice_id: invoice.invoiceId,
          amount_paisa: amount,
          method: faker.helpers.arrayElement(['cash', 'cash', 'cash', 'jazzcash', 'easypaisa'] as const),
          method_ref: null,
          status: 'confirmed',
          receipt_no: await allocateNumber(tx, instituteId, 'receipt'),
          provisional_receipt_no: null,
          collected_at: collectedAt,
          recorded_at: collectedAt,
          device_id: null,
          notes: null,
          created_by: receptionistId,
          updated_by: receptionistId,
          created_at: collectedAt,
          updated_at: collectedAt,
          version: 1,
          ...sync(),
        })}
      `;
      await tx`
        INSERT INTO payment_allocations ${tx({
          id: newId(),
          institute_id: instituteId,
          payment_id: paymentId,
          invoice_id: invoice.invoiceId,
          amount_paisa: amount,
          created_by: receptionistId,
          updated_by: receptionistId,
          created_at: collectedAt,
          updated_at: collectedAt,
          version: 1,
          ...sync(),
        })}
      `;
      // denormalized paid_paisa + status, same transaction (02 §14 row 2)
      await tx`
        UPDATE fee_invoices
        SET paid_paisa = ${amount},
            status = ${partial ? 'partially_paid' : 'paid'},
            updated_at = ${collectedAt},
            version = version + 1,
            row_version = ${rowVersions.next()},
            hlc = ${nextHlc(collectedAt)}
        WHERE id = ${invoice.invoiceId}
      `;
    }

    // -- one attendance sheet (9th-A, Fri 2026-07-24) with absences -------------
    const groupA = sections[0]!;
    const groupStudents = students.filter((s) => s.sectionId === groupA.id);
    const sheetId = newId();
    await tx`
      INSERT INTO attendance_sheets ${tx({
        id: sheetId,
        institute_id: instituteId,
        sheet_type: 'student',
        class_id: groupA.classId,
        section_id: groupA.id,
        batch_id: batchId,
        attendance_date: '2026-07-24',
        roster_count: groupStudents.length,
        marked_by: receptionistId,
        notes: null,
        ...audBy,
        ...sync(),
      })}
    `;
    const exceptions = [
      { student: groupStudents[2]!, status: 'absent', remarks: null },
      { student: groupStudents[5]!, status: 'absent', remarks: 'Family emergency' },
      { student: groupStudents[7]!, status: 'late', remarks: 'Arrived 09:20' },
    ];
    const entryRows = exceptions.map((e) => ({
      id: newId(),
      institute_id: instituteId,
      sheet_id: sheetId,
      student_id: e.student.studentId,
      teacher_id: null,
      status: e.status,
      approval_status: null,
      remarks: e.remarks,
      ...audBy,
      ...sync(),
    }));
    await tx`INSERT INTO attendance_entries ${tx(entryRows)}`;

    // -- finalize the per-institute sync counter --------------------------------
    await tx`
      UPDATE institute_sync_counters
      SET last_version = ${rowVersions.lastVersion}
      WHERE institute_id = ${instituteId}
    `;
  });

  console.log(
    `[seed:demo] ${DEMO_NAME} ready — 60 students, 6 sections, 6 subjects, ` +
      `invoices for 2026-07, 16 payments, 1 attendance sheet`,
  );
}
