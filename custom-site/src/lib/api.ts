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

const API_TIMEOUT_MS = 3000;

let latestWorkerCheckMs: number | null = null;

function isJsonResponse(res: Response): boolean {
  const ct = (res.headers.get("content-type") || "").toLowerCase();
  return ct.includes("application/json") || ct.includes("+json");
}

function createTimedSignal(parentSignal: AbortSignal | undefined, timeoutMs: number): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("Request timeout")), timeoutMs);

  const onParentAbort = () => controller.abort(parentSignal?.reason);
  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort(parentSignal.reason);
    } else {
      parentSignal.addEventListener("abort", onParentAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      parentSignal?.removeEventListener("abort", onParentAbort);
    },
  };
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

function isValidV2Payload(raw: unknown): raw is StatusResponseV2 {
  if (!raw || typeof raw !== "object") return false;
  const obj = raw as Record<string, unknown>;
  return (
    obj.schemaVersion === 2 &&
    (obj.source === "cloudflare-worker" || obj.source === "static-snapshot") &&
    Array.isArray(obj.services) &&
    typeof obj.generatedAt === "string"
  );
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

  if (isValidV2Payload(raw)) {
    return raw;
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
      name: "Cloudflare Status",
      introTitle: "服务运行概览",
      introMessage: "查看各项服务的可用率、响应时间和故障记录。",
    },
    services,
    incidents: Array.isArray(raw.incidents) ? (raw.incidents as IncidentV2[]) : [],
  };
}

/**
 * Primary status fetcher:
 * 1. Tries same-origin Worker API `/api/status` (3s timeout, strict JSON Content-Type & V2 validation)
 * 2. If Worker previously served fresher data and fails now, throws so TanStack Query preserves
 *    the fresher cached Worker payload and surfaces staleness instead of silently overwriting with
 *    an older static snapshot.
 * 3. Otherwise falls back seamlessly to same-origin static snapshot `/data/status.json`.
 * Never calls raw.githubusercontent.com or api.github.com from the browser.
 */
export async function fetchStatus(signal?: AbortSignal): Promise<StatusResponseV2> {
  const apiAttempt = createTimedSignal(signal, API_TIMEOUT_MS);
  let workerError: Error | null = null;
  try {
    const apiRes = await fetch("/api/status", {
      signal: apiAttempt.signal,
      headers: { Accept: "application/json" },
    });
    if (apiRes.ok && isJsonResponse(apiRes)) {
      const json = await apiRes.json();
      if (isValidV2Payload(json)) {
        if (json.source === "cloudflare-worker") {
          const ts = json.lastCheckAt ? Date.parse(json.lastCheckAt) : Date.now();
          if (Number.isFinite(ts)) {
            latestWorkerCheckMs = Math.max(latestWorkerCheckMs ?? 0, ts);
          }
        }
        // Gracefully normalize legacy emby.jpg path during Worker snapshot cutover
        return {
          ...json,
          services: json.services.map((s) =>
            s.slug === "emby" && s.iconUrl === "/icons/emby.jpg"
              ? { ...s, iconUrl: "/icons/emby.png", iconFit: "contain" as const }
              : s
          ),
        };
      }
      workerError = new Error("状态接口返回结构不符合 V2 契约");
    } else if (apiRes.status >= 500) {
      workerError = new Error(`状态接口异常 (HTTP ${apiRes.status})`);
    }
  } catch (err) {
    if (signal?.aborted) throw err;
    workerError = err instanceof Error ? err : new Error("状态接口请求失败");
  } finally {
    apiAttempt.cleanup();
  }

  // Fallback to same-origin static snapshot
  const snapAttempt = createTimedSignal(signal, API_TIMEOUT_MS + 2000);
  try {
    const snapRes = await fetch("/data/status.json", {
      signal: snapAttempt.signal,
      headers: { Accept: "application/json" },
    });
    if (!snapRes.ok || !isJsonResponse(snapRes)) {
      throw workerError || new Error(`无法加载状态数据 (HTTP ${snapRes.status})`);
    }
    const snapJson = await snapRes.json();
    const adapted = adaptStatusPayload(snapJson);

    // Guard: never silently overwrite newer Worker data with an older static snapshot
    if (latestWorkerCheckMs !== null) {
      const snapCheckMs = adapted.lastCheckAt ? Date.parse(adapted.lastCheckAt) : 0;
      if (!Number.isFinite(snapCheckMs) || snapCheckMs < latestWorkerCheckMs) {
        throw workerError || new Error("实时状态接口暂不可用");
      }
    }

    return adapted;
  } finally {
    snapAttempt.cleanup();
  }
}

/**
 * On-demand service detail series fetcher for Codex's Stage 3 Worker API.
 * Validates HTTP status, JSON Content-Type, and schemaVersion=2 with 3s timeout;
 * when in static-snapshot mode (or if detail endpoint unavailable), filters the
 * preloaded series accurately by range.
 */
export async function fetchServiceDetail(
  service: StatusServiceV2,
  range: PeriodKey,
  source: StatusResponseV2["source"],
  signal?: AbortSignal
): Promise<ServiceDetailResponseV2> {
  if (source === "cloudflare-worker") {
    const attempt = createTimedSignal(signal, API_TIMEOUT_MS);
    try {
      const res = await fetch(
        `/api/services/${encodeURIComponent(service.slug)}?range=${encodeURIComponent(range)}`,
        { signal: attempt.signal, headers: { Accept: "application/json" } }
      );
      if (res.ok && isJsonResponse(res)) {
        const json = await res.json();
        if (json && json.schemaVersion === 2 && json.service && Array.isArray(json.series)) {
          return json as ServiceDetailResponseV2;
        }
      }
    } catch (err) {
      if (signal?.aborted) throw err;
    } finally {
      attempt.cleanup();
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
