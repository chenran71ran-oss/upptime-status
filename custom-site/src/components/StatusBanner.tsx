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
  onJumpIncidents: () => void;
}

export function StatusBanner({
  data,
  freshness,
  period,
  onJumpIncidents,
}: StatusBannerProps) {
  const overview = computeOverviewMetrics(data.services, period);
  const periodLabel = PERIOD_CONFIG.find((p) => p.key === period)?.label || "7 天";
  const openIncidents: IncidentV2[] = data.incidents.filter((i) => i.state === "open");

  let headline = `${overview.total} 项服务运行正常`;
  if (overview.downCount > 0) {
    headline = `${overview.downCount} 项服务出现中断（${overview.upCount}/${overview.total} 正常）`;
  } else if (overview.degradedCount > 0) {
    headline = `${overview.degradedCount} 项服务性能下降（${overview.upCount}/${overview.total} 正常）`;
  } else if (overview.unknownCount === overview.total && overview.total > 0) {
    headline = "服务状态待确认";
  }

  const isStale = freshness.level === "stale";
  const bannerCls =
    overview.overallStatus === "down"
      ? "is-down"
      : overview.overallStatus === "degraded"
      ? "is-degraded"
      : isStale
      ? "is-stale"
      : "is-operational";

  const sourceTag =
    data.source === "cloudflare-worker" ? "边缘实时采集" : "静态快照";

  return (
    <>
      <section className={`status-banner ${bannerCls}`} aria-live="polite">
        <div className="banner-left">
          <span className="status-beacon" aria-hidden="true">
            <span className="status-beacon-ring" />
            <span className="status-beacon-dot" />
          </span>

          <div className="banner-copy">
            <div className="banner-headline-row">
              <span className="banner-headline">{headline}</span>
              <span className="source-tag">{sourceTag}</span>
            </div>

            <div className={`banner-freshness ${isStale ? "is-stale" : ""}`}>
              <Clock size={12} strokeWidth={2} aria-hidden="true" />
              {isStale ? (
                <span>
                  监控数据已延迟 · 最近一次成功采集于{" "}
                  <span className="metric">{formatRelativeTime(freshness.lastCheckAt)}</span>
                </span>
              ) : (
                <span>
                  最近检测于{" "}
                  <span className="metric">{formatRelativeTime(freshness.lastCheckAt)}</span>
                  {" · "}
                  <span>{data.probeLabel}</span>
                </span>
              )}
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
            <span className="banner-stat-label">{periodLabel}平均可用率</span>
          </div>
          <div className="banner-stat">
            <MetricNumber
              value={overview.avgLatencyMs}
              suffix=" ms"
              className="banner-stat-value"
            />
            <span className="banner-stat-label">{periodLabel}平均响应</span>
          </div>
          {overview.avgCoveragePct !== null && (
            <div className="banner-stat">
              <MetricNumber
                value={overview.avgCoveragePct}
                decimals={1}
                suffix="%"
                className="banner-stat-value"
              />
              <span className="banner-stat-label">采样覆盖率</span>
            </div>
          )}
        </div>
      </section>

      {openIncidents.length > 0 && (
        <div className="incident-alert-strip" role="alert">
          <div style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
            <AlertTriangle size={15} strokeWidth={2} color="var(--warning)" />
            <span>
              <strong>当前有 {openIncidents.length} 条进行中的事件：</strong>
              #{openIncidents[0].number} {openIncidents[0].title}
            </span>
          </div>
          <button type="button" className="btn btn-secondary" onClick={onJumpIncidents}>
            查看事件时间线
          </button>
        </div>
      )}
    </>
  );
}
