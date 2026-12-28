import type {
  BucketStatus,
  DataFreshness,
  PeriodKey,
  ServiceStatus,
  StatusResponseV2,
  StatusServiceV2,
} from "@shared/contracts";

export function statusLabel(status: ServiceStatus | BucketStatus): string {
  switch (status) {
    case "up":
      return "正常";
    case "degraded":
      return "降级";
    case "down":
      return "中断";
    case "unmonitored":
      return "尚未监控";
    case "gap":
      return "采集缺口";
    default:
      return "未知";
  }
}

export function getLatencyTone(ms: number | null): "fast" | "normal" | "slow" | "none" {
  if (ms === null || !Number.isFinite(ms)) return "none";
  if (ms <= 220) return "fast";
  if (ms >= 600) return "slow";
  return "normal";
}

export function formatRelativeTime(iso: string | null, nowMs = Date.now()): string {
  if (!iso) return "暂无记录";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "暂无记录";
  const diffSec = Math.max(0, Math.round((nowMs - ts) / 1000));
  if (diffSec < 45) return "刚刚";
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHour = Math.round(diffMin / 60);
  if (diffHour < 24) return `${diffHour} 小时前`;
  const diffDay = Math.round(diffHour / 24);
  return `${diffDay} 天前`;
}

export function formatShortDateTime(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

export function formatFullDateTime(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

export function formatDurationMinutes(startIso: string, endIso: string | null): string {
  const start = Date.parse(startIso);
  if (!Number.isFinite(start)) return "—";
  const end = endIso ? Date.parse(endIso) : Date.now();
  const mins = Math.max(1, Math.round((end - start) / 60_000));
  if (mins < 60) return `${mins} 分钟`;
  const hours = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem ? `${hours} 小时 ${rem} 分钟` : `${hours} 小时`;
}

/**
 * Strictly separates generatedAt / lastCheckAt / fetchedAt.
 * - Worker mode (300s interval): > 12 min without fresh check => stale.
 * - Static snapshot mode (daily Upptime CI): > 30 hours without fresh check => stale;
 *   never misleads user into thinking daily snapshot is 5-minute real-time.
 */
export function computeFreshness(
  data: StatusResponseV2 | undefined,
  fetchedAtMs: number | undefined,
  isError: boolean
): DataFreshness {
  const fetchedAt = fetchedAtMs ? new Date(fetchedAtMs).toISOString() : new Date().toISOString();
  if (!data) {
    return {
      generatedAt: fetchedAt,
      lastCheckAt: null,
      fetchedAt,
      level: "unavailable",
      ageMinutes: null,
      expectedIntervalSeconds: 300,
    };
  }

  const nowMs = Date.now();
  const lastCheckMs = data.lastCheckAt ? Date.parse(data.lastCheckAt) : NaN;
  const ageMinutes = Number.isFinite(lastCheckMs)
    ? Math.max(0, Math.round((nowMs - lastCheckMs) / 60_000))
    : null;

  const staleThresholdMin =
    data.source === "cloudflare-worker"
      ? Math.max(12, Math.ceil((data.intervalSeconds * 2.4) / 60))
      : 30 * 60; // 30h for daily Upptime static snapshots

  let level: DataFreshness["level"] = "fresh";
  if (isError || ageMinutes === null) {
    level = data.services.length > 0 ? "stale" : "unavailable";
  } else if (ageMinutes > staleThresholdMin) {
    level = "stale";
  }

  return {
    generatedAt: data.generatedAt,
    lastCheckAt: data.lastCheckAt,
    fetchedAt,
    level,
    ageMinutes,
    expectedIntervalSeconds: data.intervalSeconds,
  };
}

export function computeOverviewMetrics(services: StatusServiceV2[], period: PeriodKey) {
  const total = services.length;
  const upCount = services.filter((s) => s.status === "up").length;
  const degradedCount = services.filter((s) => s.status === "degraded").length;
  const downCount = services.filter((s) => s.status === "down").length;
  const unknownCount = services.filter((s) => s.status === "unknown").length;

  const uptimes = services
    .map((s) => s.metrics[period]?.uptimePct)
    .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  const avgUptimePct = uptimes.length
    ? Number((uptimes.reduce((a, b) => a + b, 0) / uptimes.length).toFixed(2))
    : null;

  const latencies = services
    .map((s) => s.metrics[period]?.avgMs)
    .filter((v): v is number => typeof v === "number" && Number.isFinite(v) && v > 0);
  const avgLatencyMs = latencies.length
    ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length)
    : null;

  const coverages = services
    .map((s) => s.metrics[period]?.coveragePct)
    .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  const avgCoveragePct = coverages.length
    ? Number((coverages.reduce((a, b) => a + b, 0) / coverages.length).toFixed(1))
    : null;

  const overallStatus: ServiceStatus =
    downCount > 0
      ? "down"
      : degradedCount > 0
      ? "degraded"
      : upCount > 0
      ? "up"
      : "unknown";

  return {
    total,
    upCount,
    degradedCount,
    downCount,
    unknownCount,
    avgUptimePct,
    avgLatencyMs,
    avgCoveragePct,
    overallStatus,
  };
}
