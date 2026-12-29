import { DAY, SLOT, floor } from "../../shared/periods.ts";
import {
  buildMonthOverviewAndMeta,
  formatIncident,
  isConstraintError,
  systemClock,
  type Clock,
  type EventRow,
  type MonthOverviewBuildInput,
  type PublishedMeta,
  type Rollup,
  type StateRow,
} from "./collector.ts";
import config from "./targets.json" with { type: "json" };

export interface HistoricalDayInput {
  slug: string;
  at: number;
  n: number;
  down: number;
  degraded: number;
  timed: number;
  sum: number;
  min: number | null;
  max: number | null;
  code: number | null;
  downMinutes: number;
}

export interface BackfillOptions {
  history: HistoricalDayInput[];
  cutoverDayMs?: number;
  batchSize?: number;
  maxRetries?: number;
  clock?: Clock;
}

export interface BackfillResult {
  mode: "noop" | "schema-0001" | "pre-publish-seed" | "atomic-revision-publish";
  inserted: number;
  segmentsCommitted: number;
  totalSegments: number;
  publishedSlot: number | null;
  publishedRevision: number | null;
  historyEpoch: number | null;
}

type PublishedStateRow = {
  slot: number;
  revision: number;
  cutoff_ms: number;
  generated_at: number;
  last_check_at: number | null;
  meta_json: string;
};

const KNOWN_SLUGS = new Set(config.targets.map((t) => t.slug));
const EXPECTED_COUNT = config.targets.length;
const DEFAULT_BATCH_SIZE = 400;

const INSERT_OR_IGNORE_ROLLUPS_SQL = `
  INSERT OR IGNORE INTO rollups(slug, unit, at, n, down, degraded, timed, sum, min, max, code, downMinutes)
  SELECT value->>'slug', 'day', CAST(value->>'at' AS INTEGER),
    CAST(value->>'n' AS INTEGER), CAST(value->>'down' AS INTEGER), CAST(value->>'degraded' AS INTEGER),
    CAST(value->>'timed' AS INTEGER), CAST(value->>'sum' AS INTEGER),
    CASE WHEN json_type(value, '$.min') = 'null' THEN NULL ELSE CAST(value->>'min' AS INTEGER) END,
    CASE WHEN json_type(value, '$.max') = 'null' THEN NULL ELSE CAST(value->>'max' AS INTEGER) END,
    CASE WHEN json_type(value, '$.code') = 'null' THEN NULL ELSE CAST(value->>'code' AS INTEGER) END,
    CAST(value->>'downMinutes' AS INTEGER)
  FROM json_each(?1) WHERE CAST(value->>'at' AS INTEGER) < ?2
`;

const INSERT_STRICT_ROLLUPS_SQL = `
  INSERT INTO rollups(slug, unit, at, n, down, degraded, timed, sum, min, max, code, downMinutes)
  SELECT value->>'slug', 'day', CAST(value->>'at' AS INTEGER),
    CAST(value->>'n' AS INTEGER), CAST(value->>'down' AS INTEGER), CAST(value->>'degraded' AS INTEGER),
    CAST(value->>'timed' AS INTEGER), CAST(value->>'sum' AS INTEGER),
    CASE WHEN json_type(value, '$.min') = 'null' THEN NULL ELSE CAST(value->>'min' AS INTEGER) END,
    CASE WHEN json_type(value, '$.max') = 'null' THEN NULL ELSE CAST(value->>'max' AS INTEGER) END,
    CASE WHEN json_type(value, '$.code') = 'null' THEN NULL ELSE CAST(value->>'code' AS INTEGER) END,
    CAST(value->>'downMinutes' AS INTEGER)
  FROM json_each(?1) WHERE CAST(value->>'at' AS INTEGER) < ?2
`;

function normalizeCandidates(rows: HistoricalDayInput[], cutoverDayMs: number): HistoricalDayInput[] {
  const seen = new Set<string>();
  const out: HistoricalDayInput[] = [];
  for (const r of rows) {
    if (!r || typeof r !== "object") continue;
    if (!KNOWN_SLUGS.has(r.slug)) continue;
    if (typeof r.at !== "number" || !Number.isFinite(r.at) || r.at >= cutoverDayMs) continue;
    const key = `${r.slug}:${r.at}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      slug: r.slug,
      at: r.at,
      n: r.n,
      down: r.down,
      degraded: r.degraded,
      timed: r.timed,
      sum: r.sum,
      min: r.min ?? null,
      max: r.max ?? null,
      code: r.code ?? null,
      downMinutes: r.downMinutes ?? 0,
    });
  }
  out.sort((a, b) => a.at - b.at || a.slug.localeCompare(b.slug));
  return out;
}

function getSlugWatermark(meta: PublishedMeta, cutoffMs: number, lastCheckAt: number | null, slug: string): number {
  const svc = meta.services[slug];
  if (svc) {
    if (typeof svc.tailCheck?.checked === "number" && Number.isFinite(svc.tailCheck.checked)) {
      return svc.tailCheck.checked;
    }
    const parsed = svc.lastCheck?.checkedAt ? Date.parse(svc.lastCheck.checkedAt) : NaN;
    if (Number.isFinite(parsed)) return parsed;
  }
  return Math.max(cutoffMs, lastCheckAt ?? cutoffMs);
}

function getMaxWatermark(meta: PublishedMeta, cutoffMs: number, lastCheckAt: number | null): number {
  let maxWm = Math.max(cutoffMs, lastCheckAt ?? cutoffMs);
  for (const slug of Object.keys(meta.services)) {
    const wm = getSlugWatermark(meta, cutoffMs, lastCheckAt, slug);
    if (wm > maxWm) maxWm = wm;
  }
  return maxWm;
}

function filterOpenIncidentsForHead(
  rows: EventRow[],
  meta: PublishedMeta,
  cutoffMs: number,
  lastCheckAt: number | null,
) {
  const out: EventRow[] = [];
  for (const row of rows) {
    const wm = getSlugWatermark(meta, cutoffMs, lastCheckAt, row.slug);
    if (row.opened > wm) continue;
    const effectiveClosed = row.closed !== null && row.closed <= wm ? row.closed : null;
    if (effectiveClosed !== null) continue;
    out.push({ ...row, closed: null });
  }
  out.sort((a, b) => b.opened - a.opened);
  const isoCache = new Map<number, string>();
  return out.slice(0, 50).map((e) => formatIncident(e, isoCache));
}

async function detectSchemaTables(db: D1Database): Promise<{ hasPublishedState: boolean; hasMaintenanceState: boolean }> {
  const res = await db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('published_state','maintenance_state')")
    .all<{ name: string }>();
  const names = new Set(res.results.map((r) => r.name));
  return {
    hasPublishedState: names.has("published_state"),
    hasMaintenanceState: names.has("maintenance_state"),
  };
}

/**
 * Single authoritative offline historical backfill publisher (F2):
 * - Explicitly distinguishes 0001-only DB vs 0002 pre-publish/legacy-bridge DB vs active 0002 published_state.
 * - Never swallows 0002 SQL errors.
 * - When `published_state` is active (`snapshots.slot <= published_state.slot` or absent), computes the exact
 *   effective diff before writing and commits each bounded segment (<= 400 rows) in ONE atomic conditional
 *   D1 batch (`CHECK(id=1)` OCC guard) advancing `(S, R -> R+1)`, `history_epoch -> epoch+1`,
 *   `published_state.meta_json`, and `published_views['overview:month']` together — keeping `slot`, `cutoffMs`,
 *   `lastCheckAt`, `checks`, and `incidents` strictly unchanged.
 * - No-op / duplicate backfills emit ZERO writes, ZERO revision bumps, and ZERO epoch bumps.
 * - Multi-segment (>400 rows) backfills commit bounded atomic segments; if segment K fails, segments 1..K-1
 *   remain in an exact, self-consistent published version and re-running resumes with zero duplicate counting.
 */
export async function applyHistoricalBackfill(
  db: D1Database,
  options: BackfillOptions,
): Promise<BackfillResult> {
  const clock = options.clock ?? systemClock;
  const batchSize = Math.max(1, Math.min(400, options.batchSize ?? DEFAULT_BATCH_SIZE));
  const maxRetries = Math.max(1, options.maxRetries ?? 4);
  const rawRows = options.history ?? [];

  if (!rawRows.length) {
    return {
      mode: "noop",
      inserted: 0,
      segmentsCommitted: 0,
      totalSegments: 0,
      publishedSlot: null,
      publishedRevision: null,
      historyEpoch: null,
    };
  }

  // Explicitly detect 0001-only vs 0002 schema (never use try/catch to guess schema!)
  const schema = await detectSchemaTables(db);
  if (!schema.hasPublishedState || !schema.hasMaintenanceState) {
    const cutover = options.cutoverDayMs ?? Math.floor(clock.now() / DAY) * DAY;
    const eligible = normalizeCandidates(rawRows, cutover);
    if (!eligible.length) {
      return {
        mode: "noop",
        inserted: 0,
        segmentsCommitted: 0,
        totalSegments: 0,
        publishedSlot: null,
        publishedRevision: null,
        historyEpoch: null,
      };
    }
    let inserted = 0;
    let segments = 0;
    for (let i = 0; i < eligible.length; i += batchSize) {
      const chunk = eligible.slice(i, i + batchSize);
      const res = await db.prepare(INSERT_OR_IGNORE_ROLLUPS_SQL).bind(JSON.stringify(chunk), cutover).run();
      inserted += res.meta?.changes ?? 0;
      segments++;
    }
    return {
      mode: inserted > 0 ? "schema-0001" : "noop",
      inserted,
      segmentsCommitted: inserted > 0 ? segments : 0,
      totalSegments: segments,
      publishedSlot: null,
      publishedRevision: null,
      historyEpoch: null,
    };
  }

  // 0002 schema present: inspect published_state & snapshots to determine pre-publish vs active published mode
  const headCheck = await db.batch([
    db.prepare(
      "SELECT slot, revision, cutoff_ms, generated_at, last_check_at, meta_json FROM published_state WHERE id=1",
    ),
    db.prepare("SELECT slot FROM snapshots WHERE id=1"),
    db.prepare("SELECT coalesce((SELECT value_int FROM maintenance_state WHERE key='history_epoch'), 0) AS epoch"),
  ]);
  const initialPub = headCheck[0].results[0] as PublishedStateRow | undefined;
  const initialSnapSlot = (headCheck[1].results[0] as { slot: number } | undefined)?.slot ?? -1;
  const initialEpoch = (headCheck[2].results[0] as { epoch: number } | undefined)?.epoch ?? 0;

  // Pre-first-Cron seed OR legacy 95581bb bridge ahead of published_state: insert rollups + bump epoch,
  // NEVER fabricate a fake published_state row!
  if (!initialPub || initialSnapSlot > initialPub.slot) {
    const cutover = options.cutoverDayMs ?? Math.floor(clock.now() / DAY) * DAY;
    const eligible = normalizeCandidates(rawRows, cutover);
    if (!eligible.length) {
      return {
        mode: "noop",
        inserted: 0,
        segmentsCommitted: 0,
        totalSegments: 0,
        publishedSlot: null,
        publishedRevision: null,
        historyEpoch: initialEpoch,
      };
    }
    let inserted = 0;
    let segments = 0;
    for (let i = 0; i < eligible.length; i += batchSize) {
      const chunk = eligible.slice(i, i + batchSize);
      const res = await db.prepare(INSERT_OR_IGNORE_ROLLUPS_SQL).bind(JSON.stringify(chunk), cutover).run();
      inserted += res.meta?.changes ?? 0;
      segments++;
    }
    let finalEpoch = initialEpoch;
    if (inserted > 0) {
      await db
        .prepare(
          `INSERT INTO maintenance_state(key, value_int, value_text, updated_at)
           VALUES ('history_epoch', 1, NULL, ?1)
           ON CONFLICT(key) DO UPDATE SET
             value_int = maintenance_state.value_int + 1,
             updated_at = excluded.updated_at`,
        )
        .bind(clock.now())
        .run();
      finalEpoch = initialEpoch + 1;
    }
    return {
      mode: inserted > 0 ? "pre-publish-seed" : "noop",
      inserted,
      segmentsCommitted: inserted > 0 ? segments : 0,
      totalSegments: segments,
      publishedSlot: null,
      publishedRevision: null,
      historyEpoch: finalEpoch,
    };
  }

  // Active published_state exists: compute exact effective diff in read-only chunks before writing anything
  const pubToday = floor(initialPub.slot, DAY);
  const effectiveCutover =
    options.cutoverDayMs !== undefined ? Math.min(options.cutoverDayMs, pubToday) : pubToday;
  const candidates = normalizeCandidates(rawRows, effectiveCutover);
  if (!candidates.length) {
    return {
      mode: "noop",
      inserted: 0,
      segmentsCommitted: 0,
      totalSegments: 0,
      publishedSlot: initialPub.slot,
      publishedRevision: initialPub.revision,
      historyEpoch: initialEpoch,
    };
  }

  const existingKeys = new Set<string>();
  for (let i = 0; i < candidates.length; i += batchSize) {
    const chunk = candidates.slice(i, i + batchSize);
    const existingRes = await db
      .prepare(
        `SELECT r.slug, r.at FROM rollups AS r
         JOIN json_each(?1) AS j
           ON r.slug = j.value->>'slug' AND r.unit = 'day' AND r.at = CAST(j.value->>'at' AS INTEGER)`,
      )
      .bind(JSON.stringify(chunk))
      .all<{ slug: string; at: number }>();
    for (const row of existingRes.results) {
      existingKeys.add(`${row.slug}:${row.at}`);
    }
  }

  const pendingDiff = candidates.filter((r) => !existingKeys.has(`${r.slug}:${r.at}`));
  if (!pendingDiff.length) {
    return {
      mode: "noop",
      inserted: 0,
      segmentsCommitted: 0,
      totalSegments: 0,
      publishedSlot: initialPub.slot,
      publishedRevision: initialPub.revision,
      historyEpoch: initialEpoch,
    };
  }

  // Split effective diff into explicit bounded atomic segments (<= 400 rows each)
  const segments: HistoricalDayInput[][] = [];
  for (let i = 0; i < pendingDiff.length; i += batchSize) {
    segments.push(pendingDiff.slice(i, i + batchSize));
  }

  let totalInserted = 0;
  let segmentsCommitted = 0;
  let lastSlot = initialPub.slot;
  let lastRev = initialPub.revision;
  let lastEpoch = initialEpoch;

  for (const segment of segments) {
    let committed = false;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      // Phase 1: Single consistent DB snapshot for this segment
      const segJsonPre = JSON.stringify(segment);
      const snapBatch = await db.batch([
        db.prepare(
          "SELECT slot, revision, cutoff_ms, generated_at, last_check_at, meta_json FROM published_state WHERE id=1",
        ),
        db.prepare("SELECT slot FROM snapshots WHERE id=1"),
        db.prepare("SELECT slug, first_slot, last_slot FROM service_state"),
        db.prepare("SELECT coalesce((SELECT value_int FROM maintenance_state WHERE key='history_epoch'), 0) AS epoch"),
        db
          .prepare(
            `SELECT r.slug, r.at FROM rollups AS r
             JOIN json_each(?1) AS j
               ON r.slug = j.value->>'slug' AND r.unit = 'day' AND r.at = CAST(j.value->>'at' AS INTEGER)`,
          )
          .bind(segJsonPre),
      ]);

      const pub = snapBatch[0].results[0] as PublishedStateRow | undefined;
      const snapSlot = (snapBatch[1].results[0] as { slot: number } | undefined)?.slot ?? -1;
      const stateRows = snapBatch[2].results as StateRow[];
      const epochBefore = (snapBatch[3].results[0] as { epoch: number } | undefined)?.epoch ?? 0;
      const alreadyPresent = new Set(
        (snapBatch[4].results as Array<{ slug: string; at: number }>).map((r) => `${r.slug}:${r.at}`),
      );

      if (!pub) {
        throw new Error("Backfill aborted: published_state disappeared during atomic revision publish");
      }
      if (snapSlot > pub.slot) {
        throw new Error(
          `Backfill aborted: legacy snapshot slot ${snapSlot} is newer than published_state slot ${pub.slot}`,
        );
      }

      // Verify ALL 9 unique service_state watermarks match pub.slot (no uncommitted tail or lagging service)
      if (stateRows.length !== EXPECTED_COUNT || stateRows.some((s) => !KNOWN_SLUGS.has(s.slug) || s.last_slot !== pub.slot)) {
        throw new Error(
          `Backfill aborted: service_state watermark mismatch against published_state slot ${pub.slot} (uncommitted tail or lagging service)`,
        );
      }

      const today = floor(pub.slot, DAY);
      const segCutover = options.cutoverDayMs !== undefined ? Math.min(options.cutoverDayMs, today) : today;
      const effectiveRows = segment.filter((r) => r.at < segCutover && !alreadyPresent.has(`${r.slug}:${r.at}`));

      if (!effectiveRows.length) {
        // Concurrent importer already applied this entire segment cleanly
        lastSlot = pub.slot;
        lastRev = pub.revision;
        lastEpoch = epochBefore;
        committed = true;
        break;
      }

      const monthStart = today - 29 * DAY;
      const oldMeta = JSON.parse(pub.meta_json) as PublishedMeta;
      const maxEventWm = getMaxWatermark(oldMeta, pub.cutoff_ms, pub.last_check_at);

      // Phase 2: Read active 30d daily rollups + incidents + min(at) at this exact published version
      const windowBatch = await db.batch([
        db.prepare("SELECT slot, revision FROM published_state WHERE id=1"),
        db.prepare("SELECT coalesce((SELECT value_int FROM maintenance_state WHERE key='history_epoch'), 0) AS epoch"),
        db
          .prepare(
            `SELECT slug, unit, at, n, down, degraded, timed, sum, min, max, code, downMinutes
             FROM rollups WHERE unit='day' AND at>=?1 AND at<?2 ORDER BY at ASC`,
          )
          .bind(monthStart, pub.slot + SLOT),
        db
          .prepare(
            `SELECT id, slug, opened, closed FROM incidents
             WHERE opened <= ?1 ORDER BY opened DESC LIMIT 100`,
          )
          .bind(maxEventWm),
        ...config.targets.map((t) =>
          db.prepare("SELECT min(at) AS min_at FROM rollups WHERE slug=?1 AND unit='day'").bind(t.slug),
        ),
      ]);

      const verifiedPub = windowBatch[0].results[0] as { slot: number; revision: number } | undefined;
      const verifiedEpoch = (windowBatch[1].results[0] as { epoch: number } | undefined)?.epoch ?? 0;
      if (
        !verifiedPub ||
        verifiedPub.slot !== pub.slot ||
        verifiedPub.revision !== pub.revision ||
        verifiedEpoch !== epochBefore
      ) {
        if (attempt < maxRetries) continue;
        throw new Error("Backfill aborted: published head or history_epoch changed while reading window");
      }

      // Build dailyBySlug & minDayBySlug merged with effectiveRows in memory (zero partial writes!)
      const dailyBySlug = new Map<string, Rollup[]>();
      for (const r of windowBatch[2].results as Rollup[]) {
        let list = dailyBySlug.get(r.slug);
        if (!list) {
          list = [];
          dailyBySlug.set(r.slug, list);
        }
        list.push({ ...r });
      }

      const minDayBySlug = new Map<string, number>();
      for (let i = 0; i < config.targets.length; i++) {
        const slug = config.targets[i].slug;
        const dbMin = (windowBatch[4 + i].results[0] as { min_at: number | null } | undefined)?.min_at;
        const metaFirst = oldMeta.services[slug]?.firstDay;
        if (typeof dbMin === "number" && Number.isFinite(dbMin)) {
          minDayBySlug.set(slug, typeof metaFirst === "number" ? Math.min(dbMin, metaFirst) : dbMin);
        } else if (typeof metaFirst === "number" && Number.isFinite(metaFirst)) {
          minDayBySlug.set(slug, metaFirst);
        }
      }

      for (const row of effectiveRows) {
        const curMin = minDayBySlug.get(row.slug);
        if (curMin === undefined || row.at < curMin) {
          minDayBySlug.set(row.slug, row.at);
        }
        if (row.at >= monthStart && row.at < today) {
          let list = dailyBySlug.get(row.slug);
          if (!list) {
            list = [];
            dailyBySlug.set(row.slug, list);
          }
          list.push({ ...row, unit: "day" });
          list.sort((a, b) => a.at - b.at);
        }
      }

      const perServiceBase: MonthOverviewBuildInput["perServiceBase"] = {};
      for (const target of config.targets) {
        const m = oldMeta.services[target.slug];
        if (!m) continue;
        perServiceBase[target.slug] = {
          liveStart: m.liveStart,
          status: m.status,
          lastCheck: m.lastCheck,
          tailCheck: m.tailCheck,
          openIncident: m.openIncident,
        };
      }

      const openIncidents = filterOpenIncidentsForHead(
        windowBatch[3].results as EventRow[],
        oldMeta,
        pub.cutoff_ms,
        pub.last_check_at,
      );

      const nextRev = pub.revision + 1;
      const nextEpoch = epochBefore + 1;
      const generatedAtMs = Math.max(clock.now(), pub.generated_at + 1);

      const { metaRaw, overviewMonthRaw } = buildMonthOverviewAndMeta({
        slot: pub.slot,
        revision: nextRev,
        cutoffMs: pub.cutoff_ms,
        generatedAtMs,
        lastCheckAtMs: pub.last_check_at,
        dailyBySlug,
        minDayBySlug,
        openIncidents,
        perServiceBase,
      });

      const effectiveJson = JSON.stringify(effectiveRows);

      // Phase 3: Single atomic conditional D1 batch guarded by CHECK(id=1) on published_state!
      // If slot, revision, history_epoch, any service_state watermark, or expected diff changed ->
      // Statement 0 fails CHECK(id=1) and rolls back the ENTIRE batch cleanly!
      try {
        const commitRes = await db.batch([
          db
            .prepare(
              `INSERT INTO published_state(id, slot, revision, cutoff_ms, generated_at, last_check_at, meta_json)
               SELECT
                 CASE WHEN EXISTS (SELECT 1 FROM published_state WHERE id=1 AND slot=?1 AND revision=?2)
                       AND coalesce((SELECT value_int FROM maintenance_state WHERE key='history_epoch'), 0) = ?3
                       AND (SELECT count(*) FROM service_state) = ?4
                       AND NOT EXISTS (SELECT 1 FROM service_state WHERE last_slot IS NOT ?1)
                       AND coalesce((SELECT slot FROM snapshots WHERE id=1), -1) <= ?1
                       AND NOT EXISTS (
                         SELECT 1 FROM rollups AS r
                         JOIN json_each(?5) AS j
                           ON r.slug = j.value->>'slug' AND r.unit = 'day' AND r.at = CAST(j.value->>'at' AS INTEGER)
                       )
                      THEN 1 ELSE 0 END,
                 ?1, ?6, ?7, ?8, ?9, ?10
               ON CONFLICT(id) DO UPDATE SET
                 revision = excluded.revision,
                 generated_at = excluded.generated_at,
                 meta_json = excluded.meta_json
               WHERE published_state.slot = excluded.slot
                 AND published_state.revision = ?2`,
            )
            .bind(
              pub.slot,
              pub.revision,
              epochBefore,
              EXPECTED_COUNT,
              effectiveJson,
              nextRev,
              pub.cutoff_ms,
              generatedAtMs,
              pub.last_check_at,
              metaRaw,
            ),
          db.prepare(INSERT_STRICT_ROLLUPS_SQL).bind(effectiveJson, segCutover),
          db
            .prepare(
              `INSERT INTO maintenance_state(key, value_int, value_text, updated_at)
               VALUES ('history_epoch', ?1, NULL, ?2)
               ON CONFLICT(key) DO UPDATE SET
                 value_int = excluded.value_int,
                 updated_at = excluded.updated_at`,
            )
            .bind(nextEpoch, generatedAtMs),
          db
            .prepare(
              `INSERT INTO published_views(view_key, slot, revision, payload)
               VALUES ('overview:month', ?1, ?2, ?3)
               ON CONFLICT(view_key) DO UPDATE SET
                 slot = excluded.slot,
                 revision = excluded.revision,
                 payload = excluded.payload
               WHERE excluded.slot > published_views.slot
                  OR (excluded.slot = published_views.slot AND excluded.revision > published_views.revision)`,
            )
            .bind(pub.slot, nextRev, overviewMonthRaw),
        ]);

        const pubChanges = commitRes[0]?.meta?.changes ?? 0;
        const rollupChanges = commitRes[1]?.meta?.changes ?? 0;
        if (pubChanges === 0 || rollupChanges !== effectiveRows.length) {
          throw new Error(
            `Backfill atomic commit invariant failed (pubChanges=${pubChanges}, rollupChanges=${rollupChanges}, expected=${effectiveRows.length})`,
          );
        }

        totalInserted += rollupChanges;
        segmentsCommitted++;
        lastSlot = pub.slot;
        lastRev = nextRev;
        lastEpoch = nextEpoch;
        committed = true;
        break;
      } catch (err) {
        if (isConstraintError(err) && attempt < maxRetries) {
          continue;
        }
        throw err;
      }
    }

    if (!committed) {
      throw new Error(`Backfill aborted after ${maxRetries} attempts due to concurrent contention`);
    }
  }

  return {
    mode: totalInserted > 0 ? "atomic-revision-publish" : "noop",
    inserted: totalInserted,
    segmentsCommitted,
    totalSegments: segments.length,
    publishedSlot: lastSlot,
    publishedRevision: lastRev,
    historyEpoch: lastEpoch,
  };
}
