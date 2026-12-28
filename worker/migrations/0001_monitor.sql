-- Millisecond timestamps. A slot is the planned UTC run, not its completion time.
CREATE TABLE checks (
  slug TEXT NOT NULL, slot INTEGER NOT NULL, checked INTEGER NOT NULL,
  code INTEGER, ms INTEGER, error TEXT,
  status TEXT NOT NULL CHECK(status IN ('up','down','degraded')),
  retry_code INTEGER, retry_ms INTEGER, retry_error TEXT,
  PRIMARY KEY (slug,slot)
);
CREATE INDEX checks_expiry ON checks(slot);
CREATE TABLE service_state (
  slug TEXT PRIMARY KEY, first_slot INTEGER NOT NULL, last_slot INTEGER NOT NULL
);
CREATE TABLE incidents (
  id INTEGER PRIMARY KEY, slug TEXT NOT NULL, opened INTEGER NOT NULL, closed INTEGER
);
CREATE UNIQUE INDEX one_open ON incidents(slug) WHERE closed IS NULL;
CREATE TABLE rollups (
  slug TEXT NOT NULL, unit TEXT NOT NULL, at INTEGER NOT NULL, n INTEGER NOT NULL,
  down INTEGER NOT NULL, degraded INTEGER NOT NULL, timed INTEGER NOT NULL,
  sum INTEGER NOT NULL, min INTEGER, max INTEGER, code INTEGER,
  downMinutes INTEGER NOT NULL, PRIMARY KEY (unit,at,slug)
);
CREATE TABLE snapshots (
  id INTEGER PRIMARY KEY CHECK(id=1), slot INTEGER NOT NULL, payload TEXT NOT NULL
);

-- Only new, ordered inserts reach this trigger. Nothing is counted twice on retries.
CREATE TRIGGER record_check AFTER INSERT ON checks BEGIN
  INSERT INTO service_state VALUES (NEW.slug, NEW.slot, NEW.slot)
    ON CONFLICT(slug) DO UPDATE SET last_slot=NEW.slot;

  INSERT OR IGNORE INTO incidents(slug,opened)
    SELECT NEW.slug,NEW.checked WHERE NEW.status='down';
  UPDATE incidents SET closed=NEW.checked
    WHERE NEW.status='up' AND slug=NEW.slug AND closed IS NULL;

  INSERT INTO rollups
    SELECT NEW.slug, unit, NEW.slot - NEW.slot % step, 1, NEW.status='down',
           NEW.status='degraded', NEW.ms IS NOT NULL, coalesce(NEW.ms,0),
           NEW.ms, NEW.ms, NEW.code, 0
    FROM (SELECT 'hour' AS unit,3600000 AS step UNION ALL SELECT 'day',86400000)
    WHERE true
    ON CONFLICT(unit,at,slug) DO UPDATE SET
      n=n+1, down=down+excluded.down, degraded=degraded+excluded.degraded,
      timed=timed+excluded.timed, sum=sum+excluded.sum,
      min=coalesce(min(min,excluded.min),min,excluded.min),
      max=coalesce(max(max,excluded.max),max,excluded.max), code=excluded.code;
END;
