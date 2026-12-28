import type {
  HeartbeatSample,
  IncidentV2,
  PeriodKey,
  PeriodMetric,
  ServiceDetailResponseV2,
  ServiceStatus,
  StatusResponseV2,
  StatusServiceV2,
  TimelineBucket,
} from "@shared/contracts";
import { getServicePresentationMeta } from "@shared/services";

function isJsonResponse(res: Response): boolean {
  const ct = res.headers.get("content-type") || "";
  return ct.includes("application/json");
}

function parsePct(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string" && v.trim()) {
    const n = parseFloat(v.replace("%", "").trim());
    return Number.isFinite(n) ? Number(n.toFixed(2)) : null;
  }
  return null;
}

function parseMs(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) && v > 0 ? Math.round(v) : null;
  if (typeof v === "string" && v.trim()) {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
  }
  return null;
}

function normalizeStatus(v: unknown): ServiceStatus {
  if (v === "up" || v === "degraded" || v === "down") return v;
  return "unknown";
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

/**
 * Adapts either V2 numeric payloads (from Cloudflare Worker or V2 build.mjs)
 * or legacy V1 snapshots into the strict StatusResponseV2 frontend model.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function adaptStatusPayload(raw: any): StatusResponseV2 {
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.services)) {
    throw new Error("Invalid status payload structure");
  }

  if (raw.schemaVersion === 2) {
    return raw as StatusResponseV2;
  }

  // Legacy V1 adapter (defensive fallback)
  const services: StatusServiceV2[] = raw.services.map((s: Record<string, unknown>) => {
    const slug = String(s.slug || "");
    const hostname = String(s.hostname || "");
    const meta = getServicePresentationMeta(slug, hostname);
    const uptimeObj = (s.uptime || {}) as Record<string, unknown>;
    const timeObj = (s.time || {}) as Record<string, unknown>;
    const rawDays = Array.isArray(s.days) ? (s.days as Record<string, unknown>[]) : [];
    const rawChecks = Array.isArray(s.checks) ? (s.checks as Record<string, unknown>[]) : [];

    const monthBuckets: TimelineBucket[] = rawDays.map((d, idx) => {
      const st = d.status === "nodata" ? "unmonitored" : normalizeStatus(d.status);
      const dateStr = String(d.date || "");
      return {
        id: `${slug}-month-${idx}`,
        label: dateStr.slice(5),
        rangeLabel: dateStr,
        startAt: dateStr ? `${dateStr}T00:00:00.000Z` : new Date().toISOString(),
        endAt: dateStr ? `${dateStr}T23:59:59.000Z` : new Date().toISOString(),
        status: st === "unknown" ? "gap" : st,
        uptimePct: parsePct(d.uptimePct),
        coveragePct: Number(d.checksCount || 0) > 0 ? 100 : st === "unmonitored" ? null : 0,
        avgMs: parseMs(d.avgResponseTime),
        maxMs: parseMs(d.maxResponseTime),
        lastCode: parseMs(d.lastCode),
        sampleCount: Number(d.checksCount || 0),
        expectedSamples: st === "unmonitored" ? 0 : 1,
        downMinutes: Number(d.downMinutes || 0),
      };
    });

    const heartbeats: HeartbeatSample[] = rawChecks.slice(0, 36).map((c, idx) => ({
      id: `${slug}-hb-${idx}`,
      checkedAt: String(c.timestamp || ""),
      status: normalizeStatus(c.status),
      code: parseMs(c.code),
      latencyMs: parseMs(c.responseTime),
      hash: c.hash ? String(c.hash) : null,
    }));

    const buildM = (k: PeriodKey): PeriodMetric => ({
      uptimePct: parsePct(uptimeObj[k]),
      coveragePct: null,
      avgMs: parseMs(timeObj[k]),
      minMs: parseMs(timeObj.min),
      maxMs: parseMs(timeObj.max),
      p75Ms: parseMs(timeObj.p75),
      p95Ms: null,
      sampleCount: heartbeats.length,
      expectedSamples: 0,
    });

    return {
      slug,
      name: String(s.name || slug),
      groupId: String(s.groupId || meta.groupId),
      groupLabel: String(s.groupLabel || meta.groupLabel),
      description: String(s.description || meta.description),
      iconUrl: typeof s.iconUrl === "string" ? s.iconUrl : null,
      iconFit: s.iconFit === "cover" ? "cover" : meta.iconFit,
      hostname,
      visitUrl: String(s.visitUrl || "#"),
      monitorUrl: String(s.monitorUrl || ""),
      expectedStatusCodes: [200],
      status: normalizeStatus(s.status),
      lastCheck: {
        code: parseMs(s.lastCode),
        latencyMs: parseMs(s.lastResponseTime),
        checkedAt: typeof s.lastUpdated === "string" ? s.lastUpdated : null,
      },
      startTime: typeof s.startTime === "string" ? s.startTime : null,
      metrics: {
        day: buildM("day"),
        week: buildM("week"),
        month: buildM("month"),
        year: buildM("year"),
        all: buildM("all"),
      },
      timelines: {
        day: monthBuckets,
        week: monthBuckets,
        month: monthBuckets,
        year: monthBuckets,
        all: monthBuckets,
      },
      heartbeats,
    };
  });

  return {
    schemaVersion: 2,
    source: "static-snapshot",
    probeLabel: "静态快照",
    generatedAt: String(raw.generatedAt || new Date().toISOString()),
    lastCheckAt: typeof raw.lastCheckAt === "string" ? raw.lastCheckAt : null,
    intervalSeconds: 86400,
    repo: raw.repo || {
      owner: "chenran71ran-oss",
      name: "upptime-status",
      url: "https://github.com/chenran71ran-oss/upptime-status",
      issuesUrl: "https://github.com/chenran71ran-oss/upptime-status/issues",
    },
    site: raw.site || {
      cname: "status.chenran71ran.cc",
      name: "服务状态",
      introTitle: "服务运行概览",
      introMessage: "查看各项服务的可用率、响应时间和故障记录。",
    },
    services,
    incidents: Array.isArray(raw.incidents) ? (raw.incidents as IncidentV2[]) : [],
  };
}

/**
 * Primary status fetcher:
 * 1. Tries same-origin Worker API `/api/status` (no cache-busting query string!)
 * 2. Transparently falls back to same-origin static snapshot `/data/status.json`
 * Never calls raw.githubusercontent.com or api.github.com from the browser.
 */
export async function fetchStatus(signal?: AbortSignal): Promise<StatusResponseV2> {
  try {
    const apiRes = await fetch("/api/status", {
      signal,
      headers: { Accept: "application/json" },
    });
    if (apiRes.ok && isJsonResponse(apiRes)) {
      const json = await apiRes.json();
      if (json && Array.isArray(json.services)) {
        return adaptStatusPayload(json);
      }
    }
  } catch (err) {
    if (signal?.aborted) throw err;
    // Worker API not deployed yet or temporarily unreachable -> fall back to static snapshot
  }

  const snapRes = await fetch("/data/status.json", {
    signal,
    headers: { Accept: "application/json" },
  });
  if (!snapRes.ok) {
    throw new Error(`无法加载状态快照 (HTTP ${snapRes.status})`);
  }
  const snapJson = await snapRes.json();
  return adaptStatusPayload(snapJson);
}

/**
 * On-demand service detail series fetcher for Codex's Stage 3 Worker API.
 * When running in static-snapshot mode, returns the preloaded service & series immediately.
 */
export async function fetchServiceDetail(
  service: StatusServiceV2,
  range: PeriodKey,
  source: StatusResponseV2["source"],
  signal?: AbortSignal
): Promise<ServiceDetailResponseV2> {
  if (source === "cloudflare-worker") {
    try {
      const res = await fetch(
        `/api/services/${encodeURIComponent(service.slug)}?range=${encodeURIComponent(range)}`,
        { signal, headers: { Accept: "application/json" } }
      );
      if (res.ok && isJsonResponse(res)) {
        const json = await res.json();
        if (json && json.service && Array.isArray(json.series)) {
          return json as ServiceDetailResponseV2;
        }
      }
    } catch (err) {
      if (signal?.aborted) throw err;
    }
  }

  const allSeries = service.heartbeats || [];
  const latestMs = allSeries.length
    ? Date.parse(allSeries[0].checkedAt)
    : service.lastCheck.checkedAt
    ? Date.parse(service.lastCheck.checkedAt)
    : Date.now();
  const windowDurations: Record<PeriodKey, number | null> = {
    day: 24 * 3600_000,
    week: 7 * 86400_000,
    month: 30 * 86400_000,
    year: 365 * 86400_000,
    all: null,
  };
  const dur = windowDurations[range];
  const filteredSeries =
    dur === null
      ? allSeries
      : allSeries.filter((pt) => {
          const t = Date.parse(pt.checkedAt);
          return Number.isFinite(t) && t >= latestMs - dur;
        });

  return {
    schemaVersion: 2,
    source,
    generatedAt: new Date().toISOString(),
    range,
    service: {
      ...service,
      metrics: {
        day: service.metrics.day || emptyMetric(),
        week: service.metrics.week || emptyMetric(),
        month: service.metrics.month || emptyMetric(),
        year: service.metrics.year || emptyMetric(),
        all: service.metrics.all || emptyMetric(),
      },
    },
    series: filteredSeries,
  };
}
