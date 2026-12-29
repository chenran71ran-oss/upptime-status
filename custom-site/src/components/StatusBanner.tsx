import type {
  DataFreshness,
  IncidentV2,
  PeriodKey,
  StatusResponseV2,
} from "@shared/contracts";
import { PERIOD_CONFIG } from "@shared/services";
import { AlertTriangle, Clock } from "lucide-react";
import { computeOverviewMetrics, formatRelativeTime } from "../lib/metrics";
import { MetricNumber } from "./MetricNumber";

interface StatusBannerProps {
  data: StatusResponseV2;
  freshness: DataFreshness;
  period: PeriodKey;
  nowMs?: number;
  onJumpIncidents: () => void;
  children: React.ReactNode;
}

export function StatusBanner({
  data,
  freshness,
  period,
  nowMs,
  onJumpIncidents,
  children,
}: StatusBannerProps) {
  const overview = computeOverviewMetrics(data.services, period);
  const periodLabel = PERIOD_CONFIG.find((p) => p.key === period)?.label || "30 天";
  const openIncidents: IncidentV2[] = data.incidents.filter((i) => i.state === "open");
  const isStale = freshness.level !== "fresh";

  // Priority:
  // 1. Active outage / degradation is always surfaced immediately
  // 2. Stale data takes priority over a reassuring green "all operational" headline
  // 3. Unknown statuses are never disguised as operational
  let headline = `${overview.total} 项服务运行正常`;
  let subPrefix = "";

  if (overview.downCount > 0) {
    headline = `${overview.downCount} 项服务中断`;
    if (overview.upCount > 0) {
      subPrefix = `其余 ${overview.upCount} 项运行正常 · `;
    }
  } else if (overview.degradedCount > 0) {
    headline = `${overview.degradedCount} 项服务响应较慢`;
    if (overview.upCount > 0) {
      subPrefix = `其余 ${overview.upCount} 项运行正常 · `;
    }
  } else if (isStale) {
    headline = "监控数据更新延迟";
  } else if (overview.unknownCount > 0 || overview.total === 0) {
    headline =
      overview.upCount > 0
        ? `${overview.upCount} 项正常，${overview.unknownCount} 项待确认`
        : "服务状态待确认";
  }

  const bannerCls =
    overview.overallStatus === "down"
      ? "is-down"
      : overview.overallStatus === "degraded"
      ? "is-degraded"
      : isStale || overview.unknownCount > 0
      ? "is-stale"
      : "is-operational";

  return (
    <>
      <section className={`status-banner ${bannerCls}`} aria-live="polite">
        <div className="banner-left">
          <span className="status-beacon" aria-hidden="true">
            <span className="status-beacon-ring" />
            <span className="status-beacon-dot" />
          </span>

          <div className="banner-copy">
            <h1 className="banner-headline">{headline}</h1>
            <div className={`banner-freshness ${isStale ? "is-stale" : ""}`}>
              <Clock size={12} strokeWidth={2} aria-hidden="true" />
              <span>
                {subPrefix}
                最近检测：{formatRelativeTime(freshness.lastCheckAt, nowMs)}
              </span>
            </div>
          </div>
        </div>

        <div className="banner-metrics">
          <div className="banner-stat">
            <MetricNumber
              value={overview.avgUptimePct}
              decimals={2}
              suffix="%"
              className="banner-stat-value"
            />
            <span className="banner-stat-label">{periodLabel}可用率</span>
          </div>
          <div className="banner-stat">
            <MetricNumber
              value={overview.avgLatencyMs}
              suffix=" ms"
              className="banner-stat-value"
            />
            <span className="banner-stat-label">平均响应</span>
          </div>
        </div>

        <div className="period-control">{children}</div>
      </section>

      {openIncidents.length > 0 && (
        <div className="incident-alert-strip" role="alert">
          <div style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
            <AlertTriangle size={15} strokeWidth={2} color="var(--warning)" />
            <span>{openIncidents.length} 起服务事件处理中</span>
          </div>
          <button type="button" className="btn btn-secondary" onClick={onJumpIncidents}>
            查看事件
          </button>
        </div>
      )}
    </>
  );
}
