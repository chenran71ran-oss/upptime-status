import {
  DAY,
  HOUR,
  SLOT,
  buildSinglePeriod,
  cachedIso,
  floor,
  type TailCheckInput,
  type Totals,
} from "../../shared/periods.ts";
import type {
  HeartbeatSample,
  IncidentV2,
  LastCheckSummary,
  OverviewResponseV3,
  OverviewServiceV3,
  ServiceStatus,
  TimeSpanTupleV3,
} from "../../shared/contracts.ts";
import { getServicePresentationMeta } from "../../shared/services.ts";
import config from "./targets.json" with { type: "json" };

export type Target = (typeof config.targets)[number];
export type Rollup = Totals & { slug: string; unit: "hour" | "day" };
export type StateRow = { slug: string; first_slot: number; last_slot: number };
export type EventRow = { id: number; slug: string; opened: number; closed: number | null };
export type PointRow = {
  slug: string;
  slot: number;
  checked: number;
  status: HeartbeatSample["status"];
  code: number | null;
  ms: number | null;
  error: string | null;
};

export interface PublishedServiceMeta {
  firstDay: number;
  liveStart: number;
  lastSlot: number;
  status: ServiceStatus;
  lastCheck: LastCheckSummary;
  tailCheck: TailCheckInput;
  openIncident: boolean;
}

export interface PublishedMeta {
  services: Record<string, PublishedServiceMeta>;
}

export interface PublishedCommitResult {
  slot: number;
  revision: number;
  cutoffMs: number;
  generatedAt: number;
  lastCheckAt: number | null;
  meta: PublishedMeta;
  overviewMonthRaw: string;
}

type ProbeResult = {
  code: number | null;
  ms: number | null;
  error: string | null;
  ok: boolean;
  colo: string | null;
  checkedAt: number;
};

type CheckRow = {
  slug: string;
  checked: number;
  code: number | null;
  ms: number | null;
  error: string | null;
  status: "up" | "degraded" | "down";
  retryCode: number | null;
  retryMs: number | null;
  retryError: string | null;
};

const MAX_CONCURRENCY = 5;
const PROBE_TIMEOUT_MS = 5000;
const RETRY_DELAY_MS = 1500;
const PRUNE_CHECKS_BATCH = 500;
const PRUNE_ROLLUPS_BATCH = 200;

export type Clock = { now(): number };
export const systemClock: Clock = { now: () => Date.now() };

export const closedHistoricalIncidents: IncidentV2[] = (config.incidents as IncidentV2[]).filter(
  (i) => i.state === "closed",
);

async function probe(target: Target, clock: Clock): Promise<ProbeResult> {
  const started = clock.now();
  const ac = new AbortController();
  const timer = setTimeout(() => {
    ac.abort(new DOMException("The operation timed out.", "TimeoutError"));
  }, PROBE_TIMEOUT_MS);
  let response: Response | undefined;

  try {
    response = await fetch(target.monitorUrl, {
      method: "GET",
      redirect: "manual",
      cache: "no-store",
      signal: ac.signal,
    });
    const finished = clock.now();
    const ms = Math.max(0, finished - started);
    const code = response.status;
    const ray = response.headers.get("cf-ray");
    const colo = ray ? ray.split("-")[1] ?? null : null;
    return {
      code,
      ms,
      error: null,
      ok: target.expectedStatusCodes.includes(code),
      colo,
      checkedAt: finished,
    };
  } catch (error) {
    const finished = clock.now();
    const errName = ac.signal.aborted
      ? "TimeoutError"
      : error instanceof Error
      ? error.name
      : "NetworkError";
    return {
      code: null,
      ms: null,
      error: errName,
      ok: false,
      colo: null,
      checkedAt: finished,
    };
  } finally {
    clearTimeout(timer);
    if (response?.body) {
      await response.body.cancel().catch(() => {});
    }
  }
}

async function mapBounded<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  if (!items.length) return [];
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(limit, items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        const idx = nextIndex++;
        results[idx] = await fn(items[idx]);
      }
    }),
  );
  return results;
}

async function checkAll(
  targets: Target[],
  clock: Clock,
): Promise<{ rows: CheckRow[]; colos: string[] }> {
  if (!targets.length) return { rows: [], colos: [] };

  // Phase 1: bounded-concurrency initial probe (<= 5 in-flight; fast targets never stall behind slow ones)
  const initial = await mapBounded(targets, MAX_CONCURRENCY, async (target) => ({
    target,
    first: await probe(target, clock),
  }));

  // Phase 2: single shared confirmation delay + bounded retry ONLY for Phase-1 failures
  const failedItems = initial.filter((item) => !item.first.ok);
  const retries = new Map<string, ProbeResult>();
  if (failedItems.length) {
    await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
    const retried = await mapBounded(failedItems, MAX_CONCURRENCY, async (item) => ({
      slug: item.target.slug,
      result: await probe(item.target, clock),
    }));
    for (const r of retried) retries.set(r.slug, r.result);
  }

  const colos = new Set<string>();
  const rows: CheckRow[] = initial.map(({ target, first }) => {
    if (first.colo) colos.add(first.colo);
    const retry = first.ok ? null : retries.get(target.slug) ?? null;
    if (retry?.colo) colos.add(retry.colo);
    // checkedAt reflects THIS service's actual completion time (not a shared post-retry Date.now())
    const checked = first.ok ? first.checkedAt : retry?.checkedAt ?? first.checkedAt;
    return {
      slug: target.slug,
      checked,
      code: first.code,
      ms: first.ms,
      error: first.error,
      status: first.ok ? "up" : retry?.ok ? "degraded" : "down",
      retryCode: retry?.code ?? null,
      retryMs: retry?.ms ?? null,
      retryError: retry?.error ?? null,
    };
  });
  return { rows, colos: [...colos] };
}

export function sample(row: PointRow, isoCache?: Map<number, string>): HeartbeatSample {
  return {
    id: `${row.slug}-${row.slot}`,
    checkedAt: isoCache ? cachedIso(row.checked, isoCache) : new Date(row.checked).toISOString(),
    status: row.status,
    code: row.code,
    latencyMs: row.ms,
    errorType: row.error,
  };
}

export function formatIncident(row: EventRow, isoCache: Map<number, string>): IncidentV2 {
  const target = config.targets.find((t) => t.slug === row.slug);
  const createdAt = cachedIso(row.opened, isoCache);
  const closedAt = row.closed === null ? null : cachedIso(row.closed, isoCache);
  return {
    number: -row.id,
    affectedSlugs: [row.slug],
    title: `${target?.name ?? row.slug} 服务中断`,
    state: closedAt ? "closed" : "open",
    createdAt,
    closedAt,
    updatedAt: closedAt ?? createdAt,
    comments: 0,
    htmlUrl: "",
    labels: [],
    bodyPreview: closedAt ? "检测已恢复正常。" : "连续两次检测未通过，正在持续检测。",
  };
}

const insertChecksSql = `
  INSERT INTO checks
  SELECT value->>'slug', ?1, value->>'checked', value->>'code', value->>'ms',
    value->>'error', value->>'status', value->>'retryCode', value->>'retryMs', value->>'retryError'
  FROM json_each(?2)
  WHERE NOT EXISTS (SELECT 1 FROM service_state WHERE slug=value->>'slug' AND last_slot>=?1)
`;

function foldCheckIntoRollups(
  map: Map<string, Rollup[]>,
  row: CheckRow,
  unit: "hour" | "day",
  at: number,
): void {
  let list = map.get(row.slug);
  if (!list) {
    list = [];
    map.set(row.slug, list);
  }
  const existing = list.find((r) => r.at === at);
  const isDown = row.status === "down" ? 1 : 0;
  const isDegraded = row.status === "degraded" ? 1 : 0;
  const hasMs = row.ms !== null ? 1 : 0;
  const msVal = row.ms ?? 0;

  if (existing) {
    existing.n += 1;
    existing.down += isDown;
    existing.degraded += isDegraded;
    existing.timed += hasMs;
    existing.sum += msVal;
    if (row.ms !== null) {
      existing.min = existing.min === null ? row.ms : Math.min(existing.min, row.ms);
      existing.max = existing.max === null ? row.ms : Math.max(existing.max, row.ms);
    }
    existing.code = row.code;
  } else {
    list.push({
      slug: row.slug,
      unit,
      at,
      n: 1,
      down: isDown,
      degraded: isDegraded,
      timed: hasMs,
      sum: msVal,
      min: row.ms,
      max: row.ms,
      code: row.code,
      downMinutes: 0,
    });
    list.sort((a, b) => a.at - b.at);
  }
}

export function isConstraintError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /CONSTRAINT|UNIQUE|CHECK constraint failed/i.test(msg);
}

export interface MonthOverviewBuildInput {
  slot: number;
  revision: number;
  cutoffMs: number;
  generatedAtMs: number;
  lastCheckAtMs: number | null;
  dailyBySlug: Map<string, Rollup[]>;
  minDayBySlug: Map<string, number>;
  openIncidents: IncidentV2[];
  perServiceBase: Record<
    string,
    {
      liveStart: number;
      status: ServiceStatus;
      lastCheck: LastCheckSummary;
      tailCheck: TailCheckInput;
      openIncident: boolean;
    }
  >;
}

/**
 * Pure shared builder for `published_state.meta_json` and prebuilt `published_views['overview:month']`.
 * Used identically by both `collect()` (new slot revision=1) and `applyHistoricalBackfill()`
 * (same-slot revision=R+1), ensuring identical period math, `firstDay` boundaries, and serialization.
 */
export function buildMonthOverviewAndMeta(input: MonthOverviewBuildInput): {
  metaObj: PublishedMeta;
  metaRaw: string;
  overviewMonth: OverviewResponseV3;
  overviewMonthRaw: string;
} {
  const { slot, revision, cutoffMs, generatedAtMs, lastCheckAtMs, dailyBySlug, minDayBySlug, openIncidents, perServiceBase } =
    input;
  const isoCache = new Map<number, string>();
  const perServiceSpans: TimeSpanTupleV3[][] = [];
  const partialServices: Array<Omit<OverviewServiceV3, "axisIndex">> = [];
  const metaServices: Record<string, PublishedServiceMeta> = {};

  for (const target of config.targets) {
    const { slug } = target;
    const base = perServiceBase[slug];
    if (!base) continue;
    const { liveStart, status, lastCheck, tailCheck, openIncident } = base;
    const days = dailyBySlug.get(slug) ?? [];
    const minHistoric = minDayBySlug.get(slug);
    const first = Math.min(liveStart, minHistoric ?? liveStart, days[0]?.at ?? liveStart);

    const monthOut = buildSinglePeriod(
      {
        slug,
        end: cutoffMs,
        latestSlot: slot,
        first,
        liveStart,
        days,
        tailCheck,
        isoCache,
      },
      "month",
      false,
    );

    const metaPresentation = getServicePresentationMeta(slug);
    perServiceSpans.push(monthOut.spans);
    partialServices.push({
      slug,
      name: target.name,
      groupId: metaPresentation.groupId,
      groupLabel: metaPresentation.groupLabel,
      description: metaPresentation.description,
      iconUrl: target.iconUrl,
      iconFit: metaPresentation.iconFit,
      hostname: target.hostname,
      visitUrl: target.visitUrl,
      status,
      lastCheck,
      startTime: cachedIso(first, isoCache),
      metric: monthOut.metric,
      buckets: monthOut.tuples,
    });

    metaServices[slug] = {
      firstDay: floor(first, DAY),
      liveStart,
      lastSlot: slot,
      status,
      lastCheck,
      tailCheck,
      openIncident,
    };
  }

  const { axes, indices } = buildAxisTable(perServiceSpans);
  const servicesV3: OverviewServiceV3[] = partialServices.map((s, i) => ({
    ...s,
    axisIndex: indices[i],
  }));

  const overviewMonth: OverviewResponseV3 = {
    schemaVersion: 3,
    view: "overview",
    source: "cloudflare-worker",
    publishedSlot: slot,
    revision,
    generatedAt: cachedIso(generatedAtMs, isoCache),
    lastCheckAt: lastCheckAtMs !== null ? cachedIso(lastCheckAtMs, isoCache) : null,
    intervalSeconds: SLOT / 1000,
    range: "month",
    site: config.site,
    axes,
    services: servicesV3,
    openIncidentCount: openIncidents.length,
    openIncidents,
  };

  const metaObj: PublishedMeta = { services: metaServices };
  return {
    metaObj,
    metaRaw: JSON.stringify(metaObj),
    overviewMonth,
    overviewMonthRaw: JSON.stringify(overviewMonth),
  };
}

/**
 * Deduplicates identical UTC TimeSpanTupleV3[] axes across services so 9 services on
 * day/week/month share a single axis (axisIndex = 0).
 */
export function buildAxisTable(perServiceSpans: TimeSpanTupleV3[][]): {
  axes: TimeSpanTupleV3[][];
  indices: number[];
} {
  const axes: TimeSpanTupleV3[][] = [];
  const keyToIndex = new Map<string, number>();
  const indices: number[] = new Array(perServiceSpans.length);

  for (let i = 0; i < perServiceSpans.length; i++) {
    const spans = perServiceSpans[i];
    const first = spans[0];
    const last = spans[spans.length - 1];
    const key = `${spans.length}:${first ? `${first[0]}-${first[1]}` : ""}:${last ? `${last[0]}-${last[1]}` : ""}`;
    let idx = keyToIndex.get(key);
    if (idx === undefined) {
      idx = axes.length;
      axes.push(spans);
      keyToIndex.set(key, idx);
    }
    indices[i] = idx;
  }
  return { axes, indices };
}

/**
 * Atomic single-batch Cron collector (Status V2.2):
 * 1. Bounded pre-read (~11 rows); skips duplicate/late slots cleanly.
 * 2. Bounded-concurrency probing (<= 5) with per-probe checkedAt & shared 1.5s retry for failures.
 * 3. O(1) bounded D1 read (<= ~340 rows even at 3y DB scale: 30d daily rollups + covering min(at) + incidents).
 * 4. Pure-JS folding + single-batch OCC atomic commit of published_state, published_views('overview:month'),
 *    checks (firing 0001 record_check trigger in the same transaction), and catch-up bounded pruning.
 */
export async function collect(
  db: D1Database,
  scheduledTime: number,
  onPublished?: (published: PublishedCommitResult) => void,
  clock: Clock = systemClock,
): Promise<void> {
  const startedAt = clock.now();
  const slot = floor(scheduledTime, SLOT);
  const today = floor(slot, DAY);
  const monthStart = today - 29 * DAY;

  let cachedProbedRows: Map<string, CheckRow> | null = null;
  let cachedColos: string[] = [];

  for (let attempt = 0; attempt < 2; attempt++) {
    // Phase 1: Lightweight pre-read (~11 rows)
    const pre = await db.batch([
      db.prepare("SELECT slug, first_slot, last_slot FROM service_state"),
      db.prepare("SELECT slot, revision FROM published_state WHERE id=1"),
      db.prepare("SELECT value_int FROM maintenance_state WHERE key='prune_at'"),
    ]);
    const preStates = pre[0].results as StateRow[];
    const prePubSlot = (pre[1].results[0] as { slot: number; revision: number } | undefined)?.slot ?? -1;
    const pruneAt = (pre[2].results[0] as { value_int: number } | undefined)?.value_int ?? 0;

    let preMaxLastSlot = -1;
    for (const s of preStates) {
      if (s.last_slot > preMaxLastSlot) preMaxLastSlot = s.last_slot;
    }

    // Late or already-published slot: exit cleanly without probing or rewriting
    if (prePubSlot >= slot || preMaxLastSlot > slot) {
      console.log({ event: "snapshot", slot, sampled: 0, skipped: true });
      return;
    }

    const preStateMap = new Map(preStates.map((s) => [s.slug, s]));
    const due = config.targets.filter((t) => (preStateMap.get(t.slug)?.last_slot ?? -1) < slot);

    // Phase 2: Probe only on attempt 0 for due targets (never double-probe on OCC retry)
    if (cachedProbedRows === null) {
      const { rows, colos } = await checkAll(due, clock);
      cachedProbedRows = new Map(rows.map((r) => [r.slug, r]));
      cachedColos = colos;
    }

    // Phase 3: Consistent bounded DB read for month overview + OCC baseline (O(1) w.r.t. multi-year history)
    const missingFromProbes = config.targets.filter((t) => !cachedProbedRows!.has(t.slug));
    const readBatch = [
      db.prepare("SELECT slug, first_slot, last_slot FROM service_state"),
      db.prepare("SELECT slot, revision FROM published_state WHERE id=1"),
      db.prepare(
        `SELECT slug, unit, at, n, down, degraded, timed, sum, min, max, code, downMinutes
         FROM rollups WHERE unit='day' AND at>=? ORDER BY at`,
      ).bind(monthStart),
      db.prepare(
        "SELECT id, slug, opened, closed FROM incidents WHERE closed IS NULL ORDER BY opened DESC LIMIT 50",
      ),
      db.prepare("SELECT coalesce(max(id), 0) AS max_id FROM incidents"),
      db.prepare("SELECT coalesce((SELECT value_int FROM maintenance_state WHERE key='history_epoch'), 0) AS epoch"),
      ...config.targets.map((t) =>
        db.prepare("SELECT min(at) AS min_at FROM rollups WHERE slug=? AND unit='day'").bind(t.slug),
      ),
      ...missingFromProbes.map((t) =>
        db.prepare(
          "SELECT slug, slot, checked, code, ms, error, status FROM checks WHERE slug=? AND slot<=? ORDER BY slot DESC LIMIT 1",
        ).bind(t.slug, slot),
      ),
    ];

    const readRes = await db.batch(readBatch);
    const stateBefore = readRes[0].results as StateRow[];
    const pubRowBefore = readRes[1].results[0] as { slot: number; revision: number } | undefined;
    const pubSlotBefore = pubRowBefore?.slot ?? -1;
    const pubRevBefore = pubRowBefore?.revision ?? 0;
    const stateCountBefore = stateBefore.length;
    const historyEpochBefore = (readRes[5].results[0] as { epoch: number } | undefined)?.epoch ?? 0;

    let maxLastSlotBefore = -1;
    for (const s of stateBefore) {
      if (s.last_slot > maxLastSlotBefore) maxLastSlotBefore = s.last_slot;
    }

    // Re-check monotonicity after reading DB
    if (pubSlotBefore >= slot || maxLastSlotBefore > slot) {
      console.log({ event: "snapshot", slot, sampled: 0, skipped: true });
      return;
    }

    const stateMapBefore = new Map(stateBefore.map((s) => [s.slug, s]));
    const rowsToInsert: CheckRow[] = [];
    for (const t of config.targets) {
      const existing = stateMapBefore.get(t.slug);
      if ((existing?.last_slot ?? -1) < slot) {
        const probed = cachedProbedRows.get(t.slug);
        if (probed) rowsToInsert.push(probed);
      }
    }

    // Group 30d daily rollups by slug in O(N)
    const dailyBySlug = new Map<string, Rollup[]>();
    for (const r of readRes[2].results as Rollup[]) {
      let list = dailyBySlug.get(r.slug);
      if (!list) {
        list = [];
        dailyBySlug.set(r.slug, list);
      }
      list.push({ ...r });
    }

    // Clone incidents & track max_id so JS fold matches 0001 record_check trigger deterministically
    const events: EventRow[] = (readRes[3].results as EventRow[]).map((e) => ({ ...e }));
    let maxIncidentId = (readRes[4].results[0] as { max_id: number } | undefined)?.max_id ?? 0;

    const minDayBySlug = new Map<string, number>();
    const targetCount = config.targets.length;
    for (let i = 0; i < targetCount; i++) {
      const minAt = (readRes[6 + i].results[0] as { min_at: number | null } | undefined)?.min_at;
      if (typeof minAt === "number" && Number.isFinite(minAt)) {
        minDayBySlug.set(config.targets[i].slug, minAt);
      }
    }

    // Self-heal latest point for targets already written to checks for `slot`
    const existingLatestBySlug = new Map<string, PointRow>();
    for (let i = 0; i < missingFromProbes.length; i++) {
      const pt = readRes[6 + targetCount + i].results[0] as PointRow | undefined;
      if (pt) existingLatestBySlug.set(missingFromProbes[i].slug, pt);
    }

    // Fold rowsToInsert deterministically into dailyBySlug & events (exact mirror of record_check trigger)
    const rowToInsertMap = new Map(rowsToInsert.map((r) => [r.slug, r]));
    for (const row of rowsToInsert) {
      foldCheckIntoRollups(dailyBySlug, row, "day", today);
      if (row.status === "down") {
        const alreadyOpen = events.some((e) => e.slug === row.slug && e.closed === null);
        if (!alreadyOpen) {
          maxIncidentId += 1;
          events.unshift({ id: maxIncidentId, slug: row.slug, opened: row.checked, closed: null });
        }
      } else if (row.status === "up") {
        for (const e of events) {
          if (e.slug === row.slug && e.closed === null) {
            e.closed = row.checked;
          }
        }
      }
    }

    // Re-sort events identically to SQL: ORDER BY closed IS NOT NULL, opened DESC LIMIT 50
    events.sort((a, b) => {
      const aClosed = a.closed !== null ? 1 : 0;
      const bClosed = b.closed !== null ? 1 : 0;
      if (aClosed !== bClosed) return aClosed - bClosed;
      return b.opened - a.opened;
    });
    if (events.length > 50) events.length = 50;

    // Separate true probe completion time (lastCheckAt / event watermark) from bounded
    // statistical duration weight boundary (cutoffMs in [slot, slot + SLOT]).
    let latestCheckedMs: number | null = null;
    for (const t of config.targets) {
      const inserted = rowToInsertMap.get(t.slug);
      const existing = existingLatestBySlug.get(t.slug);
      const checked = inserted?.checked ?? existing?.checked ?? null;
      if (checked !== null && (latestCheckedMs === null || checked > latestCheckedMs)) {
        latestCheckedMs = checked;
      }
    }
    const cutoffMs = Math.min(slot + SLOT, Math.max(slot, latestCheckedMs ?? slot));
    const generatedAtMs = clock.now();
    const isoCache = new Map<number, string>();
    const openIncidentSlugs = new Set(events.filter((e) => e.closed === null).map((e) => e.slug));
    const perServiceBase: MonthOverviewBuildInput["perServiceBase"] = {};

    for (const target of config.targets) {
      const { slug } = target;
      const prevState = stateMapBefore.get(slug);
      const liveStart = prevState ? prevState.first_slot : slot;

      const inserted = rowToInsertMap.get(slug);
      const existing = existingLatestBySlug.get(slug);
      const lastCheckedMs = inserted?.checked ?? existing?.checked ?? slot;
      const lastCode = inserted ? inserted.code : existing?.code ?? null;
      const lastMs = inserted ? inserted.ms : existing?.ms ?? null;
      const lastStatus: ServiceStatus = inserted ? inserted.status : existing?.status ?? "unknown";
      const lastCheckedIso = cachedIso(lastCheckedMs, isoCache);

      perServiceBase[slug] = {
        liveStart,
        status: lastStatus,
        lastCheck: {
          checkedAt: lastCheckedIso,
          latencyMs: lastMs,
          code: lastCode,
        },
        tailCheck: {
          slot,
          checked: lastCheckedMs,
          status: lastStatus,
          latencyMs: lastMs,
          code: lastCode,
        },
        openIncident: openIncidentSlugs.has(slug),
      };
    }

    const openIncidents = events
      .filter((e) => e.closed === null)
      .map((e) => formatIncident(e, isoCache));

    const { metaObj, metaRaw, overviewMonthRaw } = buildMonthOverviewAndMeta({
      slot,
      revision: 1,
      cutoffMs,
      generatedAtMs,
      lastCheckAtMs: latestCheckedMs,
      dailyBySlug,
      minDayBySlug,
      openIncidents,
      perServiceBase,
    });

    // Phase 4: Single-batch atomic OCC commit (published_state + published_views + checks/triggers + bounded prune)
    // Also guards against concurrent same-slot historical backfill revision / history_epoch bump (F2).
    const writes: D1PreparedStatement[] = [
      // Statement 0: OCC guard via CHECK(id=1) + monotonic publish head
      db.prepare(
        `INSERT INTO published_state(id, slot, revision, cutoff_ms, generated_at, last_check_at, meta_json)
         SELECT
           CASE WHEN coalesce((SELECT slot FROM published_state WHERE id=1), -1) = ?1
                 AND coalesce((SELECT revision FROM published_state WHERE id=1), 0) = ?2
                 AND coalesce((SELECT value_int FROM maintenance_state WHERE key='history_epoch'), 0) = ?3
                 AND coalesce((SELECT max(last_slot) FROM service_state), -1) = ?4
                 AND (SELECT count(*) FROM service_state) = ?5
                THEN 1 ELSE 0 END,
           ?6, 1, ?7, ?8, ?9, ?10
         ON CONFLICT(id) DO UPDATE SET
           slot = excluded.slot,
           revision = 1,
           cutoff_ms = excluded.cutoff_ms,
           generated_at = excluded.generated_at,
           last_check_at = excluded.last_check_at,
           meta_json = excluded.meta_json
         WHERE excluded.slot > published_state.slot`,
      ).bind(
        pubSlotBefore,
        pubRevBefore,
        historyEpochBefore,
        maxLastSlotBefore,
        stateCountBefore,
        slot,
        cutoffMs,
        generatedAtMs,
        latestCheckedMs,
        metaRaw,
      ),
      // Statement 1: Prebuilt compact 30d overview (~17 KB)
      db.prepare(
        `INSERT INTO published_views(view_key, slot, revision, payload)
         VALUES ('overview:month', ?1, 1, ?2)
         ON CONFLICT(view_key) DO UPDATE SET
           slot = excluded.slot, revision = excluded.revision, payload = excluded.payload
         WHERE excluded.slot > published_views.slot
            OR (excluded.slot = published_views.slot AND excluded.revision > published_views.revision)`,
      ).bind(slot, overviewMonthRaw),
    ];

    if (rowsToInsert.length) {
      writes.push(db.prepare(insertChecksSql).bind(slot, JSON.stringify(rowsToInsert)));
    }

    // Bounded catch-up maintenance pruning (triggers whenever >= 1h since last completed prune, never stalls on missed :00)
    const shouldPrune = slot - pruneAt >= HOUR;
    if (shouldPrune) {
      const checksCutoff = slot - 30 * DAY;
      const hoursCutoff = slot - 90 * DAY;
      writes.push(
        db.prepare(
          `DELETE FROM checks WHERE rowid IN (
             SELECT rowid FROM checks WHERE slot <= ?1 ORDER BY slot ASC LIMIT ?2
           )`,
        ).bind(checksCutoff, PRUNE_CHECKS_BATCH),
        db.prepare(
          `DELETE FROM rollups WHERE rowid IN (
             SELECT rowid FROM rollups WHERE unit='hour' AND at < ?1 ORDER BY at ASC LIMIT ?2
           )`,
        ).bind(hoursCutoff, PRUNE_ROLLUPS_BATCH),
        db.prepare("DELETE FROM sealed_periods WHERE utc_day < ?1").bind(today),
        db.prepare(
          `INSERT OR REPLACE INTO maintenance_state(key, value_int, value_text, updated_at)
           SELECT 'prune_at', ?1, NULL, ?2
           WHERE NOT EXISTS (SELECT 1 FROM checks WHERE slot <= ?3 LIMIT 1)
             AND NOT EXISTS (SELECT 1 FROM rollups WHERE unit='hour' AND at < ?4 LIMIT 1)`,
        ).bind(slot, generatedAtMs, checksCutoff, hoursCutoff),
      );
    }

    try {
      const results = await db.batch(writes);
      const pubChanges = results[0]?.meta?.changes ?? 0;
      if (pubChanges > 0) {
        onPublished?.({
          slot,
          revision: 1,
          cutoffMs,
          generatedAt: generatedAtMs,
          lastCheckAt: latestCheckedMs,
          meta: metaObj,
          overviewMonthRaw,
        });
      }
      console.log({
        event: "snapshot",
        slot,
        sampled: rowsToInsert.length,
        published: pubChanges > 0,
        wallMs: Math.max(0, clock.now() - startedAt),
        colos: cachedColos,
        failed: rowsToInsert.filter((r) => r.status !== "up").map((r) => r.slug),
      });
      return;
    } catch (err) {
      if (isConstraintError(err) && attempt === 0) {
        // Concurrent writer committed between Phase 3 read and Phase 4 write; retry once cleanly.
        continue;
      }
      throw err;
    }
  }
}
