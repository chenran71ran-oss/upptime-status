-- 0002_v2_2_views.sql
-- Strictly additive migration for Status V2.2.
-- Preserves all 0001_monitor.sql tables, triggers, and snapshots(id=1) untouched
-- so rolling back to Worker 1054fe00 remains directly executable without schema loss.

CREATE INDEX IF NOT EXISTS incidents_state_opened
  ON incidents(closed IS NOT NULL, opened DESC);

CREATE INDEX IF NOT EXISTS rollups_slug_unit_at
  ON rollups(slug, unit, at);

CREATE TABLE IF NOT EXISTS maintenance_state (
  key TEXT PRIMARY KEY,
  value_int INTEGER NOT NULL DEFAULT 0,
  value_text TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS published_state (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  slot INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  cutoff_ms INTEGER NOT NULL,
  generated_at INTEGER NOT NULL,
  last_check_at INTEGER,
  meta_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS published_views (
  view_key TEXT PRIMARY KEY,
  slot INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  payload TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sealed_periods (
  period_key TEXT NOT NULL,
  utc_day INTEGER NOT NULL,
  payload TEXT NOT NULL,
  PRIMARY KEY (period_key, utc_day)
);
