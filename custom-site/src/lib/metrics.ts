import type {
  BucketStatus,
  DataFreshness,
  PeriodKey,
  ServiceStatus,
  StatusResponseV2,
  StatusServiceV2,
  TimelineBucket,
} from "@shared/contracts";

export function statusLabel(status: ServiceStatus | BucketStatus): string {
  switch (status) {
    case "up":
      return "正常";
    case "degraded":
      return "响应较慢";
    case "down":
      return "中断";
    case "unmonitored":
      return "尚未监控";
    case "gap":
      return "暂无数据";
    default:
      return "待确认";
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

export function formatDateParts(iso: string | null): { date: string; time: string } {
  if (!iso) return { date: "—", time: "" };
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return { date: "—", time: "" };
  const date = d.toLocaleDateString("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const time = d.toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
  return { date, time };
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

export const calendarDate = new Intl.DateTimeFormat("zh-CN", {
  month: "numeric",
  day: "numeric",
});

export function formatLocalMonthDay(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return calendarDate.format(d);
}

/**
 * Formats a TimelineBucket's true UTC startAt/endAt into browser local timezone
 * via Intl.DateTimeFormat.formatRange — handles cross-day, cross-month, cross-year cleanly
 * and never hardcodes ":00" when timestamps are not aligned to the hour.
 */
export function formatBucketRange(bucket: Pick<TimelineBucket, "startAt" | "endAt" | "rangeLabel">): string {
  const startMs = Date.parse(bucket.startAt);
  const endMs = Date.parse(bucket.endAt);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
    return bucket.rangeLabel || "—";
  }
  const start = new Date(startMs);
  const end = new Date(endMs);
  const spanMs = Math.max(0, endMs - startMs);
  const nowYear = new Date().getFullYear();
  const spansDifferentYear =
    start.getFullYear() !== end.getFullYear() || start.getFullYear() !== nowYear;

  // Single-point check timestamp (startAt === endAt)
  if (spanMs < 60_000) {
    return new Intl.DateTimeFormat("zh-CN", {
      ...(spansDifferentYear ? { year: "numeric" } : {}),
      month: "numeric",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(start);
  }

  // Sub-day bucket (e.g., 1h or 6h)
  if (spanMs < 23 * 3600_000) {
    const fmt = new Intl.DateTimeFormat("zh-CN", {
      ...(spansDifferentYear ? { year: "numeric" } : {}),
      month: "numeric",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
    return fmt.formatRange(start, end);
  }

  // Exactly 1 day bucket -> single date label (subtract 1ms so 00:00..next 00:00 formats as 1 date)
  if (spanMs <= 25 * 3600_000) {
    const inclusiveMid = new Date(startMs + spanMs / 2);
    return new Intl.DateTimeFormat("zh-CN", {
      year: "numeric",
      month: "numeric",
      day: "numeric",
    }).format(inclusiveMid);
  }

  // Multi-day / weekly bucket
  const inclusiveEnd = new Date(Math.max(startMs, endMs - 1000));
  const fmt = new Intl.DateTimeFormat("zh-CN", {
    ...(spansDifferentYear ? { year: "numeric" } : {}),
    month: "numeric",
    day: "numeric",
  });
  return fmt.formatRange(start, inclusiveEnd);
}

// Upptime titles can contain Markdown links or a parenthesized probe URL.
export function incidentTitle(title: string): string {
  return (
    title
      .replace(/\[([^\]]+)\]\(https?:\/\/[^)]+\)/gi, "$1")
      .replace(/\(https?:\/\/[^)]+\)|https?:\/\/\S+/gi, "")
      .replace(/^[\p{Emoji_Presentation}\s]+/u, "")
      .trim() || "服务异常事件"
  );
}

/**
 * Strips GitHub Markdown, commit links, and raw probe URLs while preserving
 * meaningful human status notes / recovery summaries.
 */
export function sanitizeIncidentSummary(body: string | null | undefined): string {
  if (!body) return "";
  const cleaned = body
    .split(/\r?\n/)
    .map((line) =>
      line
        .replace(/\[([^\]]+)\]\(https?:\/\/[^)]+\)/gi, "$1")
        .replace(/\(https?:\/\/[^)]+\)/gi, "")
        .replace(/https?:\/\/\S+/gi, "")
        .replace(/[`*_#>]+/g, "")
        .replace(/\s+/g, " ")
        .trim()
    )
    .filter(
      (line) =>
        line.length > 0 &&
        !/^(In\s+(commit\b|[0-9a-f]{7,40}\b)|This issue|The\s+endpoint|HTTP\s+code:|Response\s+time:)/i.test(line) &&
        !/^(提交|检测地址|请求地址|由\s*Upptime)/i.test(line)
    )
    .slice(0, 2)
    .join(" ");
  return cleaned.length > 140 ? `${cleaned.slice(0, 140)}…` : cleaned;
}

export function formatDurationMinutes(
  startIso: string,
  endIso: string | null,
  nowMs = Date.now()
): string {
  const start = Date.parse(startIso);
  if (!Number.isFinite(start)) return "—";
  const end = endIso ? Date.parse(endIso) : nowMs;
  const mins = Math.max(1, Math.round((end - start) / 60_000));
  if (mins < 60) return `${mins} 分钟`;
  const hours = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem ? `${hours} 小时 ${rem} 分钟` : `${hours} 小时`;
}

/**
 * Strictly separates generatedAt / lastCheckAt / fetchedAt using exact millisecond
 * comparisons (no minute rounding that masks 12m01s..12m29s staleness):
 * - Worker mode (300s interval): elapsedMs > 12 * 60_000 => stale.
 * - Static snapshot mode (daily Upptime CI): elapsedMs > 30 * 3600_000 => stale.
 */
export function computeFreshness(
  data: StatusResponseV2 | undefined,
  fetchedAtMs: number | undefined,
  isError: boolean,
  nowMs = Date.now()
): DataFreshness {
  const fetchedAt = fetchedAtMs ? new Date(fetchedAtMs).toISOString() : new Date(nowMs).toISOString();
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

  const lastCheckMs = data.lastCheckAt ? Date.parse(data.lastCheckAt) : NaN;
  const elapsedMs = Number.isFinite(lastCheckMs) ? Math.max(0, nowMs - lastCheckMs) : null;
  const ageMinutes = elapsedMs !== null ? Math.floor(elapsedMs / 60_000) : null;

  const staleThresholdMs =
    data.source === "cloudflare-worker"
      ? Math.max(12 * 60_000, Math.ceil(data.intervalSeconds * 2.4) * 1000)
      : 30 * 3600_000;

  let level: DataFreshness["level"] = "fresh";
  if (isError || elapsedMs === null) {
    level = data.services.length > 0 ? "stale" : "unavailable";
  } else if (elapsedMs > staleThresholdMs) {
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
    .filter((v): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0);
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
