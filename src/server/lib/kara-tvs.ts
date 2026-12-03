import { query, useLocalPg } from '@/server/lib/db';

const KARA_TVS_DDL = `
CREATE TABLE IF NOT EXISTS kara_tvs (
  tv_id UUID PRIMARY KEY,
  profile TEXT NOT NULL,
  platform TEXT,
  engine_major INT,
  override BOOLEAN NOT NULL DEFAULT FALSE,
  last_seen TIMESTAMPTZ NOT NULL DEFAULT now()
)
`;

let ensured = false;

/** Idempotent CREATE TABLE for local Patroni. No-op on Supabase (run database/kara_tvs.sql). */
export async function ensureKaraTvsTable(): Promise<void> {
  if (ensured) return;
  if (!useLocalPg) {
    ensured = true;
    return;
  }
  await query(KARA_TVS_DDL);
  ensured = true;
}
