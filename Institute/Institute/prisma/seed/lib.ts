/**
 * Shared seed helpers (02 §17).
 *
 * Seeds connect directly with postgres.js as the superuser (RLS does not apply
 * to superusers), because Prisma 7's client requires a driver adapter package
 * that is not part of this project's dependency set. Raw SQL also gives the
 * seed exact control over sync metadata (row_version, hlc) — the same columns
 * the services layer stamps at runtime (sync-decision §3.1).
 */
import fs from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';
import { v7 as uuidv7 } from 'uuid';
import { encodeHlc } from '../../src/lib/hlc';

// -- env ---------------------------------------------------------------------

const envPath = path.resolve(process.cwd(), '.env');
if (fs.existsSync(envPath)) {
  process.loadEnvFile(envPath);
}

export function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required environment variable ${name} (ADR-9 fail-fast)`);
  }
  return value;
}

// -- db ----------------------------------------------------------------------

function connect(url: string) {
  return postgres(url, {
    max: 4,
    // register bigint as a first-class parameter/result type (paisa columns)
    types: { bigint: postgres.BigInt },
    onnotice: () => {
      /* silence NOTICEs from idempotent re-runs */
    },
  });
}

export type Sql = ReturnType<typeof connect>;

export function createDb(): Sql {
  const url = process.env.DIRECT_URL ?? requireEnv('DATABASE_URL');
  return connect(url);
}

// -- ids ---------------------------------------------------------------------

/** UUIDv7 primary keys, writer-supplied (ADR-3). */
export const newId = (): string => uuidv7();

// -- HLC + sync metadata (sync-decision §3.1) ---------------------------------

const SEED_DEVICE_CODE = 'SEED';
let hlcCounter = 0;

/**
 * Canonical HLC encoding (`PPPPPPPPPPPPP-LLLL-deviceId`) via src/lib/hlc —
 * the same codec the runtime stamps with, so seeded and runtime HLCs sort
 * consistently in text columns.
 */
export function nextHlc(at: Date = new Date()): string {
  hlcCounter = (hlcCounter + 1) % 0xffff;
  return encodeHlc({ physical: at.getTime(), logical: hlcCounter, deviceId: SEED_DEVICE_CODE });
}

/**
 * Monotonic per-institute row_version allocator mirroring
 * institute_sync_counters; `start` continues from versions already consumed
 * (e.g. by the provisioning service).
 */
export function createRowVersionAllocator(start = 0n) {
  let last = start;
  return {
    next(): bigint {
      last += 1n;
      return last;
    },
    get lastVersion(): bigint {
      return last;
    },
  };
}

// -- PII envelope (04 §6.7) ----------------------------------------------------
//
// ONE implementation shared with the runtime (extracted to
// src/server/crypto/pii.ts in Stage D): the `students.admit` rebase handler
// and the students master-table configs encrypt with the same envelope and
// blind index the seed uses, so seeded and runtime ciphertexts are
// interchangeable. Key derivation stays lazy inside pii.ts, so the .env
// loaded above is respected.

export { blindIndex, encryptPii, normalizePhonePk } from '../../src/server/crypto/pii';

// -- number sequences (ADR-3) --------------------------------------------------

/**
 * Allocate the next business number from number_sequences with
 * `UPDATE … RETURNING` inside the caller's transaction — the same mechanism
 * the services layer uses at runtime.
 */
export async function allocateNumber(sql: Sql, instituteId: string, kind: string): Promise<string> {
  const rows = await sql<{ value: string; prefix: string; pad_width: number }[]>`
    UPDATE number_sequences
    SET next_value = next_value + 1
    WHERE institute_id = ${instituteId} AND kind = ${kind}
    RETURNING next_value - 1 AS value, prefix, pad_width
  `;
  const row = rows[0];
  if (!row) {
    throw new Error(`number_sequences row missing for kind '${kind}' (institute ${instituteId})`);
  }
  return `${row.prefix}${String(row.value).padStart(row.pad_width, '0')}`;
}
