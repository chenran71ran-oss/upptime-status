import { DAY, SLOT, buildPeriods, type Totals } from "../../shared/periods.ts";
import type { HeartbeatSample, IncidentV2, StatusResponseV2, StatusServiceV2 } from "../../shared/contracts.ts";
import { getServicePresentationMeta } from "../../shared/services.ts";
import config from "./targets.json";

type Target = (typeof config.targets)[number];
type Rollup = Totals & { slug: string; unit: "hour" | "day" };
type State = { slug: string; first_slot: number; last_slot: number };
type EventRow = { id: number; slug: string; opened: number; closed: number | null };
type Point = { slug: string; slot: number; checked: number; status: HeartbeatSample["status"];
  code: number | null; ms: number | null; error: string | null };

async function probe(target: Target) {
  const started = Date.now();
  try {
    const response = await fetch(target.monitorUrl, {
      method: "GET", redirect: "manual", cache: "no-store", signal: AbortSignal.timeout(5000),
    });
    const ms = Date.now() - started;
    const code = response.status;
    await response.body?.cancel();
    return { code, ms, error: null, ok: target.expectedStatusCodes.includes(code) };
  } catch (error) {
    return { code: null, ms: null, error: error instanceof Error ? error.name : "NetworkError", ok: false };
  }
}

async function check(target: Target) {
  const first = await probe(target);
  if (!first.ok) await new Promise(resolve => setTimeout(resolve, 1500));
  const retry = first.ok ? null : await probe(target);
  return {
    slug: target.slug, checked: Date.now(), code: first.code, ms: first.ms, error: first.error,
    status: first.ok ? "up" : retry?.ok ? "degraded" : "down",
    retryCode: retry?.code, retryMs: retry?.ms, retryError: retry?.error,
  };
}

export function sample(row: Point): HeartbeatSample {
  return {
    id: row.slug + "-" + row.slot, checkedAt: new Date(row.checked).toISOString(),
    status: row.status, code: row.code, latencyMs: row.ms, errorType: row.error,
  };
}

function incident(row: EventRow): IncidentV2 {
  const target = config.targets.find(t => t.slug === row.slug);
  const createdAt = new Date(row.opened).toISOString();
  const closedAt = row.closed === null ? null : new Date(row.closed).toISOString();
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

export async function collect(db: D1Database, scheduledTime: number) {
  const slot = Math.floor(scheduledTime / SLOT) * SLOT;
  const states = await db.prepare("SELECT * FROM service_state").all<State>();
  const previous = new Map(states.results.map(s => [s.slug, s]));
  const due = config.targets.filter(t => (previous.get(t.slug)?.last_slot ?? -1) < slot);
  const rows = [];
  // Leave headroom for D1; each fetch has its own deadline.
  for (let i = 0; i < due.length; i += 5) {
    rows.push(...await Promise.all(due.slice(i, i + 5).map(check)));
  }

  const writes = [];
  const added = new Set(due.filter(t => !previous.has(t.slug)).map(t => t.slug));
  if (added.size) {
    const history = config.history.filter(row => added.has(row.slug));
    writes.push(db.prepare(seedHistory).bind(JSON.stringify(history), slot - slot % DAY));
  }
  if (rows.length) writes.push(db.prepare(insertChecks).bind(slot, JSON.stringify(rows)));
  writes.push(db.prepare("DELETE FROM checks WHERE slot<=?").bind(slot - 30 * DAY));
  writes.push(db.prepare("DELETE FROM rollups WHERE unit='hour' AND at<?").bind(slot - 90 * DAY));
  await db.batch(writes);

  // One consistent DB read. Re-running after a failed snapshot write repairs it without re-probing.
  const result = await db.batch([
    db.prepare("SELECT * FROM service_state"),
    db.prepare("SELECT * FROM rollups WHERE unit='hour' AND at>=? ORDER BY at").bind(slot - 7 * DAY),
    db.prepare("SELECT * FROM rollups WHERE unit='day' ORDER BY at"),
    db.prepare("SELECT * FROM incidents ORDER BY closed IS NOT NULL, opened DESC LIMIT 50"),
    ...config.targets.map(t =>
      db.prepare("SELECT * FROM checks WHERE slug=? ORDER BY slot DESC LIMIT 36").bind(t.slug)),
  ]);
  const state = result[0].results as State[];
  if (state.some(s => s.last_slot > slot)) return;
  const hourly = result[1].results as Rollup[];
  const daily = result[2].results as Rollup[];
  const events = result[3].results as EventRow[];
  const services = config.targets.map((target, i): StatusServiceV2 => {
    const { slug } = target;
    const liveStart = state.find(s => s.slug === slug)!.first_slot;
    const days = daily.filter(row => row.slug === slug);
    const hours = hourly.filter(row => row.slug === slug);
    const first = Math.min(liveStart, days[0]?.at ?? liveStart);
    const heartbeats = (result[4 + i].results as Point[]).map(sample);
    const last = heartbeats[0];
    // Include the scheduled slot, but never label its unelapsed minutes as observed.
    const end = Math.max(slot + 1, Math.min(slot + SLOT, Date.parse(last.checkedAt) + 1));
    const status = events.some(e => e.slug === slug && e.closed === null) ? "down" : last.status;
    return {
      ...target, ...getServicePresentationMeta(slug), status, heartbeats,
      startTime: new Date(first).toISOString(),
      lastCheck: { checkedAt: last.checkedAt, latencyMs: last.latencyMs, code: last.code },
      ...buildPeriods({ slug, first, liveStart, end, days, hours }),
    };
  });
  const snapshot: StatusResponseV2 = {
    schemaVersion: 2, source: "cloudflare-worker", intervalSeconds: SLOT / 1000,
    probeLabel: "Cloudflare", generatedAt: new Date().toISOString(),
    lastCheckAt: services.map(s => s.lastCheck.checkedAt!).sort().at(-1)!,
    services, site: config.site, repo: config.repo,
    incidents: [...events.map(incident), ...(config.incidents as IncidentV2[]).filter(i => i.state === "closed")],
  };
  await db.prepare(`INSERT INTO snapshots VALUES (1,?,?)
    ON CONFLICT(id) DO UPDATE SET slot=excluded.slot, payload=excluded.payload
    WHERE excluded.slot>=snapshots.slot`).bind(slot, JSON.stringify(snapshot)).run();
  console.log({ event: "snapshot", slot, sampled: rows.length,
    failed: rows.filter(r => r.status !== "up").map(r => r.slug) });
}
