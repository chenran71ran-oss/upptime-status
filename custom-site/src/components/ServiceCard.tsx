import type { BarMode, PeriodKey, StatusServiceV2 } from "@shared/contracts";
import { ArrowUpRight, Globe } from "lucide-react";
import { motion } from "motion/react";
import { getLatencyTone, statusLabel } from "../lib/metrics";
import { springs, transitions } from "../lib/motion";
import { HeartbeatBar } from "./HeartbeatBar";
import { MetricNumber } from "./MetricNumber";

const PERIOD_SHORT: Record<PeriodKey, string> = {
  day: "24 小时可用率",
  week: "7 天可用率",
  month: "30 天可用率",
  year: "1 年可用率",
  all: "总可用率",
};

interface ServiceCardProps {
  service: StatusServiceV2;
  period: PeriodKey;
  barMode: BarMode;
  showMinMax: boolean;
  onSelect: (slug: string) => void;
}

export function ServiceCard({
  service,
  period,
  barMode,
  showMinMax,
  onSelect,
}: ServiceCardProps) {
  const periodMetric = service.metrics[period] || service.metrics.all;
  const displayMs = periodMetric?.avgMs ?? service.lastCheck.latencyMs;
  const latencyTone = getLatencyTone(displayMs);

  return (
    <motion.article
      layout="position"
      transition={{
        layout: springs.layout,
        y: transitions.cardHover,
        scale: transitions.cardTap,
      }}
      whileHover={{ y: -2 }}
      whileTap={{ scale: 0.985 }}
      className={`service-card is-${service.status}`}
      role="button"
      tabIndex={0}
      aria-label={`查看 ${service.name} 监控详情`}
      onClick={() => onSelect(service.slug)}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onSelect(service.slug);
        }
      }}
    >
      <div className="card-header">
        <div className="card-identity">
          <span
            className={`service-logo ${service.iconFit === "cover" ? "is-cover" : ""}`}
            aria-hidden="true"
          >
            {service.iconUrl ? (
              <img
                src={service.iconUrl}
                alt=""
                loading="lazy"
                decoding="async"
              />
            ) : (
              <Globe size={18} strokeWidth={1.8} />
            )}
          </span>
          <div className="card-titles">
            <div className="card-name-row">
              <h2 className="card-name">{service.name}</h2>
              <a
                className="card-ext"
                href={service.visitUrl}
                target="_blank"
                rel="noopener noreferrer"
                title={`访问 ${service.hostname}`}
                aria-label={`访问 ${service.name}`}
                onClick={(e) => e.stopPropagation()}
              >
                <ArrowUpRight size={14} strokeWidth={2} />
              </a>
            </div>
            <div className="card-sub">
              <span>{service.groupLabel}</span>
              <span> · </span>
              <span className="metric">{service.hostname}</span>
            </div>
          </div>
        </div>

        <span className={`status-indicator is-${service.status}`}>
          <span className="status-dot" aria-hidden="true" />
          <span>{statusLabel(service.status)}</span>
        </span>
      </div>

      <div className="card-metrics">
        <div className="card-uptime">
          <MetricNumber
            value={periodMetric?.uptimePct}
            decimals={2}
            suffix="%"
            className="card-uptime-val"
          />
          <span className="card-uptime-label">{PERIOD_SHORT[period]}</span>
        </div>

        <div className="card-right-metrics">
          {showMinMax && periodMetric?.minMs !== null && periodMetric?.maxMs !== null ? (
            <span className={`latency-val metric is-${latencyTone}`}>
              {periodMetric.minMs}–{periodMetric.maxMs} ms
            </span>
          ) : (
            <MetricNumber
              value={displayMs}
              suffix=" ms"
              className={`latency-val is-${latencyTone}`}
            />
          )}
          {service.lastCheck.code !== null && (
            <span className="http-code-text metric">HTTP {service.lastCheck.code}</span>
          )}
        </div>
      </div>

      <HeartbeatBar
        mode={barMode}
        timelines={service.timelines}
        heartbeats={service.heartbeats}
        startTime={service.startTime}
        serviceName={service.name}
      />
    </motion.article>
  );
}
