import type {
  HeartbeatSample,
  HeartbeatTupleV3,
  HeartbeatsResponseV3,
  IncidentsResponseV2,
  OverviewResponseV3,
  OverviewServiceV3,
  PeriodKey,
  PeriodMetric,
  ServiceDetailResponseV2,
  ServiceDetailResponseV3,
  ServiceStatus,
  StatusResponseV2,
  StatusServiceV2,
  TimeSpanTupleV3,
  TimelineBucket,
} from "../../shared/contracts.ts";
import {
  DAY,
  HOUR,
  SLOT,
  buildPeriods,
  buildSealedPrefix,
  buildSinglePeriod,
  buildWeightedTrendFromRollups,
  cachedIso,
  computeNearestRankPercentile,
  floor,
  getPeriodWindow,
  type MetricAccumulator,
  type TailCheckInput,
  type Totals,
} from "../../shared/periods.ts";
import { getServicePresentationMeta } from "../../shared/services.ts";
import {
  buildAxisTable,
  closedHistoricalIncidents,
  collect,
  formatIncident,
  sample,
  systemClock,
  type Clock,
  type EventRow,
  type PointRow,
  type PublishedCommitResult,
  type PublishedMeta,
  type PublishedServiceMeta,
  type Rollup,
  type StateRow,
} from "./collector.ts";
import config from "./targets.json" with { type: "json" };
import { validateCompleteV2Snapshot } from "./snapshot-validation.ts";

const RANGES: readonly PeriodKey[] = ["day", "week", "month", "year", "all"];
const TARGET_BY_SLUG = new Map(config.targets.map((t) => [t.slug, t]));
const CACHE_ORIGIN = "https://status-cache.internal";
const MAX_ALL_TREND_POINTS = 180;
const SEALED_SCHEMA_VERSION = 2;
const SEAL_LEASE_TTL_MS = 15_000;
const SEAL_WAIT_MAX_ATTEMPTS = 14;
const SEAL_WAIT_STEP_MS = 40;

const failure = (status: number) =>
  Response.json({ status }, { status, headers: { "Cache-Control": "no-store" } });

// Strictly bounded immutable isolate cache: at most 1 active published head (~20 KB total).
// Never stores Request/Response/body/Statement/Promise/AbortSignal handles.
export type PublishedHead = {
  readonly slot: number;
  readonly revision: number;
  readonly cutoffMs: number;
  readonly generatedAt: number;
  readonly lastCheckAt: number | null;
  readonly meta: PublishedMeta;
  readonly overviewMonthRaw?: string;
};

let headCache: PublishedHead | null = null;

function publishHead(entry: PublishedHead): PublishedHead {
  if (!headCache || entry.slot > headCache.slot) {
    headCache = entry;
  } else if (entry.slot === headCache.slot) {
    if (entry.revision > headCache.revision) {
      headCache = entry;
    } else if (
      entry.revision === headCache.revision &&
      entry.overviewMonthRaw &&
      !headCache.overviewMonthRaw
    ) {
      headCache = entry;
    }
  }
  return entry;
}

type PublishedStateRow = {
  slot: number;
  revision: number;
  cutoff_ms: number;
  generated_at: number;
  last_check_at: number | null;
  meta_json: string;
};

function parseHeadRow(row: PublishedStateRow): PublishedHead {
  const existing = headCache;
  if (existing && existing.slot === row.slot && existing.revision === row.revision) {
    return existing;
  }
  const meta = JSON.parse(row.meta_json) as PublishedMeta;
  return publishHead({
    slot: row.slot,
    revision: row.revision,
    cutoffMs: row.cutoff_ms,
    generatedAt: row.generated_at,
    lastCheckAt: row.last_check_at,
    meta,
  });
}

async function readPublishedHead(db: D1Database): Promise<
  | { kind: "v22"; head: PublishedHead }
  | { kind: "legacy"; slot: number; payload: string; parsed: StatusResponseV2 }
  | { kind: "corrupted_legacy"; slot: number }
  | null
> {
  // Single consistent batch (F3):
  // - Statement 0 reads V2.2 published_state(id=1).
  // - Statement 1 ONLY projects snapshots.payload when snapshots(id=1) is strictly newer than
  //   published_state (pre-first-Cron rollout or post-rollback C > B). On normal V2.2 reads
  //   (absent, A < B, or same slot), Statement 1 returns 0 rows and 0 bytes of old payload!
  const res = await db.batch([
    db.prepare(
      "SELECT slot, revision, cutoff_ms, generated_at, last_check_at, meta_json FROM published_state WHERE id=1",
    ),
    db.prepare(
      `SELECT s.slot, s.payload
       FROM snapshots AS s
       WHERE s.id = 1
         AND s.slot > COALESCE((SELECT p.slot FROM published_state AS p WHERE p.id = 1), -1)`,
    ),
  ]);
  const pubRow = res[0].results[0] as PublishedStateRow | undefined;
  const legacyRow = res[1].results[0] as { slot: number; payload: string } | undefined;

  if (legacyRow) {
    try {
      const parsed = JSON.parse(legacyRow.payload) as unknown;
      const checked = validateCompleteV2Snapshot(parsed, {
        expectedSlot: legacyRow.slot,
        requireVersionFields: false,
      });
      if (checked.ok) {
        return { kind: "legacy", slot: legacyRow.slot, payload: legacyRow.payload, parsed: checked.value };
      }
      console.error({
        event: "legacy_snapshot_corrupted",
        slot: legacyRow.slot,
        reason: checked.reason,
      });
    } catch (err) {
      console.error({
        event: "legacy_snapshot_corrupted",
        slot: legacyRow.slot,
        reason: err instanceof Error ? err.name : "json_parse_error",
      });
    }
    // Never silently fall back to stale B or serve partial/corrupted services when a strictly newer C exists!
    return { kind: "corrupted_legacy", slot: legacyRow.slot };
  }

  if (pubRow) {
    return { kind: "v22", head: parseHeadRow(pubRow) };
  }
  return null;
}

async function safeCacheMatch(cache: Cache, key: string): Promise<Response | undefined> {
  try {
    return await cache.match(key);
  } catch {
    return undefined;
  }
}

function safeCachePut(ctx: ExecutionContext, cache: Cache, key: string, response: Response): void {
  ctx.waitUntil(
    cache.put(key, response).catch((err) => {
      console.error({
        event: "cache_put_failed",
        type: err instanceof Error ? err.name : "unknown",
      });
    }),
  );
}

function jsonResponse(body: string, cacheControl = "no-cache", etag?: string): Response {
  const headers: Record<string, string> = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": cacheControl,
    "X-Content-Type-Options": "nosniff",
  };
  if (etag) headers.ETag = etag;
  return new Response(body, { headers });
}

function makeVersionedEtag(tag: string, slot: number, rev: number): string {
  return `"${tag}-${slot}-${rev}"`;
}

function ifNoneMatchMatches(request: Request, etag: string): boolean {
  const header = request.headers.get("if-none-match");
  if (!header) return false;
  return header
    .split(",")
    .map((s) => s.trim())
    .some((candidate) => candidate === "*" || candidate === etag || candidate === `W/${etag}`);
}

/**
 * Per-slug event visibility watermark for a published head.
 * Separates real probe completion timestamps (which can cross slot + SLOT on delayed Cron)
 * from statistical tail-slot weight cutoffMs, while guaranteeing uncommitted slot B mutations
 * (opened > watermark or closed > watermark) remain 100% invisible to published slot A.
 */
function getSlugEventWatermark(head: PublishedHead, slug: string): number {
  const svc = head.meta.services[slug];
  if (svc) {
    if (typeof svc.tailCheck?.checked === "number" && Number.isFinite(svc.tailCheck.checked)) {
      return svc.tailCheck.checked;
    }
    const parsed = svc.lastCheck?.checkedAt ? Date.parse(svc.lastCheck.checkedAt) : NaN;
    if (Number.isFinite(parsed)) return parsed;
  }
  return Math.max(head.cutoffMs, head.lastCheckAt ?? head.cutoffMs);
}

function getHeadMaxEventWatermark(head: PublishedHead): number {
  let maxWm = Math.max(head.cutoffMs, head.lastCheckAt ?? head.cutoffMs);
  for (const slug of Object.keys(head.meta.services)) {
    const wm = getSlugEventWatermark(head, slug);
    if (wm > maxWm) maxWm = wm;
  }
  return maxWm;
}

function filterEventsForHead(rows: EventRow[], head: PublishedHead, openOnly: boolean): EventRow[] {
  const out: EventRow[] = [];
  for (const row of rows) {
    const wm = getSlugEventWatermark(head, row.slug);
    if (row.opened > wm) continue;
    const effectiveClosed = row.closed !== null && row.closed <= wm ? row.closed : null;
    if (openOnly && effectiveClosed !== null) continue;
    out.push({ ...row, closed: effectiveClosed });
  }
  out.sort((a, b) => {
    const ac = a.closed !== null ? 1 : 0;
    const bc = b.closed !== null ? 1 : 0;
    if (ac !== bc) return ac - bc;
    return b.opened - a.opened;
  });
  return out.slice(0, 50);
}

function buildRollupFromPoints(slug: string, unit: "hour" | "day", at: number, points: PointRow[]): Rollup | null {
  if (!points.length) return null;
  let n = 0;
  let down = 0;
  let degraded = 0;
  let timed = 0;
  let sum = 0;
  let min: number | null = null;
  let max: number | null = null;
  let code: number | null = null;
  let maxSlot = -1;
  for (const p of points) {
    n++;
    if (p.status === "down") down++;
    else if (p.status === "degraded") degraded++;
    if (p.ms !== null) {
      timed++;
      sum += p.ms;
      min = min === null ? p.ms : Math.min(min, p.ms);
      max = max === null ? p.ms : Math.max(max, p.ms);
    }
    if (p.slot >= maxSlot) {
      maxSlot = p.slot;
      code = p.code;
    }
  }
  return { slug, unit, at, n, down, degraded, timed, sum, min, max, code, downMinutes: 0 };
}

/**
 * C2 defense-in-depth: if service_state.max_slot > head.slot (an uncommitted/partial write
 * mutated the tail hour/day rollup row after head.slot), rebuild ONLY that overlapping tail
 * bucket from raw checks WHERE slot >= tailStart AND slot <= head.slot.
 */
async function sanitizeTailRollupsForSlugs(
  db: D1Database,
  slugs: string[],
  unit: "hour" | "day",
  headSlot: number,
  rollupsBySlug: Map<string, Rollup[]>,
): Promise<void> {
  const unitMs = unit === "hour" ? HOUR : DAY;
  const tailAt = floor(headSlot, unitMs);
  const stmts = slugs.map((slug) =>
    db
      .prepare(
        `SELECT slug, slot, checked, code, ms, error, status FROM checks
         WHERE slug=? AND slot>=? AND slot<=? ORDER BY slot ASC`,
      )
      .bind(slug, tailAt, headSlot),
  );
  const res = await db.batch(stmts);
  for (let i = 0; i < slugs.length; i++) {
    const slug = slugs[i];
    const pts = res[i].results as PointRow[];
    const list = (rollupsBySlug.get(slug) ?? []).filter((r) => r.at < tailAt);
    const cleanTail = buildRollupFromPoints(slug, unit, tailAt, pts);
    if (cleanTail) list.push(cleanTail);
    rollupsBySlug.set(slug, list);
  }
}

type SealedStorePayload = Record<
  string,
  {
    windowStart: number;
    windowStep: number;
    untilDay: number;
    bins: MetricAccumulator[];
  }
>;

type SealedEnvelope = {
  v: number;
  epoch: number;
  firstSig: string;
  data: SealedStorePayload;
};

function computeFirstDaysSignature(head: PublishedHead): string {
  return config.targets
    .map((t) => `${t.slug}:${head.meta.services[t.slug]?.firstDay ?? -1}:${head.meta.services[t.slug]?.liveStart ?? -1}`)
    .join("|");
}

function parseValidSealedEnvelope(
  rawPayload: string | undefined,
  expectedEpoch: number,
  expectedFirstSig: string,
): SealedStorePayload | null {
  if (!rawPayload) return null;
  try {
    const env = JSON.parse(rawPayload) as Partial<SealedEnvelope>;
    if (
      env &&
      env.v === SEALED_SCHEMA_VERSION &&
      env.epoch === expectedEpoch &&
      env.firstSig === expectedFirstSig &&
      env.data &&
      typeof env.data === "object"
    ) {
      return env.data;
    }
  } catch {
    // corrupted/older format -> rebuild cleanly
  }
  return null;
}

type SealedBuildOutcome =
  | { kind: "ok"; data: SealedStorePayload }
  | { kind: "mismatch"; head: PublishedHead }
  | { kind: "unavailable" };

/**
 * Single-builder conditional D1 lease for cold `sealed_periods` construction (R9 + F2):
 * - Reuses `maintenance_state` (already in 0002, zero new migration needed).
 * - Under N concurrent cold requests across multiple isolates, at most ONE owner wins the
 *   conditional lease (`WHERE value_int <= now`), performs the historical scan, and commits
 *   conditionally (`WHERE EXISTS (... owner & unexpired) AND history_epoch = ? AND published_state = (S, R)`),
 *   so neither a stalled/late takeover builder NOR a pre-backfill builder can overwrite newer history!
 * - If `published_state(slot, revision)` or `history_epoch` advances mid-build (e.g. F2 backfill),
 *   returns `{ kind: "mismatch", head }` so caller retries cleanly on the new published version.
 */
async function getOrBuildSealedPeriod(
  db: D1Database,
  range: "year" | "all",
  today: number,
  head: PublishedHead,
  historyEpoch: number,
  clock: Clock,
  existingRaw?: string,
): Promise<SealedBuildOutcome> {
  const firstSig = computeFirstDaysSignature(head);
  const existingValid = parseValidSealedEnvelope(existingRaw, historyEpoch, firstSig);
  if (existingValid) return { kind: "ok", data: existingValid };

  const leaseKey = `seal_lease:${range}:${today}`;
  const owner = crypto.randomUUID();
  const slot = head.slot;
  const revision = head.revision;
  const cutoffMs = head.cutoffMs;

  const tryClaimLease = async (): Promise<boolean> => {
    const now = clock.now();
    const res = await db
      .prepare(
        `INSERT INTO maintenance_state(key, value_int, value_text, updated_at)
         VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(key) DO UPDATE SET
           value_int = excluded.value_int,
           value_text = excluded.value_text,
           updated_at = excluded.updated_at
         WHERE maintenance_state.value_int <= ?4`,
      )
      .bind(leaseKey, now + SEAL_LEASE_TTL_MS, owner, now)
      .run();
    return (res.meta?.changes ?? 0) > 0;
  };

  const readCurrentSealed = async (): Promise<{
    valid: SealedStorePayload | null;
    leaseExpiry: number;
    mismatchHead: PublishedHead | null;
    epochChanged: boolean;
  }> => {
    const res = await db.batch([
      db.prepare("SELECT payload FROM sealed_periods WHERE period_key=? AND utc_day=?").bind(range, today),
      db.prepare("SELECT value_int FROM maintenance_state WHERE key=?").bind(leaseKey),
      db.prepare("SELECT coalesce((SELECT value_int FROM maintenance_state WHERE key='history_epoch'), 0) AS epoch"),
      db.prepare(
        "SELECT slot, revision, cutoff_ms, generated_at, last_check_at, meta_json FROM published_state WHERE id=1",
      ),
    ]);
    const row = res[0].results[0] as { payload: string } | undefined;
    const leaseRow = res[1].results[0] as { value_int: number } | undefined;
    const dbEpoch = (res[2].results[0] as { epoch: number } | undefined)?.epoch ?? 0;
    const dbPub = res[3].results[0] as PublishedStateRow | undefined;

    if (dbPub && (dbPub.slot !== slot || dbPub.revision !== revision)) {
      return {
        valid: null,
        leaseExpiry: leaseRow?.value_int ?? 0,
        mismatchHead: parseHeadRow(dbPub),
        epochChanged: dbEpoch !== historyEpoch,
      };
    }

    return {
      valid: dbEpoch === historyEpoch ? parseValidSealedEnvelope(row?.payload, historyEpoch, firstSig) : null,
      leaseExpiry: leaseRow?.value_int ?? 0,
      mismatchHead: null,
      epochChanged: dbEpoch !== historyEpoch,
    };
  };

  const buildAndCommit = async (): Promise<SealedBuildOutcome> => {
    try {
      // Double-check after acquiring lease: if another builder finished OR backfill/Cron advanced head -> exit!
      const afterClaim = await readCurrentSealed();
      if (afterClaim.mismatchHead) return { kind: "mismatch", head: afterClaim.mismatchHead };
      if (afterClaim.epochChanged) return { kind: "unavailable" };
      if (afterClaim.valid) return { kind: "ok", data: afterClaim.valid };

      const minDay = range === "year" ? today - 364 * DAY : 0;
      const allDaysRes = await db
        .prepare(
          `SELECT slug, unit, at, n, down, degraded, timed, sum, min, max, code, downMinutes
           FROM rollups WHERE unit='day' AND at>=? AND at<? ORDER BY at`,
        )
        .bind(minDay, today)
        .all<Rollup>();
      const closedBySlug = new Map<string, Rollup[]>();
      for (const r of allDaysRes.results) {
        let list = closedBySlug.get(r.slug);
        if (!list) {
          list = [];
          closedBySlug.set(r.slug, list);
        }
        list.push(r);
      }

      const sealedMap: SealedStorePayload = {};
      for (const target of config.targets) {
        const m = head.meta.services[target.slug];
        if (!m) continue;
        sealedMap[target.slug] = buildSealedPrefix({
          key: range,
          first: m.firstDay,
          cutoffMs,
          latestSlotMs: slot,
          liveStart: m.liveStart,
          days: closedBySlug.get(target.slug) ?? [],
        });
      }

      const envelope: SealedEnvelope = {
        v: SEALED_SCHEMA_VERSION,
        epoch: historyEpoch,
        firstSig,
        data: sealedMap,
      };
      const sealedJson = JSON.stringify(envelope);
      const commitNow = clock.now();

      // Conditional commit guarded by active lease ownership + unchanged history_epoch + unchanged published_state (S, R)!
      // Neither a stalled takeover builder NOR a pre-backfill builder can overwrite newer history.
      const commitRes = await db
        .prepare(
          `INSERT INTO sealed_periods(period_key, utc_day, payload)
           SELECT ?1, ?2, ?3
           WHERE EXISTS (
             SELECT 1 FROM maintenance_state
             WHERE key = ?4 AND value_text = ?5 AND value_int > ?6
           )
             AND coalesce((SELECT value_int FROM maintenance_state WHERE key = 'history_epoch'), 0) = ?7
             AND EXISTS (
               SELECT 1 FROM published_state WHERE id = 1 AND slot = ?8 AND revision = ?9
             )
           ON CONFLICT(period_key, utc_day) DO UPDATE SET payload = excluded.payload
           WHERE EXISTS (
             SELECT 1 FROM maintenance_state
             WHERE key = ?4 AND value_text = ?5 AND value_int > ?6
           )
             AND coalesce((SELECT value_int FROM maintenance_state WHERE key = 'history_epoch'), 0) = ?7
             AND EXISTS (
               SELECT 1 FROM published_state WHERE id = 1 AND slot = ?8 AND revision = ?9
             )`,
        )
        .bind(range, today, sealedJson, leaseKey, owner, commitNow, historyEpoch, slot, revision)
        .run();

      if ((commitRes.meta?.changes ?? 0) > 0) {
        return { kind: "ok", data: sealedMap };
      }

      // Commit rejected: check if published head / history_epoch advanced (F2) vs takeover builder won
      const checkAfter = await readCurrentSealed();
      if (checkAfter.mismatchHead) return { kind: "mismatch", head: checkAfter.mismatchHead };
      if (checkAfter.epochChanged) return { kind: "unavailable" };
      if (checkAfter.valid) return { kind: "ok", data: checkAfter.valid };
      return { kind: "unavailable" };
    } finally {
      await db
        .prepare("DELETE FROM maintenance_state WHERE key=?1 AND value_text=?2")
        .bind(leaseKey, owner)
        .run()
        .catch(() => {});
    }
  };

  if (await tryClaimLease()) {
    return buildAndCommit();
  }

  // Waiter path: bounded wait for single builder to finish; abort early if head moved; take over if lease expires
  for (let i = 0; i < SEAL_WAIT_MAX_ATTEMPTS; i++) {
    await new Promise((resolve) => setTimeout(resolve, SEAL_WAIT_STEP_MS));
    const state = await readCurrentSealed();
    if (state.mismatchHead) return { kind: "mismatch", head: state.mismatchHead };
    if (state.epochChanged) return { kind: "unavailable" };
    if (state.valid) return { kind: "ok", data: state.valid };
    if (state.leaseExpiry <= clock.now()) {
      if (await tryClaimLease()) {
        return buildAndCommit();
      }
    }
  }

  // Final check after bounded wait; return unavailable (-> retryable 503 no-store) rather than stampeding D1
  const finalState = await readCurrentSealed();
  if (finalState.mismatchHead) return { kind: "mismatch", head: finalState.mismatchHead };
  if (finalState.valid) return { kind: "ok", data: finalState.valid };
  return { kind: "unavailable" };
}

async function computeOverview(
  db: D1Database,
  _ctx: ExecutionContext,
  head: PublishedHead,
  range: PeriodKey,
  clock: Clock,
): Promise<{ body: string; slot: number; revision: number } | { mismatchHead: PublishedHead } | null> {
  // Fast path: default 'month' overview is prebuilt atomically during Cron (~17 KB, 1 row read!)
  if (range === "month") {
    if (head.overviewMonthRaw) {
      return { body: head.overviewMonthRaw, slot: head.slot, revision: head.revision };
    }
    const row = await db
      .prepare("SELECT slot, revision, payload FROM published_views WHERE view_key='overview:month'")
      .first<{ slot: number; revision: number; payload: string }>();
    if (!row) return null;
    if (row.slot !== head.slot || row.revision !== head.revision) {
      const latest = await readPublishedHead(db);
      if (latest?.kind === "v22") return { mismatchHead: latest.head };
      return null;
    }
    // Synchronously upgrade isolate head cache for THIS exact (slot, revision)
    publishHead({ ...head, overviewMonthRaw: row.payload });
    return { body: row.payload, slot: head.slot, revision: head.revision };
  }

  const slot = head.slot;
  const cutoffMs = head.cutoffMs;
  const maxEventWm = getHeadMaxEventWatermark(head);
  const today = floor(slot, DAY);
  const isoCache = new Map<number, string>();

  if (range === "day" || range === "week") {
    const start = range === "day" ? floor(slot, HOUR) - 23 * HOUR : floor(slot, 6 * HOUR) - 27 * 6 * HOUR;
    const data = await db.batch([
      db.prepare("SELECT slot, revision, cutoff_ms, generated_at, last_check_at, meta_json FROM published_state WHERE id=1"),
      db.prepare("SELECT coalesce(max(last_slot), -1) AS max_slot FROM service_state"),
      db.prepare(
        `SELECT slug, unit, at, n, down, degraded, timed, sum, min, max, code, downMinutes
         FROM rollups WHERE unit='hour' AND at>=? AND at<? ORDER BY at`,
      ).bind(start, slot + SLOT),
      db.prepare(
        `SELECT id, slug, opened, closed FROM incidents
         WHERE opened <= ?1 ORDER BY opened DESC LIMIT 100`,
      ).bind(maxEventWm),
    ]);

    const verified = data[0].results[0] as PublishedStateRow | undefined;
    if (!verified) return null;
    if (verified.slot !== head.slot || verified.revision !== head.revision) {
      return { mismatchHead: parseHeadRow(verified) };
    }
    const maxSlot = (data[1].results[0] as { max_slot: number } | undefined)?.max_slot ?? -1;

    const hourlyBySlug = new Map<string, Rollup[]>();
    for (const r of data[2].results as Rollup[]) {
      let list = hourlyBySlug.get(r.slug);
      if (!list) {
        list = [];
        hourlyBySlug.set(r.slug, list);
      }
      list.push(r);
    }

    if (maxSlot > head.slot) {
      await sanitizeTailRollupsForSlugs(
        db,
        config.targets.map((t) => t.slug),
        "hour",
        head.slot,
        hourlyBySlug,
      );
    }

    const openEvents = filterEventsForHead(data[3].results as EventRow[], head, true).map((e) =>
      formatIncident(e, isoCache),
    );
    const perServiceSpans: TimeSpanTupleV3[][] = [];
    const partialServices: Array<Omit<OverviewServiceV3, "axisIndex">> = [];

    for (const target of config.targets) {
      const m = head.meta.services[target.slug];
      if (!m) continue;
      const hours = hourlyBySlug.get(target.slug) ?? [];
      const out = buildSinglePeriod(
        {
          slug: target.slug,
          end: cutoffMs,
          latestSlot: slot,
          first: m.firstDay,
          liveStart: m.liveStart,
          days: [],
          hours,
          tailCheck: m.tailCheck,
          isoCache,
        },
        range,
        false,
      );
      const pres = getServicePresentationMeta(target.slug);
      perServiceSpans.push(out.spans);
      partialServices.push({
        slug: target.slug,
        name: target.name,
        groupId: pres.groupId,
        groupLabel: pres.groupLabel,
        description: pres.description,
        iconUrl: target.iconUrl,
        iconFit: pres.iconFit,
        hostname: target.hostname,
        visitUrl: target.visitUrl,
        status: m.status,
        lastCheck: m.lastCheck,
        startTime: cachedIso(m.firstDay, isoCache),
        metric: out.metric,
        buckets: out.tuples,
      });
    }

    const { axes, indices } = buildAxisTable(perServiceSpans);
    const payload: OverviewResponseV3 = {
      schemaVersion: 3,
      view: "overview",
      source: "cloudflare-worker",
      publishedSlot: head.slot,
      revision: head.revision,
      generatedAt: cachedIso(head.generatedAt, isoCache),
      lastCheckAt: head.lastCheckAt !== null ? cachedIso(head.lastCheckAt, isoCache) : null,
      intervalSeconds: SLOT / 1000,
      range,
      site: config.site,
      axes,
      services: partialServices.map((s, i) => ({ ...s, axisIndex: indices[i] })),
      openIncidentCount: openEvents.length,
      openIncidents: openEvents,
    };
    return { body: JSON.stringify(payload), slot: head.slot, revision: head.revision };
  }

  // 'year' or 'all': use single-builder D1-leased sealed_periods for closed UTC days (< today) + today's 9 rows only!
  const firstBatch = await db.batch([
    db.prepare("SELECT slot, revision, cutoff_ms, generated_at, last_check_at, meta_json FROM published_state WHERE id=1"),
    db.prepare("SELECT coalesce(max(last_slot), -1) AS max_slot FROM service_state"),
    db.prepare("SELECT payload FROM sealed_periods WHERE period_key=? AND utc_day=?").bind(range, today),
    db.prepare("SELECT value_int FROM maintenance_state WHERE key='history_epoch'"),
    db.prepare(
      `SELECT slug, unit, at, n, down, degraded, timed, sum, min, max, code, downMinutes
       FROM rollups WHERE unit='day' AND at=?`,
    ).bind(today),
    db.prepare(
      `SELECT id, slug, opened, closed FROM incidents
       WHERE opened <= ?1 ORDER BY opened DESC LIMIT 100`,
    ).bind(maxEventWm),
  ]);

  const verified = firstBatch[0].results[0] as PublishedStateRow | undefined;
  if (!verified) return null;
  if (verified.slot !== head.slot || verified.revision !== head.revision) {
    return { mismatchHead: parseHeadRow(verified) };
  }
  const maxSlot = (firstBatch[1].results[0] as { max_slot: number } | undefined)?.max_slot ?? -1;
  const sealedRow = firstBatch[2].results[0] as { payload: string } | undefined;
  const historyEpoch = (firstBatch[3].results[0] as { value_int: number } | undefined)?.value_int ?? 0;

  const dailyBySlug = new Map<string, Rollup[]>();
  for (const r of firstBatch[4].results as Rollup[]) {
    let list = dailyBySlug.get(r.slug);
    if (!list) {
      list = [];
      dailyBySlug.set(r.slug, list);
    }
    list.push(r);
  }

  const sealedOutcome = await getOrBuildSealedPeriod(
    db,
    range,
    today,
    head,
    historyEpoch,
    clock,
    sealedRow?.payload,
  );
  if (sealedOutcome.kind === "mismatch") return { mismatchHead: sealedOutcome.head };
  if (sealedOutcome.kind !== "ok") return null;
  const sealedMap = sealedOutcome.data;

  if (maxSlot > head.slot) {
    await sanitizeTailRollupsForSlugs(
      db,
      config.targets.map((t) => t.slug),
      "day",
      head.slot,
      dailyBySlug,
    );
  }

  const openEvents = filterEventsForHead(firstBatch[5].results as EventRow[], head, true).map((e) =>
    formatIncident(e, isoCache),
  );
  const perServiceSpans: TimeSpanTupleV3[][] = [];
  const partialServices: Array<Omit<OverviewServiceV3, "axisIndex">> = [];

  for (const target of config.targets) {
    const m = head.meta.services[target.slug];
    if (!m) continue;
    const out = buildSinglePeriod(
      {
        slug: target.slug,
        end: cutoffMs,
        latestSlot: slot,
        first: m.firstDay,
        liveStart: m.liveStart,
        days: dailyBySlug.get(target.slug) ?? [],
        tailCheck: m.tailCheck,
        sealedPrefix: sealedMap[target.slug],
        isoCache,
      },
      range,
      false,
    );
    const pres = getServicePresentationMeta(target.slug);
    perServiceSpans.push(out.spans);
    partialServices.push({
      slug: target.slug,
      name: target.name,
      groupId: pres.groupId,
      groupLabel: pres.groupLabel,
      description: pres.description,
      iconUrl: target.iconUrl,
      iconFit: pres.iconFit,
      hostname: target.hostname,
      visitUrl: target.visitUrl,
      status: m.status,
      lastCheck: m.lastCheck,
      startTime: cachedIso(m.firstDay, isoCache),
      metric: out.metric,
      buckets: out.tuples,
    });
  }

  const { axes, indices } = buildAxisTable(perServiceSpans);
  const payload: OverviewResponseV3 = {
    schemaVersion: 3,
    view: "overview",
    source: "cloudflare-worker",
    publishedSlot: head.slot,
    revision: head.revision,
    generatedAt: cachedIso(head.generatedAt, isoCache),
    lastCheckAt: head.lastCheckAt !== null ? cachedIso(head.lastCheckAt, isoCache) : null,
    intervalSeconds: SLOT / 1000,
    range,
    site: config.site,
    axes,
    services: partialServices.map((s, i) => ({ ...s, axisIndex: indices[i] })),
    openIncidentCount: openEvents.length,
    openIncidents: openEvents,
  };
  return { body: JSON.stringify(payload), slot: head.slot, revision: head.revision };
}

async function computeHeartbeats(
  db: D1Database,
  head: PublishedHead,
): Promise<{ body: string; slot: number; revision: number } | { mismatchHead: PublishedHead } | null> {
  const data = await db.batch([
    db.prepare("SELECT slot, revision, cutoff_ms, generated_at, last_check_at, meta_json FROM published_state WHERE id=1"),
    ...config.targets.map((t) =>
      db
        .prepare(
          `SELECT slug, slot, checked, code, ms, error, status FROM checks
           WHERE slug=? AND slot<=? ORDER BY slot DESC LIMIT 36`,
        )
        .bind(t.slug, head.slot),
    ),
  ]);
  const verified = data[0].results[0] as PublishedStateRow | undefined;
  if (!verified) return null;
  if (verified.slot !== head.slot || verified.revision !== head.revision) {
    return { mismatchHead: parseHeadRow(verified) };
  }

  const services: Record<string, HeartbeatTupleV3[]> = {};
  for (let i = 0; i < config.targets.length; i++) {
    const slug = config.targets[i].slug;
    const rows = data[1 + i].results as PointRow[];
    services[slug] = rows.map((r) =>
      r.error ? [r.slot, r.checked, r.status, r.code, r.ms, r.error] : [r.slot, r.checked, r.status, r.code, r.ms],
    );
  }
  const isoCache = new Map<number, string>();
  const payload: HeartbeatsResponseV3 = {
    schemaVersion: 3,
    view: "heartbeats",
    source: "cloudflare-worker",
    publishedSlot: head.slot,
    revision: head.revision,
    generatedAt: cachedIso(head.generatedAt, isoCache),
    lastCheckAt: head.lastCheckAt !== null ? cachedIso(head.lastCheckAt, isoCache) : null,
    limit: 36,
    services,
  };
  return { body: JSON.stringify(payload), slot: head.slot, revision: head.revision };
}

async function computeIncidents(
  db: D1Database,
  head: PublishedHead,
): Promise<{ body: string; slot: number; revision: number } | { mismatchHead: PublishedHead } | null> {
  const maxEventWm = getHeadMaxEventWatermark(head);
  const data = await db.batch([
    db.prepare("SELECT slot, revision, cutoff_ms, generated_at, last_check_at, meta_json FROM published_state WHERE id=1"),
    db
      .prepare(
        `SELECT id, slug, opened, closed FROM incidents
         WHERE opened <= ?1 ORDER BY opened DESC LIMIT 100`,
      )
      .bind(maxEventWm),
  ]);
  const verified = data[0].results[0] as PublishedStateRow | undefined;
  if (!verified) return null;
  if (verified.slot !== head.slot || verified.revision !== head.revision) {
    return { mismatchHead: parseHeadRow(verified) };
  }

  const isoCache = new Map<number, string>();
  const incidents = [
    ...filterEventsForHead(data[1].results as EventRow[], head, false).map((e) =>
      formatIncident(e, isoCache),
    ),
    ...closedHistoricalIncidents,
  ];
  const payload: IncidentsResponseV2 = {
    schemaVersion: 2,
    publishedSlot: head.slot,
    revision: head.revision,
    generatedAt: cachedIso(head.generatedAt, isoCache),
    incidents,
  };
  return { body: JSON.stringify(payload), slot: head.slot, revision: head.revision };
}

function emptyMetric(): PeriodMetric {
  return {
    uptimePct: null,
    coveragePct: null,
    avgMs: null,
    minMs: null,
    maxMs: null,
    p75Ms: null,
    p95Ms: null,
    sampleCount: 0,
    expectedSamples: 0,
  };
}

function computeNearestRankFromMsRows(
  msRows: Array<{ ms: number | null }>,
  expectedSampleCount: number,
): { p75Ms: number | null; p95Ms: number | null } {
  if (msRows.length !== expectedSampleCount || msRows.length === 0) {
    return { p75Ms: null, p95Ms: null };
  }
  let countValid = 0;
  for (let i = 0; i < msRows.length; i++) {
    const v = msRows[i].ms;
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) countValid++;
  }
  if (countValid === 0) return { p75Ms: null, p95Ms: null };
  const arr = new Float64Array(countValid);
  let j = 0;
  for (let i = 0; i < msRows.length; i++) {
    const v = msRows[i].ms;
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) arr[j++] = v;
  }
  arr.sort();
  return {
    p75Ms: arr[Math.max(0, Math.min(countValid - 1, Math.ceil(countValid * 0.75) - 1))],
    p95Ms: arr[Math.max(0, Math.min(countValid - 1, Math.ceil(countValid * 0.95) - 1))],
  };
}

/**
 * Lightweight V3 single-service detail (`GET /api/v3/services/:slug?range=...`):
 * - Returns strictly the requested `range` metric + timeline + series + weighted bounded trend (<= 180 pts)
 *   + service metadata + scoped incidents, without fabricating empty arrays for other ranges.
 */
async function computeServiceDetailV3(
  db: D1Database,
  head: PublishedHead,
  slug: string,
  range: PeriodKey,
): Promise<{ body: string; slot: number; revision: number } | { mismatchHead: PublishedHead } | null> {
  const target = TARGET_BY_SLUG.get(slug);
  const m = head.meta.services[slug];
  if (!target || !m) return null;

  const slot = head.slot;
  const cutoffMs = head.cutoffMs;
  const win = getPeriodWindow(range, {
    first: m.firstDay,
    cutoffMs,
    latestSlotMs: slot,
    liveStart: m.liveStart,
    hasHighFreqSource: true,
  });

  const aggregated = range !== "day";
  const unit: "hour" | "day" = range === "day" || range === "week" ? "hour" : "day";
  const needPercentileQuery = range !== "day" && win.slotLimit - win.start <= 30 * DAY;

  const statements: D1PreparedStatement[] = [
    db.prepare("SELECT slot, revision, cutoff_ms, generated_at, last_check_at, meta_json FROM published_state WHERE id=1"),
    db.prepare("SELECT coalesce(max(last_slot), -1) AS max_slot FROM service_state"),
    db
      .prepare(
        `SELECT slug, slot, checked, code, ms, error, status FROM checks
         WHERE slug=? AND slot>=? AND slot<? ORDER BY slot DESC LIMIT ?`,
      )
      .bind(slug, win.start, win.slotLimit, aggregated ? 36 : 288),
    db
      .prepare(
        `SELECT slug, unit, at, n, down, degraded, timed, sum, min, max, code, downMinutes
         FROM rollups WHERE slug=? AND unit=? AND at>=? AND at<? ORDER BY at ASC`,
      )
      .bind(slug, unit, win.start, win.slotLimit),
    db
      .prepare(
        `SELECT id, slug, opened, closed FROM incidents
         WHERE slug=?1 AND opened <= ?2 ORDER BY opened DESC LIMIT 40`,
      )
      .bind(slug, getSlugEventWatermark(head, slug)),
  ];

  if (needPercentileQuery) {
    statements.push(
      db
        .prepare("SELECT ms FROM checks WHERE slug=? AND slot>=? AND slot<?")
        .bind(slug, win.start, win.slotLimit),
    );
  }

  const data = await db.batch(statements);
  const verified = data[0].results[0] as PublishedStateRow | undefined;
  if (!verified) return null;
  if (verified.slot !== head.slot || verified.revision !== head.revision) {
    return { mismatchHead: parseHeadRow(verified) };
  }

  const maxSlot = (data[1].results[0] as { max_slot: number } | undefined)?.max_slot ?? -1;
  const seriesRows = data[2].results as PointRow[];
  const rollupRows = data[3].results as Rollup[];
  const incidentRows = data[4].results as EventRow[];

  const rollupsBySlug = new Map<string, Rollup[]>([[slug, rollupRows]]);
  if (maxSlot > head.slot) {
    await sanitizeTailRollupsForSlugs(db, [slug], unit, head.slot, rollupsBySlug);
  }
  const cleanRollups = rollupsBySlug.get(slug) ?? [];

  const isoCache = new Map<number, string>();
  const series = seriesRows.map((r) => sample(r, isoCache));

  const periodOut = buildSinglePeriod(
    {
      slug,
      end: cutoffMs,
      latestSlot: slot,
      first: m.firstDay,
      liveStart: m.liveStart,
      days: unit === "day" ? cleanRollups : [],
      hours: unit === "hour" ? cleanRollups : undefined,
      tailCheck: m.tailCheck,
      isoCache,
    },
    range,
    true,
  );

  const metric: PeriodMetric = { ...periodOut.metric };
  if (range === "day") {
    const pct = computeNearestRankFromMsRows(seriesRows, metric.sampleCount);
    metric.p75Ms = pct.p75Ms;
    metric.p95Ms = pct.p95Ms;
  } else if (needPercentileQuery) {
    const pct = computeNearestRankFromMsRows(
      data[5].results as Array<{ ms: number | null }>,
      metric.sampleCount,
    );
    metric.p75Ms = pct.p75Ms;
    metric.p95Ms = pct.p95Ms;
  }

  const pres = getServicePresentationMeta(slug);
  const response: ServiceDetailResponseV3 = {
    schemaVersion: 3,
    view: "service-detail",
    source: "cloudflare-worker",
    publishedSlot: head.slot,
    revision: head.revision,
    generatedAt: cachedIso(head.generatedAt, isoCache),
    range,
    service: {
      slug,
      name: target.name,
      groupId: pres.groupId,
      groupLabel: pres.groupLabel,
      description: pres.description,
      iconUrl: target.iconUrl,
      iconFit: pres.iconFit,
      hostname: target.hostname,
      visitUrl: target.visitUrl,
      monitorUrl: target.monitorUrl,
      expectedStatusCodes: target.expectedStatusCodes,
      status: m.status,
      lastCheck: m.lastCheck,
      startTime: cachedIso(m.firstDay, isoCache),
    },
    metric,
    timeline: periodOut.buckets,
    series,
    incidents: [
      ...filterEventsForHead(incidentRows, head, false)
        .slice(0, 20)
        .map((e) => formatIncident(e, isoCache)),
      ...closedHistoricalIncidents.filter((inc) => inc.affectedSlugs?.includes(slug)),
    ],
  };

  if (aggregated) {
    response.trend = buildWeightedTrendFromRollups({
      slug,
      unitMs: unit === "hour" ? HOUR : DAY,
      rollups: cleanRollups,
      liveStart: m.liveStart,
      latestSlot: slot,
      cutoffMs,
      tailCheck: m.tailCheck,
      maxPoints: MAX_ALL_TREND_POINTS,
      isoCache,
    });
  }

  return { body: JSON.stringify(response), slot: head.slot, revision: head.revision };
}

/**
 * Full V2 single-service detail (`GET /api/services/:slug?range=...`):
 * - Restores 100% V2 compatibility: populates ALL 5 `metrics` & ALL 5 `timelines` + recent `heartbeats`
 *   for ONLY the target `slug` (matching `/api/status` value-for-value, with P75/P95 populated only on
 *   the selected `range`), while preserving original V2 `hour` (week) / `day` (month/year/all) trend resolution.
 * - For `day`/`week`/`month`, reuses `sealed_periods` for `year` & `all` timelines so V2 detail reads
 *   ONLY 30d daily rollups instead of scanning multi-year history! For `year`/`all`, reads the target
 *   slug's daily rollups on `rollups_slug_unit_at` as needed for full V2 daily `trend.points`.
 */
async function computeServiceDetailV2(
  db: D1Database,
  head: PublishedHead,
  slug: string,
  range: PeriodKey,
  clock: Clock,
): Promise<{ body: string; slot: number; revision: number } | { mismatchHead: PublishedHead } | null> {
  const target = TARGET_BY_SLUG.get(slug);
  const m = head.meta.services[slug];
  if (!target || !m) return null;

  const slot = head.slot;
  const cutoffMs = head.cutoffMs;
  const today = floor(slot, DAY);
  const monthStart = today - 29 * DAY;
  const win = getPeriodWindow(range, {
    first: m.firstDay,
    cutoffMs,
    latestSlotMs: slot,
    liveStart: m.liveStart,
    hasHighFreqSource: true,
  });

  const aggregated = range !== "day";
  const trendUnit: "hour" | "day" = range === "week" ? "hour" : "day";
  const needFullDailyScan = range === "year" || range === "all";
  const needPercentileQuery = range !== "day" && win.slotLimit - win.start <= 30 * DAY;
  const weekHourStart = floor(slot, 6 * HOUR) - 27 * 6 * HOUR;

  const statements: D1PreparedStatement[] = [
    db.prepare("SELECT slot, revision, cutoff_ms, generated_at, last_check_at, meta_json FROM published_state WHERE id=1"),
    db.prepare("SELECT coalesce(max(last_slot), -1) AS max_slot FROM service_state"),
    db
      .prepare(
        `SELECT slug, slot, checked, code, ms, error, status FROM checks
         WHERE slug=? AND slot>=? AND slot<? ORDER BY slot DESC LIMIT ?`,
      )
      .bind(slug, win.start, win.slotLimit, aggregated ? 36 : 288),
    db
      .prepare(
        `SELECT slug, unit, at, n, down, degraded, timed, sum, min, max, code, downMinutes
         FROM rollups WHERE slug=? AND unit='hour' AND at>=? AND at<? ORDER BY at ASC`,
      )
      .bind(slug, weekHourStart, slot + SLOT),
    db
      .prepare(
        `SELECT slug, unit, at, n, down, degraded, timed, sum, min, max, code, downMinutes
         FROM rollups WHERE slug=? AND unit='day' AND at>=? AND at<? ORDER BY at ASC`,
      )
      .bind(slug, needFullDailyScan ? 0 : monthStart, slot + SLOT),
    db
      .prepare(
        `SELECT id, slug, opened, closed FROM incidents
         WHERE slug=?1 AND opened <= ?2 ORDER BY opened DESC LIMIT 40`,
      )
      .bind(slug, getSlugEventWatermark(head, slug)),
  ];

  const needSeparateHeartbeats = range === "day" && win.start > m.liveStart;
  if (needSeparateHeartbeats) {
    statements.push(
      db
        .prepare(
          `SELECT slug, slot, checked, code, ms, error, status FROM checks
           WHERE slug=? AND slot<=? ORDER BY slot DESC LIMIT 36`,
        )
        .bind(slug, slot),
    );
  }

  if (needPercentileQuery) {
    statements.push(
      db
        .prepare("SELECT ms FROM checks WHERE slug=? AND slot>=? AND slot<?")
        .bind(slug, win.start, win.slotLimit),
    );
  }

  if (!needFullDailyScan) {
    statements.push(
      db.prepare("SELECT payload FROM sealed_periods WHERE period_key='year' AND utc_day=?").bind(today),
      db.prepare("SELECT payload FROM sealed_periods WHERE period_key='all' AND utc_day=?").bind(today),
      db.prepare("SELECT value_int FROM maintenance_state WHERE key='history_epoch'"),
    );
  }

  const data = await db.batch(statements);
  const verified = data[0].results[0] as PublishedStateRow | undefined;
  if (!verified) return null;
  if (verified.slot !== head.slot || verified.revision !== head.revision) {
    return { mismatchHead: parseHeadRow(verified) };
  }

  const maxSlot = (data[1].results[0] as { max_slot: number } | undefined)?.max_slot ?? -1;
  const seriesRows = data[2].results as PointRow[];
  const hourRows = data[3].results as Rollup[];
  const dayRows = data[4].results as Rollup[];
  const incidentRows = data[5].results as EventRow[];

  let idx = 6;
  const heartbeatRows = needSeparateHeartbeats ? (data[idx++].results as PointRow[]) : seriesRows.slice(0, 36);
  const msRows = needPercentileQuery ? (data[idx++].results as Array<{ ms: number | null }>) : null;
  let sealedYear: SealedStorePayload | null = null;
  let sealedAll: SealedStorePayload | null = null;
  if (!needFullDailyScan) {
    const yearRaw = (data[idx++].results[0] as { payload: string } | undefined)?.payload;
    const allRaw = (data[idx++].results[0] as { payload: string } | undefined)?.payload;
    const historyEpoch = (data[idx++].results[0] as { value_int: number } | undefined)?.value_int ?? 0;
    const [yearOutRes, allOutRes] = await Promise.all([
      getOrBuildSealedPeriod(db, "year", today, head, historyEpoch, clock, yearRaw),
      getOrBuildSealedPeriod(db, "all", today, head, historyEpoch, clock, allRaw),
    ]);
    if (yearOutRes.kind === "mismatch") return { mismatchHead: yearOutRes.head };
    if (allOutRes.kind === "mismatch") return { mismatchHead: allOutRes.head };
    if (yearOutRes.kind !== "ok" || allOutRes.kind !== "ok") return null;
    sealedYear = yearOutRes.data;
    sealedAll = allOutRes.data;
  }

  const hourlyBySlug = new Map<string, Rollup[]>([[slug, hourRows]]);
  const dailyBySlug = new Map<string, Rollup[]>([[slug, dayRows]]);
  if (maxSlot > head.slot) {
    await Promise.all([
      sanitizeTailRollupsForSlugs(db, [slug], "hour", head.slot, hourlyBySlug),
      sanitizeTailRollupsForSlugs(db, [slug], "day", head.slot, dailyBySlug),
    ]);
  }
  const cleanHours = hourlyBySlug.get(slug) ?? [];
  const cleanDays = dailyBySlug.get(slug) ?? [];
  const todayDays = cleanDays.filter((r) => r.at >= today);

  const isoCache = new Map<number, string>();
  const series = seriesRows.map((r) => sample(r, isoCache));
  const heartbeats = heartbeatRows.map((r) => sample(r, isoCache));

  const dayOut = buildSinglePeriod(
    { slug, end: cutoffMs, latestSlot: slot, first: m.firstDay, liveStart: m.liveStart, days: [], hours: cleanHours, tailCheck: m.tailCheck, isoCache },
    "day",
    true,
  );
  const weekOut = buildSinglePeriod(
    { slug, end: cutoffMs, latestSlot: slot, first: m.firstDay, liveStart: m.liveStart, days: [], hours: cleanHours, tailCheck: m.tailCheck, isoCache },
    "week",
    true,
  );
  const monthOut = buildSinglePeriod(
    { slug, end: cutoffMs, latestSlot: slot, first: m.firstDay, liveStart: m.liveStart, days: cleanDays, hours: cleanHours, tailCheck: m.tailCheck, isoCache },
    "month",
    true,
  );
  const yearOut = buildSinglePeriod(
    {
      slug,
      end: cutoffMs,
      latestSlot: slot,
      first: m.firstDay,
      liveStart: m.liveStart,
      days: sealedYear ? todayDays : cleanDays,
      hours: cleanHours,
      tailCheck: m.tailCheck,
      sealedPrefix: sealedYear?.[slug],
      isoCache,
    },
    "year",
    true,
  );
  const allOut = buildSinglePeriod(
    {
      slug,
      end: cutoffMs,
      latestSlot: slot,
      first: m.firstDay,
      liveStart: m.liveStart,
      days: sealedAll ? todayDays : cleanDays,
      hours: cleanHours,
      tailCheck: m.tailCheck,
      sealedPrefix: sealedAll?.[slug],
      isoCache,
    },
    "all",
    true,
  );

  const periods = {
    metrics: {
      day: dayOut.metric,
      week: weekOut.metric,
      month: monthOut.metric,
      year: yearOut.metric,
      all: allOut.metric,
    },
    timelines: {
      day: dayOut.buckets,
      week: weekOut.buckets,
      month: monthOut.buckets,
      year: yearOut.buckets,
      all: allOut.buckets,
    },
  };

  // Clone ONLY the selected range metric branch to attach raw-sample nearest-rank P75/P95
  const selectedMetric: PeriodMetric = { ...periods.metrics[range] };
  if (range === "day") {
    const pct = computeNearestRankFromMsRows(seriesRows, selectedMetric.sampleCount);
    selectedMetric.p75Ms = pct.p75Ms;
    selectedMetric.p95Ms = pct.p95Ms;
  } else if (msRows) {
    const pct = computeNearestRankFromMsRows(msRows, selectedMetric.sampleCount);
    selectedMetric.p75Ms = pct.p75Ms;
    selectedMetric.p95Ms = pct.p95Ms;
  }
  const metrics: Record<PeriodKey, PeriodMetric> = {
    ...periods.metrics,
    [range]: selectedMetric,
  };

  const pres = getServicePresentationMeta(slug);
  const service: StatusServiceV2 = {
    slug,
    name: target.name,
    groupId: pres.groupId,
    groupLabel: pres.groupLabel,
    description: pres.description,
    iconUrl: target.iconUrl,
    iconFit: pres.iconFit,
    hostname: target.hostname,
    visitUrl: target.visitUrl,
    monitorUrl: target.monitorUrl,
    expectedStatusCodes: target.expectedStatusCodes,
    status: m.status,
    lastCheck: m.lastCheck,
    startTime: cachedIso(m.firstDay, isoCache),
    metrics,
    timelines: periods.timelines,
    heartbeats,
  };

  const response: ServiceDetailResponseV2 = {
    schemaVersion: 2,
    source: "cloudflare-worker",
    publishedSlot: head.slot,
    revision: head.revision,
    generatedAt: cachedIso(head.generatedAt, isoCache),
    range,
    service,
    series,
    incidents: [
      ...filterEventsForHead(incidentRows, head, false)
        .slice(0, 20)
        .map((e) => formatIncident(e, isoCache)),
      ...closedHistoricalIncidents.filter((inc) => inc.affectedSlugs?.includes(slug)),
    ],
  };

  if (aggregated) {
    const trendRollups = (trendUnit === "hour" ? cleanHours : cleanDays).filter(
      (r) => r.at >= win.start && r.at < win.slotLimit,
    );
    response.trend = buildWeightedTrendFromRollups({
      slug,
      unitMs: trendUnit === "hour" ? HOUR : DAY,
      rollups: trendRollups,
      liveStart: m.liveStart,
      latestSlot: slot,
      cutoffMs,
      tailCheck: m.tailCheck,
      // V2 preserves full original hour (week) / day (month/year/all) time resolution
      isoCache,
    });
  }

  return { body: JSON.stringify(response), slot: head.slot, revision: head.revision };
}

/**
 * Legacy full V2 `GET /api/status` assembled on demand + Edge Cached (zero Cron double-write,
 * zero 330 KB isolate heap retention). Reuses D1-leased `sealed_periods` for closed days (< today)
 * on `year`/`all` so cold `/api/status` stays O(1) w.r.t. multi-year history (~2.1k vs 11.7k rows!).
 * Also reused by rollback.ts one-shot recovery preparation.
 */
export async function computeLegacyStatusV2ForRollback(
  db: D1Database,
  head: PublishedHead,
  clock: Clock = systemClock,
): Promise<{ body: string; slot: number; revision: number } | { mismatchHead: PublishedHead } | null> {
  return computeLegacyStatusV2(db, head, clock);
}

async function computeLegacyStatusV2(
  db: D1Database,
  head: PublishedHead,
  clock: Clock,
): Promise<{ body: string; slot: number; revision: number } | { mismatchHead: PublishedHead } | null> {
  const slot = head.slot;
  const cutoffMs = head.cutoffMs;
  const today = floor(slot, DAY);
  const monthStart = today - 29 * DAY;
  const weekHourStart = floor(slot, 6 * HOUR) - 27 * 6 * HOUR;

  const data = await db.batch([
    db.prepare("SELECT slot, revision, cutoff_ms, generated_at, last_check_at, meta_json FROM published_state WHERE id=1"),
    db.prepare("SELECT coalesce(max(last_slot), -1) AS max_slot FROM service_state"),
    db
      .prepare(
        `SELECT slug, unit, at, n, down, degraded, timed, sum, min, max, code, downMinutes
         FROM rollups WHERE unit='hour' AND at>=? AND at<? ORDER BY at`,
      )
      .bind(weekHourStart, slot + SLOT),
    db
      .prepare(
        `SELECT slug, unit, at, n, down, degraded, timed, sum, min, max, code, downMinutes
         FROM rollups WHERE unit='day' AND at>=? AND at<? ORDER BY at`,
      )
      .bind(monthStart, slot + SLOT),
    db
      .prepare(
        `SELECT id, slug, opened, closed FROM incidents
         WHERE opened <= ?1 ORDER BY opened DESC LIMIT 100`,
      )
      .bind(getHeadMaxEventWatermark(head)),
    db.prepare("SELECT payload FROM sealed_periods WHERE period_key='year' AND utc_day=?").bind(today),
    db.prepare("SELECT payload FROM sealed_periods WHERE period_key='all' AND utc_day=?").bind(today),
    db.prepare("SELECT value_int FROM maintenance_state WHERE key='history_epoch'"),
    ...config.targets.map((t) =>
      db
        .prepare(
          `SELECT slug, slot, checked, code, ms, error, status FROM checks
           WHERE slug=? AND slot<=? ORDER BY slot DESC LIMIT 36`,
        )
        .bind(t.slug, slot),
    ),
  ]);

  const verified = data[0].results[0] as PublishedStateRow | undefined;
  if (!verified) return null;
  if (verified.slot !== head.slot || verified.revision !== head.revision) {
    return { mismatchHead: parseHeadRow(verified) };
  }
  const maxSlot = (data[1].results[0] as { max_slot: number } | undefined)?.max_slot ?? -1;

  const yearRaw = (data[5].results[0] as { payload: string } | undefined)?.payload;
  const allRaw = (data[6].results[0] as { payload: string } | undefined)?.payload;
  const historyEpoch = (data[7].results[0] as { value_int: number } | undefined)?.value_int ?? 0;
  const [yearOutRes, allOutRes] = await Promise.all([
    getOrBuildSealedPeriod(db, "year", today, head, historyEpoch, clock, yearRaw),
    getOrBuildSealedPeriod(db, "all", today, head, historyEpoch, clock, allRaw),
  ]);
  if (yearOutRes.kind === "mismatch") return { mismatchHead: yearOutRes.head };
  if (allOutRes.kind === "mismatch") return { mismatchHead: allOutRes.head };
  if (yearOutRes.kind !== "ok" || allOutRes.kind !== "ok") return null;
  const sealedYear = yearOutRes.data;
  const sealedAll = allOutRes.data;

  const hourlyBySlug = new Map<string, Rollup[]>();
  for (const r of data[2].results as Rollup[]) {
    let list = hourlyBySlug.get(r.slug);
    if (!list) {
      list = [];
      hourlyBySlug.set(r.slug, list);
    }
    list.push(r);
  }
  const dailyBySlug = new Map<string, Rollup[]>();
  for (const r of data[3].results as Rollup[]) {
    let list = dailyBySlug.get(r.slug);
    if (!list) {
      list = [];
      dailyBySlug.set(r.slug, list);
    }
    list.push(r);
  }

  if (maxSlot > head.slot) {
    const slugs = config.targets.map((t) => t.slug);
    await Promise.all([
      sanitizeTailRollupsForSlugs(db, slugs, "hour", head.slot, hourlyBySlug),
      sanitizeTailRollupsForSlugs(db, slugs, "day", head.slot, dailyBySlug),
    ]);
  }

  const isoCache = new Map<number, string>();
  const services: StatusServiceV2[] = config.targets.map((target, i) => {
    const { slug } = target;
    const m = head.meta.services[slug];
    const pointRows = data[8 + i].results as PointRow[];
    const heartbeats = pointRows.map((r) => sample(r, isoCache));
    const first = m?.firstDay ?? slot;
    const liveStart = m?.liveStart ?? slot;
    const pres = getServicePresentationMeta(slug);
    const slugHours = hourlyBySlug.get(slug) ?? [];
    const slugMonthDays = dailyBySlug.get(slug) ?? [];
    const slugTodayDays = slugMonthDays.filter((r) => r.at >= today);

    const dayOut = buildSinglePeriod(
      { slug, end: cutoffMs, latestSlot: slot, first, liveStart, days: [], hours: slugHours, tailCheck: m?.tailCheck, isoCache },
      "day",
      true,
    );
    const weekOut = buildSinglePeriod(
      { slug, end: cutoffMs, latestSlot: slot, first, liveStart, days: [], hours: slugHours, tailCheck: m?.tailCheck, isoCache },
      "week",
      true,
    );
    const monthOut = buildSinglePeriod(
      { slug, end: cutoffMs, latestSlot: slot, first, liveStart, days: slugMonthDays, hours: slugHours, tailCheck: m?.tailCheck, isoCache },
      "month",
      true,
    );
    const yearOut = buildSinglePeriod(
      { slug, end: cutoffMs, latestSlot: slot, first, liveStart, days: slugTodayDays, hours: slugHours, tailCheck: m?.tailCheck, sealedPrefix: sealedYear[slug], isoCache },
      "year",
      true,
    );
    const allOut = buildSinglePeriod(
      { slug, end: cutoffMs, latestSlot: slot, first, liveStart, days: slugTodayDays, hours: slugHours, tailCheck: m?.tailCheck, sealedPrefix: sealedAll[slug], isoCache },
      "all",
      true,
    );

    return {
      ...target,
      ...pres,
      status: m?.status ?? heartbeats[0]?.status ?? "unknown",
      heartbeats,
      startTime: cachedIso(first, isoCache),
      lastCheck: m?.lastCheck ?? {
        checkedAt: heartbeats[0]?.checkedAt ?? null,
        latencyMs: heartbeats[0]?.latencyMs ?? null,
        code: heartbeats[0]?.code ?? null,
      },
      metrics: {
        day: dayOut.metric,
        week: weekOut.metric,
        month: monthOut.metric,
        year: yearOut.metric,
        all: allOut.metric,
      },
      timelines: {
        day: dayOut.buckets,
        week: weekOut.buckets,
        month: monthOut.buckets,
        year: yearOut.buckets,
        all: allOut.buckets,
      },
    };
  });

  const payload: StatusResponseV2 = {
    schemaVersion: 2,
    source: "cloudflare-worker",
    probeLabel: "Cloudflare",
    publishedSlot: head.slot,
    revision: head.revision,
    generatedAt: cachedIso(head.generatedAt, isoCache),
    lastCheckAt: head.lastCheckAt !== null ? cachedIso(head.lastCheckAt, isoCache) : null,
    intervalSeconds: SLOT / 1000,
    repo: config.repo,
    site: config.site,
    services,
    incidents: [
      ...filterEventsForHead(data[4].results as EventRow[], head, false).map((e) =>
        formatIncident(e, isoCache),
      ),
      ...closedHistoricalIncidents,
    ],
  };
  return { body: JSON.stringify(payload), slot: head.slot, revision: head.revision };
}

/**
 * D1-backed legacy bridge (0002 applied before first V2.2 Cron, OR post-rollback re-upgrade
 * where old Worker advanced snapshots(id=1) to C > published_state=B):
 * - Uses snapshots(id=1) as the consistent published version anchor (`legacySlot`), NEVER
 *   fabricating truncated 36-heartbeat arrays as full day/month series or missing month trends!
 * - Queries matching D1 checks, rollups & incidents strictly bounded to `legacySlot` with
 *   uncommitted-tail sanitization if max(service_state.last_slot) > legacySlot.
 */
async function serveLegacyBridge(
  db: D1Database,
  request: Request,
  route: "overview" | "heartbeats" | "incidents" | "status" | "detail-v2" | "detail-v3",
  range: PeriodKey,
  slug: string | null,
  legacySlot: number,
  legacyPayload: string,
  parsed: StatusResponseV2,
): Promise<Response> {
  const etag = makeVersionedEtag(`leg-${route}-${slug ?? ""}-${range}`, legacySlot, 1);
  if (ifNoneMatchMatches(request, etag)) {
    return new Response(null, { status: 304, headers: { "Cache-Control": "no-cache", ETag: etag } });
  }

  if (route === "status") {
    return jsonResponse(legacyPayload, "no-cache", etag);
  }
  if (route === "incidents") {
    return jsonResponse(
      JSON.stringify({
        schemaVersion: 2,
        publishedSlot: legacySlot,
        revision: 1,
        generatedAt: parsed.generatedAt,
        incidents: parsed.incidents,
      }),
      "no-cache",
      etag,
    );
  }
  if (route === "heartbeats") {
    const services: Record<string, HeartbeatTupleV3[]> = {};
    for (const s of parsed.services) {
      services[s.slug] = (s.heartbeats || []).slice(0, 36).map((h, i) => {
        const ms = Date.parse(h.checkedAt) || legacySlot - i * SLOT;
        return [ms, ms, h.status, h.code, h.latencyMs];
      });
    }
    const resp: HeartbeatsResponseV3 = {
      schemaVersion: 3,
      view: "heartbeats",
      source: parsed.source,
      publishedSlot: legacySlot,
      revision: 1,
      generatedAt: parsed.generatedAt,
      lastCheckAt: parsed.lastCheckAt,
      limit: 36,
      services,
    };
    return jsonResponse(JSON.stringify(resp), "no-cache", etag);
  }
  if (route === "overview") {
    const perSpans: TimeSpanTupleV3[][] = [];
    const partial: Array<Omit<OverviewServiceV3, "axisIndex">> = [];
    for (const s of parsed.services) {
      const tl = s.timelines[range] || [];
      if (!tl.length) return failure(503);
      perSpans.push(tl.map((b) => [Date.parse(b.startAt) || 0, Date.parse(b.endAt) || 0] as TimeSpanTupleV3));
      partial.push({
        slug: s.slug,
        name: s.name,
        groupId: s.groupId,
        groupLabel: s.groupLabel,
        description: s.description,
        iconUrl: s.iconUrl,
        iconFit: s.iconFit,
        hostname: s.hostname,
        visitUrl: s.visitUrl,
        status: s.status,
        lastCheck: s.lastCheck,
        startTime: s.startTime,
        metric: s.metrics[range],
        buckets: tl.map((b) => [
          b.status,
          b.uptimePct,
          b.coveragePct,
          b.avgMs,
          b.maxMs,
          b.lastCode,
          b.sampleCount,
          b.expectedSamples,
          b.downMinutes,
        ]),
      });
    }
    const { axes, indices } = buildAxisTable(perSpans);
    const openIncidents = parsed.incidents.filter((i) => i.state === "open");
    const resp: OverviewResponseV3 = {
      schemaVersion: 3,
      view: "overview",
      source: parsed.source,
      publishedSlot: legacySlot,
      revision: 1,
      generatedAt: parsed.generatedAt,
      lastCheckAt: parsed.lastCheckAt,
      intervalSeconds: parsed.intervalSeconds,
      range,
      site: parsed.site,
      axes,
      services: partial.map((s, i) => ({ ...s, axisIndex: indices[i] })),
      openIncidentCount: openIncidents.length,
      openIncidents,
    };
    return jsonResponse(JSON.stringify(resp), "no-cache", etag);
  }

  if ((route === "detail-v2" || route === "detail-v3") && slug) {
    const baseSvc = parsed.services.find((s) => s.slug === slug);
    const target = TARGET_BY_SLUG.get(slug);
    if (!baseSvc || !target) return failure(404);
    const tlRange = baseSvc.timelines[range];
    if (!Array.isArray(tlRange) || !tlRange.length) return failure(503);
    const winStart = Date.parse(tlRange[0].startAt);
    if (!Number.isFinite(winStart)) return failure(503);
    const winSlotLimit = legacySlot + SLOT;
    const aggregated = range !== "day";
    const unit: "hour" | "day" = range === "week" ? "hour" : "day";
    const needPercentileQuery = range !== "day" && winSlotLimit - winStart <= 30 * DAY;

    const svcCheckedMs = baseSvc.lastCheck?.checkedAt ? Date.parse(baseSvc.lastCheck.checkedAt) : NaN;
    const watermarkMs = Number.isFinite(svcCheckedMs)
      ? svcCheckedMs
      : Date.parse(parsed.lastCheckAt ?? parsed.generatedAt) || legacySlot + SLOT;
    const cutoffMs = Math.min(legacySlot + SLOT, Math.max(legacySlot, watermarkMs));

    const stmts: D1PreparedStatement[] = [
      db.prepare("SELECT slot FROM snapshots WHERE id=1"),
      db.prepare("SELECT first_slot, last_slot FROM service_state WHERE slug=?").bind(slug),
      db.prepare("SELECT coalesce(max(last_slot), -1) AS max_slot FROM service_state"),
      db
        .prepare(
          `SELECT slug, slot, checked, code, ms, error, status FROM checks
           WHERE slug=? AND slot>=? AND slot<? ORDER BY slot DESC LIMIT ?`,
        )
        .bind(slug, winStart, winSlotLimit, aggregated ? 36 : 288),
      db
        .prepare(
          `SELECT slug, unit, at, n, down, degraded, timed, sum, min, max, code, downMinutes
           FROM rollups WHERE slug=? AND unit=? AND at>=? AND at<? ORDER BY at ASC`,
        )
        .bind(slug, unit, winStart, winSlotLimit),
      db
        .prepare(
          `SELECT id, slug, opened, closed FROM incidents
           WHERE slug=? AND opened <= ? ORDER BY opened DESC LIMIT 40`,
        )
        .bind(slug, watermarkMs),
    ];
    if (needPercentileQuery) {
      stmts.push(
        db
          .prepare("SELECT ms FROM checks WHERE slug=? AND slot>=? AND slot<?")
          .bind(slug, winStart, winSlotLimit),
      );
    }

    const data = await db.batch(stmts);
    const verifiedSnap = data[0].results[0] as { slot: number } | undefined;
    if (!verifiedSnap || verifiedSnap.slot !== legacySlot) {
      return failure(503);
    }
    const stateRow = data[1].results[0] as { first_slot: number; last_slot: number } | undefined;
    const maxSlot = (data[2].results[0] as { max_slot: number } | undefined)?.max_slot ?? -1;
    const seriesRows = data[3].results as PointRow[];
    const rollupRows = data[4].results as Rollup[];
    const incidentRows = data[5].results as EventRow[];

    const rollupsBySlug = new Map<string, Rollup[]>([[slug, rollupRows]]);
    if (maxSlot > legacySlot) {
      await sanitizeTailRollupsForSlugs(db, [slug], unit, legacySlot, rollupsBySlug);
    }
    const cleanRollups = rollupsBySlug.get(slug) ?? [];

    const isoCache = new Map<number, string>();
    const series = seriesRows.map((r) => sample(r, isoCache));

    // Attach P75/P95 strictly from real D1 raw checks when complete
    const baseMetric = baseSvc.metrics[range];
    const clonedMetric: PeriodMetric = { ...baseMetric };
    if (range === "day") {
      const pct = computeNearestRankFromMsRows(seriesRows, clonedMetric.sampleCount);
      clonedMetric.p75Ms = pct.p75Ms;
      clonedMetric.p95Ms = pct.p95Ms;
    } else if (needPercentileQuery) {
      const pct = computeNearestRankFromMsRows(
        data[6].results as Array<{ ms: number | null }>,
        clonedMetric.sampleCount,
      );
      clonedMetric.p75Ms = pct.p75Ms;
      clonedMetric.p95Ms = pct.p95Ms;
    }

    const tailPoint = seriesRows.find((r) => r.slot === legacySlot);
    const tailCheck: TailCheckInput | undefined = tailPoint
      ? {
          slot: legacySlot,
          checked: tailPoint.checked,
          status: tailPoint.status,
          latencyMs: tailPoint.ms,
          code: tailPoint.code,
        }
      : undefined;

    const trend = aggregated
      ? buildWeightedTrendFromRollups({
          slug,
          unitMs: unit === "hour" ? HOUR : DAY,
          rollups: cleanRollups,
          liveStart: stateRow?.first_slot,
          latestSlot: legacySlot,
          cutoffMs,
          tailCheck,
          maxPoints: route === "detail-v3" ? MAX_ALL_TREND_POINTS : undefined,
          isoCache,
        })
      : undefined;

    const filteredIncidents = incidentRows
      .filter((r) => r.opened <= watermarkMs)
      .map((r) => ({ ...r, closed: r.closed !== null && r.closed <= watermarkMs ? r.closed : null }))
      .sort((a, b) => (a.closed !== null ? 1 : 0) - (b.closed !== null ? 1 : 0) || b.opened - a.opened)
      .slice(0, 20)
      .map((e) => formatIncident(e, isoCache));

    const scopedIncidents = [
      ...filteredIncidents,
      ...closedHistoricalIncidents.filter((inc) => inc.affectedSlugs?.includes(slug)),
    ];

    if (route === "detail-v3") {
      const { metrics: _m, timelines: _t, heartbeats: _h, ...metaSvc } = baseSvc;
      const resp: ServiceDetailResponseV3 = {
        schemaVersion: 3,
        view: "service-detail",
        source: parsed.source,
        publishedSlot: legacySlot,
        revision: 1,
        generatedAt: parsed.generatedAt,
        range,
        service: metaSvc,
        metric: clonedMetric,
        timeline: tlRange,
        series,
        ...(trend ? { trend } : {}),
        incidents: scopedIncidents,
      };
      return jsonResponse(JSON.stringify(resp), "no-cache", etag);
    }

    const resp: ServiceDetailResponseV2 = {
      schemaVersion: 2,
      source: parsed.source,
      publishedSlot: legacySlot,
      revision: 1,
      generatedAt: parsed.generatedAt,
      range,
      service: {
        ...baseSvc,
        metrics: { ...baseSvc.metrics, [range]: clonedMetric },
      },
      series,
      ...(trend ? { trend } : {}),
      incidents: scopedIncidents,
    };
    return jsonResponse(JSON.stringify(resp), "no-cache", etag);
  }
  return failure(404);
}

async function respond(
  request: Request,
  db: D1Database,
  ctx: ExecutionContext,
  clock: Clock,
): Promise<Response> {
  if (request.method !== "GET") return failure(405);
  const url = new URL(request.url);
  const pathname = url.pathname;

  let route: "overview" | "heartbeats" | "incidents" | "status" | "detail-v2" | "detail-v3";
  let slug: string | null = null;
  let range: PeriodKey = "month";

  const detailV3Match = /^\/api\/v3\/services\/([a-z0-9-]+)$/.exec(pathname);
  const detailV2Match = /^\/api\/services\/([a-z0-9-]+)$/.exec(pathname);
  if (detailV3Match) {
    slug = detailV3Match[1];
    if (!TARGET_BY_SLUG.has(slug)) return failure(404);
    const rawRange = url.searchParams.get("range") ?? "day";
    if (!RANGES.includes(rawRange as PeriodKey)) return failure(400);
    range = rawRange as PeriodKey;
    route = "detail-v3";
  } else if (detailV2Match) {
    slug = detailV2Match[1];
    if (!TARGET_BY_SLUG.has(slug)) return failure(404);
    const rawRange = url.searchParams.get("range") ?? "day";
    if (!RANGES.includes(rawRange as PeriodKey)) return failure(400);
    range = rawRange as PeriodKey;
    route = "detail-v2";
  } else if (pathname === "/api/overview") {
    const rawRange = url.searchParams.get("range") ?? "month";
    if (!RANGES.includes(rawRange as PeriodKey)) return failure(400);
    range = rawRange as PeriodKey;
    route = "overview";
  } else if (pathname === "/api/heartbeats") {
    route = "heartbeats";
  } else if (pathname === "/api/incidents") {
    route = "incidents";
  } else if (pathname === "/api/status") {
    route = "status";
  } else {
    return failure(404);
  }

  const headRes = await readPublishedHead(db);
  if (!headRes || headRes.kind === "corrupted_legacy") return failure(503);
  if (headRes.kind === "legacy") {
    return serveLegacyBridge(
      db,
      request,
      route,
      range,
      slug,
      headRes.slot,
      headRes.payload,
      headRes.parsed,
    );
  }

  const cache = caches.default;
  const makeCacheMeta = (slot: number, rev: number): { key: string; etag: string } => {
    switch (route) {
      case "overview":
        return {
          key: `${CACHE_ORIGIN}/f3/overview?range=${range}&slot=${slot}&rev=${rev}`,
          etag: makeVersionedEtag(`f3-ov-${range}`, slot, rev),
        };
      case "heartbeats":
        return {
          key: `${CACHE_ORIGIN}/f3/heartbeats?slot=${slot}&rev=${rev}`,
          etag: makeVersionedEtag("f3-hb", slot, rev),
        };
      case "incidents":
        return {
          key: `${CACHE_ORIGIN}/f2/incidents?slot=${slot}&rev=${rev}`,
          etag: makeVersionedEtag("f2-inc", slot, rev),
        };
      case "status":
        return {
          key: `${CACHE_ORIGIN}/f2/status?slot=${slot}&rev=${rev}`,
          etag: makeVersionedEtag("f2-st", slot, rev),
        };
      case "detail-v2":
        return {
          key: `${CACHE_ORIGIN}/f2/service-full?slug=${slug}&range=${range}&slot=${slot}&rev=${rev}`,
          etag: makeVersionedEtag(`f2-dt-${slug}-${range}`, slot, rev),
        };
      case "detail-v3":
        return {
          key: `${CACHE_ORIGIN}/f3/service-detail?slug=${slug}&range=${range}&slot=${slot}&rev=${rev}`,
          etag: makeVersionedEtag(`f3-dt-${slug}-${range}`, slot, rev),
        };
    }
  };

  let activeHead = headRes.head;
  for (let attempt = 0; attempt < 2; attempt++) {
    const { key: cacheKey, etag } = makeCacheMeta(activeHead.slot, activeHead.revision);
    if (ifNoneMatchMatches(request, etag)) {
      return new Response(null, { status: 304, headers: { "Cache-Control": "no-cache", ETag: etag } });
    }
    const cached = await safeCacheMatch(cache, cacheKey);
    if (cached) {
      const out = new Response(cached.body, cached);
      out.headers.set("Cache-Control", "no-cache");
      out.headers.set("ETag", etag);
      return out;
    }

    let result:
      | { body: string; slot: number; revision: number }
      | { mismatchHead: PublishedHead }
      | null = null;

    if (route === "overview") {
      result = await computeOverview(db, ctx, activeHead, range, clock);
    } else if (route === "heartbeats") {
      result = await computeHeartbeats(db, activeHead);
    } else if (route === "incidents") {
      result = await computeIncidents(db, activeHead);
    } else if (route === "status") {
      result = await computeLegacyStatusV2(db, activeHead, clock);
    } else if (route === "detail-v2" && slug) {
      result = await computeServiceDetailV2(db, activeHead, slug, range, clock);
    } else if (route === "detail-v3" && slug) {
      result = await computeServiceDetailV3(db, activeHead, slug, range);
    }

    if (!result) return failure(503);
    if ("mismatchHead" in result) {
      activeHead = result.mismatchHead;
      continue;
    }

    const verified = makeCacheMeta(result.slot, result.revision);
    if (ifNoneMatchMatches(request, verified.etag)) {
      return new Response(null, {
        status: 304,
        headers: { "Cache-Control": "no-cache", ETag: verified.etag },
      });
    }
    const edgeResp = jsonResponse(result.body, "public, max-age=300", verified.etag);
    safeCachePut(ctx, cache, verified.key, edgeResp.clone());
    return jsonResponse(result.body, "no-cache", verified.etag);
  }

  return failure(503);
}

export function createWorkerHandler(options?: { clock?: Clock }): ExportedHandler<Env> {
  const clock = options?.clock ?? systemClock;
  return {
    async scheduled(controller, env) {
      await collect(
        env.DB,
        controller.scheduledTime,
        (published: PublishedCommitResult) => {
          publishHead({
            slot: published.slot,
            revision: published.revision,
            cutoffMs: published.cutoffMs,
            generatedAt: published.generatedAt,
            lastCheckAt: published.lastCheckAt,
            meta: published.meta,
            overviewMonthRaw: published.overviewMonthRaw,
          });
        },
        clock,
      );
    },
    async fetch(request, env, ctx) {
      try {
        return await respond(request, env.DB, ctx, clock);
      } catch (e) {
        console.error({ event: "read_failed", type: e instanceof Error ? e.name : "unknown" });
        return failure(503);
      }
    },
  };
}

export default createWorkerHandler();
