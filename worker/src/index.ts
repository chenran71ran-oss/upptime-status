import type { PeriodKey, ServiceDetailResponseV2, StatusResponseV2, StatusServiceV2 } from "../../shared/contracts.ts";
import { DAY, HOUR, SLOT } from "../../shared/periods.ts";
import { collect, sample } from "./collector";
import config from "./targets.json";

type Row = Parameters<typeof sample>[0];
const ranges = ["day", "week", "month", "year", "all"];
const targetSlugs = new Set(config.targets.map(t => t.slug));
const failure = (status: number) => Response.json({ status }, {
  status, headers: { "Cache-Control": "no-store" },
});

// Pure immutable value cache keyed by published snapshot slot (no request/I/O handles).
type SnapshotCacheEntry = {
  slot: number;
  raw: string;
  parsed?: StatusResponseV2;
  bySlug?: Map<string, StatusServiceV2>;
};
let snapshotCache: SnapshotCacheEntry | null = null;

function setSnapshotCache(slot: number, raw: string, parsed?: StatusResponseV2) {
  snapshotCache = parsed
    ? { slot, raw, parsed, bySlug: new Map(parsed.services.map(s => [s.slug, s])) }
    : { slot, raw };
}

async function loadSnapshotRaw(db: D1Database, expectedSlot: number): Promise<string | null> {
  if (snapshotCache && snapshotCache.slot === expectedSlot) return snapshotCache.raw;
  const row = await db.prepare("SELECT slot, payload FROM snapshots WHERE id=1")
    .first<{ slot: number; payload: string }>();
  if (!row) return null;
  setSnapshotCache(row.slot, row.payload);
  return row.payload;
}

async function loadSnapshotParsed(
  db: D1Database,
  expectedSlot: number,
): Promise<{ parsed: StatusResponseV2; bySlug: Map<string, StatusServiceV2> } | null> {
  if (snapshotCache && snapshotCache.slot === expectedSlot && snapshotCache.parsed && snapshotCache.bySlug) {
    return { parsed: snapshotCache.parsed, bySlug: snapshotCache.bySlug };
  }
  const raw = await loadSnapshotRaw(db, expectedSlot);
  if (!raw || !snapshotCache) return null;
  if (!snapshotCache.parsed || !snapshotCache.bySlug) {
    const parsed = JSON.parse(raw) as StatusResponseV2;
    const bySlug = new Map(parsed.services.map(s => [s.slug, s]));
    snapshotCache.parsed = parsed;
    snapshotCache.bySlug = bySlug;
  }
  return { parsed: snapshotCache.parsed, bySlug: snapshotCache.bySlug };
}

async function detail(
  db: D1Database,
  snapshot: StatusResponseV2,
  baseService: StatusServiceV2,
  slug: string,
  range: PeriodKey,
  slot: number,
) {
  const start = Date.parse(baseService.timelines[range][0].startAt);
  const end = slot + SLOT;
  const aggregated = range !== "day";
  const unit = range === "week" ? "hour" : "day";
  const statements = [
    db.prepare(`SELECT slug,slot,checked,code,ms,error,status FROM checks WHERE slug=? AND slot>=? AND slot<?
      ORDER BY slot DESC LIMIT ?`).bind(slug, start, end, aggregated ? 36 : 288),
  ];
  if (aggregated) {
    statements.push(db.prepare(`SELECT slug, at AS slot, at AS checked, NULL AS code,
      NULL AS error, round(sum*1.0/nullif(timed,0)) AS ms,
      CASE WHEN down=n THEN 'down' WHEN down+degraded>0 THEN 'degraded' ELSE 'up' END AS status
      FROM rollups WHERE slug=? AND unit=? AND at>=? AND at<? ORDER BY at DESC`)
      .bind(slug, unit, start, end));
  }
  // Never compute a percentile of averages, or label a truncated raw history as complete.
  if (end - start <= 30 * DAY) {
    statements.push(db.prepare(`WITH ordered AS (
      SELECT ms, row_number() OVER (ORDER BY ms IS NULL, ms) AS pos, count(ms) OVER () AS n
      FROM checks WHERE slug=? AND slot>=? AND slot<?)
      SELECT count(*) AS samples, max(CASE WHEN pos=(75*n+99)/100 THEN ms END) AS p75Ms,
             max(CASE WHEN pos=(95*n+99)/100 THEN ms END) AS p95Ms FROM ordered`)
      .bind(slug, start, end));
  }
  const data = await db.batch(statements);
  const isoCache = new Map<number, string>();
  const series = (data[0].results as Row[]).map(r => sample(r, isoCache));

  // Keep cached snapshot strictly immutable by cloning only the modified metric branch.
  let service = baseService;
  if (end - start <= 30 * DAY) {
    const values = data.at(-1)!.results[0] as { samples: number; p75Ms: number | null; p95Ms: number | null };
    if (baseService.metrics[range].sampleCount === values.samples) {
      service = {
        ...baseService,
        metrics: {
          ...baseService.metrics,
          [range]: { ...baseService.metrics[range], p75Ms: values.p75Ms, p95Ms: values.p95Ms },
        },
      };
    }
  }
  const response: ServiceDetailResponseV2 = {
    schemaVersion: 2, source: snapshot.source, generatedAt: snapshot.generatedAt,
    service, range, series,
  };
  if (aggregated) response.trend = {
    intervalSeconds: (unit === "hour" ? HOUR : DAY) / 1000,
    points: (data[1].results as Row[]).map(r => sample(r, isoCache)),
  };
  return response;
}

async function respond(request: Request, db: D1Database, ctx: ExecutionContext) {
  const url = new URL(request.url);
  if (request.method !== "GET") return failure(405);
  const match = /^\/api\/services\/([a-z0-9-]+)$/.exec(url.pathname);
  const range = url.searchParams.get("range") ?? "day";
  if (match) {
    if (!targetSlugs.has(match[1])) return failure(404);
    if (!ranges.includes(range)) return failure(400);
  } else if (url.pathname !== "/api/status" && url.pathname !== "/api/incidents") {
    return failure(404);
  }
  url.search = match ? "?range=" + range : "";
  const cache = caches.default;
  if (!match) {
    const cached = await cache.match(url.href);
    if (cached) return cached;
  }

  // Read only 8-byte slot first so Edge Cache hits and isolate-warm misses never transfer the full snapshot from D1.
  const slotRow = await db.prepare("SELECT slot FROM snapshots WHERE id=1").first<{ slot: number }>();
  if (!slotRow) return failure(503);
  const slot = slotRow.slot;

  // A new overview must not open a detail cached for the previous probe.
  if (match) {
    url.searchParams.set("slot", String(slot));
    const cached = await cache.match(url.href);
    if (cached) {
      const response = new Response(cached.body, cached);
      response.headers.set("Cache-Control", "no-cache");
      return response;
    }
  }

  let body: string;
  if (match || url.pathname === "/api/incidents") {
    const entry = await loadSnapshotParsed(db, slot);
    if (!entry) return failure(503);
    if (match) {
      const baseService = entry.bySlug.get(match[1]);
      if (!baseService) return failure(404);
      const result = await detail(db, entry.parsed, baseService, match[1], range as PeriodKey, slot);
      body = JSON.stringify(result);
    } else {
      body = JSON.stringify({ schemaVersion: 2, incidents: entry.parsed.incidents });
    }
  } else {
    const raw = await loadSnapshotRaw(db, slot);
    if (!raw) return failure(503);
    body = raw;
  }

  const response = new Response(body, { headers: {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "public, max-age=30",
    "X-Content-Type-Options": "nosniff",
  }});
  ctx.waitUntil(cache.put(url.href, response.clone()));
  if (match) response.headers.set("Cache-Control", "no-cache");
  return response;
}

export default {
  async scheduled(controller, env) {
    await collect(env.DB, controller.scheduledTime, (slot, payload, parsed) => {
      setSnapshotCache(slot, payload, parsed);
    });
  },
  async fetch(request, env, ctx) {
    try {
      return await respond(request, env.DB, ctx);
    } catch (e) {
      console.error({ event: "read_failed", type: e instanceof Error ? e.name : "unknown" });
      return failure(503);
    }
  },
} satisfies ExportedHandler<Env>;
