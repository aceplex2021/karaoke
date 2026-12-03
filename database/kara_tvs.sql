-- Per-display TV profile bookkeeping (full vs stable).
-- Applied by /api/db-migrate (CREATE IF NOT EXISTS) and by register-tv ensure.

CREATE TABLE IF NOT EXISTS kara_tvs (
  tv_id UUID PRIMARY KEY,
  profile TEXT NOT NULL,
  platform TEXT,
  engine_major INT,
  override BOOLEAN NOT NULL DEFAULT FALSE,
  last_seen TIMESTAMPTZ NOT NULL DEFAULT now()
);
