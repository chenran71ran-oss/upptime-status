import { DAY, HOUR, SLOT, buildPeriods, cachedIso, type Totals } from "../../shared/periods.ts";
import type { HeartbeatSample, IncidentV2, StatusResponseV2, StatusServiceV2 } from "../../shared/contracts.ts";
import { getServicePresentationMeta } from "../../shared/services.ts";
import config from "./targets.json";

type Target = (typeof config.targets)[number];
type Rollup = Totals & { slug: string; unit: "hour" | "day" };
type State = { slug: string; first_slot: number; last_slot: number };
type EventRow = { id: number; slug: string; opened: number; closed: number | null };
type Point = { slug: string; slot: number; checked: number; status: HeartbeatSample["status"];
  code: number | null; ms: number | null; error: string | null };
type ProbeResult = { code: number | null; ms: number | null; error: string | null; ok: boolean; colo: string | null };

const MAX_CONCURRENCY = 5;
const RETRY_DELAY_MS = 1500;

async function probe(target: Target): Promise<ProbeResult> {
  const started = Date.now();
  try {
    const response = await fetch(target.monitorUrl, {
      method: "GET", redirect: "manual", cache: "no-store", signal: AbortSignal.timeout(5000),
    });
    const ms = Date.now() - started;
    const code = response.status;
    const ray = response.headers.get("cf-ray");
    const colo = ray ? ray.split("-")[1] ?? null : null;
    await response.body?.cancel();
    return { code, ms, error: null, ok: target.expectedStatusCodes.includes(code), colo };
  } catch (error) {
    return {
      code: null, ms: null,
      error: error instanceof Error ? error.name : "NetworkError",
      ok: false, colo: null,
    };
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

async function checkAll(targets: Target[]) {
  if (!targets.length) return { rows: [], colos: [] as string[] };

  // Phase 1: fast bounded-concurrency initial probe across all targets (no chunk head-of-line blocking)
  const initial = await mapBounded(targets, MAX_CONCURRENCY, async target => ({
    target,
    first: await probe(target),
  }));

  // Phase 2: single shared confirmation delay + bounded-concurrency retry only for Phase-1 failures
  const failedItems = initial.filter(item => !item.first.ok);
  const retries = new Map<string, ProbeResult>();
  if (failedItems.length) {
    await new Promise(resolve => setTimeout(resolve, RETRY_DELAY_MS));
    const retried = await mapBounded(failedItems, MAX_CONCURRENCY, async item => ({
      slug: item.target.slug,
      result: await probe(item.target),
    }));
    for (const r of retried) retries.set(r.slug, r.result);
  }

  const colos = new Set<string>();
  const rows = initial.map(({ target, first }) => {
    if (first.colo) colos.add(first.colo);
    const retry = first.ok ? null : retries.get(target.slug) ?? null;
    if (retry?.colo) colos.add(retry.colo);
    return {
      slug: target.slug, checked: Date.now(), code: first.code, ms: first.ms, error: first.error,
      status: first.ok ? "up" : retry?.ok ? "degraded" : "down",
      retryCode: retry?.code ?? null, retryMs: retry?.ms ?? null, retryError: retry?.error ?? null,
    };
  });
  return { rows, colos: [...colos] };
}

export function sample(row: Point, isoCache?: Map<number, string>): HeartbeatSample {
  return {
    id: row.slug + "-" + row.slot,
    checkedAt: isoCache ? cachedIso(row.checked, isoCache) : new Date(row.checked).toISOString(),
    status: row.status, code: row.code, latencyMs: row.ms, errorType: row.error,
  };
}

function incident(row: EventRow, isoCache: Map<number, string>): IncidentV2 {
  const target = config.targets.find(t => t.slug === row.slug);
  const createdAt = cachedIso(row.opened, isoCache);
  const closedAt = row.closed === null ? null : cachedIso(row.closed, isoCache);
  return {
    number: -row.id, affectedSlugs: [row.slug], title: (target?.name ?? row.slug) + " 服务中断",
    state: closedAt ? "closed" : "open", createdAt, closedAt, updatedAt: closedAt ?? createdAt,
    comments: 0, htmlUrl: "", labels: [],
    bodyPreview: closedAt ? "检测已恢复正常。" : "连续两次检测未通过，正在持续检测。",
  };
}

const insertChecks = `
  INSERT INTO checks
  SELECT value->>'slug', ?1, value->>'checked', value->>'code', value->>'ms',
    value->>'error', value->>'status', value->>'retryCode', value->>'retryMs', value->>'retryError'
  FROM json_each(?2)
  WHERE NOT EXISTS (SELECT 1 FROM service_state WHERE slug=value->>'slug' AND last_slot>=?1)
`;

const seedHistory = `
  INSERT OR IGNORE INTO rollups
  SELECT value->>'slug','day',value->>'at',value->>'n',value->>'down',value->>'degraded',
    value->>'timed',value->>'sum',value->>'min',value->>'max',value->>'code',value->>'downMinutes'
  FROM json_each(?1) WHERE value->>'at' < ?2
`;

const closedHistoricalIncidents = (config.incidents as IncidentV2[]).filter(i => i.state === "closed");

export async function collect(
  db: D1Database,
  scheduledTime: number,
  onSnapshot?: (slot: number, payload: string, parsed: StatusResponseV2) => void,
) {
  const startedAt = Date.now();
  const slot = Math.floor(scheduledTime / SLOT) * SLOT;
  const [states, existingSnap] = await db.batch([
    db.prepare("SELECT * FROM service_state"),
    db.prepare("SELECT slot FROM snapshots WHERE id=1"),
  ]);
  const stateRows = states.results as State[];
  const previous = new Map(stateRows.map(s => [s.slug, s]));
  const due = config.targets.filter(t => (previous.get(t.slug)?.last_slot ?? -1) < slot);
  const snapSlot = (existingSnap.results[0] as { slot: number } | undefined)?.slot ?? -1;

  // Duplicate scheduled trigger for an already-published slot: skip all probing, reads, and rebuilds.
  if (!due.length && snapSlot >= slot) {
    console.log({ event: "snapshot", slot, sampled: 0, skipped: true });
    return;
  }

  const { rows, colos } = await checkAll(due);

  const writes = [];
  const added = new Set(due.filter(t => !previous.has(t.slug)).map(t => t.slug));
  if (added.size) {
    const history = config.history.filter(row => added.has(row.slug));
    writes.push(db.prepare(seedHistory).bind(JSON.stringify(history), slot - slot % DAY));
  }
  if (rows.length) writes.push(db.prepare(insertChecks).bind(slot, JSON.stringify(rows)));
  // Prune expired retention windows once per hour instead of every 5-minute cycle.
  if (slot % HOUR === 0) {
    writes.push(db.prepare("DELETE FROM checks WHERE slot<=?").bind(slot - 30 * DAY));
    writes.push(db.prepare("DELETE FROM rollups WHERE unit='hour' AND at<?").bind(slot - 90 * DAY));
  }
  if (writes.length) await db.batch(writes);

  // One consistent DB read. Re-running after a failed snapshot write repairs it without re-probing.
  const result = await db.batch([
    db.prepare("SELECT * FROM service_state"),
    db.prepare("SELECT * FROM rollups WHERE unit='hour' AND at>=? ORDER BY at").bind(slot - 7 * DAY),
    db.prepare("SELECT * FROM rollups WHERE unit='day' ORDER BY at"),
    db.prepare("SELECT * FROM incidents ORDER BY closed IS NOT NULL, opened DESC LIMIT 50"),
    ...config.targets.map(t =>
      db.prepare("SELECT slug,slot,checked,code,ms,error,status FROM checks WHERE slug=? ORDER BY slot DESC LIMIT 36")
        .bind(t.slug)),
  ]);
  const state = result[0].results as State[];
  if (state.some(s => s.last_slot > slot)) return;

  const stateBySlug = new Map(state.map(s => [s.slug, s]));
  const hourlyBySlug = new Map<string, Rollup[]>();
  for (const row of result[1].results as Rollup[]) {
    let list = hourlyBySlug.get(row.slug);
    if (!list) {
      list = [];
      hourlyBySlug.set(row.slug, list);
    }
    list.push(row);
  }
  const dailyBySlug = new Map<string, Rollup[]>();
  for (const row of result[2].results as Rollup[]) {
    let list = dailyBySlug.get(row.slug);
    if (!list) {
      list = [];
      dailyBySlug.set(row.slug, list);
    }
    list.push(row);
  }
  const events = result[3].results as EventRow[];
  const openIncidentSlugs = new Set(events.filter(e => e.closed === null).map(e => e.slug));
  const isoCache = new Map<number, string>();

  let latestCheckMs = 0;
  let latestCheckIso: string | null = null;
  const services = config.targets.map((target, i): StatusServiceV2 => {
    const { slug } = target;
    const liveStart = stateBySlug.get(slug)!.first_slot;
    const days = dailyBySlug.get(slug) ?? [];
    const hours = hourlyBySlug.get(slug) ?? [];
    const first = Math.min(liveStart, days[0]?.at ?? liveStart);
    const pointRows = result[4 + i].results as Point[];
    const heartbeats = pointRows.map(r => sample(r, isoCache));
    const last = heartbeats[0];
    const lastCheckedMs = pointRows[0].checked;
    if (lastCheckedMs >= latestCheckMs) {
      latestCheckMs = lastCheckedMs;
      latestCheckIso = last.checkedAt;
    }
    // Include the scheduled slot, but never label its unelapsed minutes as observed.
    const end = Math.max(slot + 1, Math.min(slot + SLOT, lastCheckedMs + 1));
    const status = openIncidentSlugs.has(slug) ? "down" : last.status;
    return {
      ...target, ...getServicePresentationMeta(slug), status, heartbeats,
      startTime: cachedIso(first, isoCache),
      lastCheck: { checkedAt: last.checkedAt, latencyMs: last.latencyMs, code: last.code },
      ...buildPeriods({ slug, first, liveStart, end, days, hours, isoCache }),
    };
  });

  const snapshot: StatusResponseV2 = {
    schemaVersion: 2, source: "cloudflare-worker", intervalSeconds: SLOT / 1000,
    probeLabel: "Cloudflare", generatedAt: new Date().toISOString(),
    lastCheckAt: latestCheckIso,
    services, site: config.site, repo: config.repo,
    incidents: [...events.map(e => incident(e, isoCache)), ...closedHistoricalIncidents],
  };
  const payload = JSON.stringify(snapshot);
  await db.prepare(`INSERT INTO snapshots VALUES (1,?,?)
    ON CONFLICT(id) DO UPDATE SET slot=excluded.slot, payload=excluded.payload
    WHERE excluded.slot>=snapshots.slot`).bind(slot, payload).run();
  onSnapshot?.(slot, payload, snapshot);
  console.log({
    event: "snapshot", slot, sampled: rows.length, wallMs: Date.now() - startedAt,
    colos, failed: rows.filter(r => r.status !== "up").map(r => r.slug),
  });
}
