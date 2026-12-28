import type { BarMode, PeriodKey, StatusServiceV2 } from "@shared/contracts";
import { Globe } from "lucide-react";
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
  intervalSeconds: number;
  showMinMax: boolean;
  onSelect: (slug: string, originRect?: DOMRect) => void;
}

export function ServiceCard({
  service,
  period,
  barMode,
  intervalSeconds,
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
      onClick={(e) => onSelect(service.slug, e.currentTarget.getBoundingClientRect())}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onSelect(service.slug, e.currentTarget.getBoundingClientRect());
        }
      }}
    >
      <div className="card-header">
        <div className="card-identity">
          <span
            className={`service-logo ${service.iconFit === "cover" ? "is-cover" : ""} ${
              service.slug === "it-tools" ? "has-dark-icon" : ""
            }`}
            data-slug={service.slug}
            aria-hidden="true"
          >
            {service.iconUrl ? (
              <>
                <img
                  src={`${service.iconUrl}?v=2`}
                  alt=""
                  className={service.slug === "it-tools" ? "icon-light" : undefined}
                  loading="lazy"
                  decoding="async"
                />
                {service.slug === "it-tools" && (
                  <img
                    src="/icons/it-tools-dark.png?v=2"
                    alt=""
                    className="icon-dark"
                    loading="lazy"
                    decoding="async"
                  />
                )}
              </>
            ) : (
              <Globe size={18} strokeWidth={1.8} />
            )}
          </span>
          <div className="card-titles">
            <h2 className="card-name">{service.name}</h2>
            <div className="card-sub">{service.groupLabel}</div>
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
        </div>
      </div>

      <HeartbeatBar
        mode={barMode}
        timelines={service.timelines}
        heartbeats={service.heartbeats}
        startTime={service.startTime}
        intervalSeconds={intervalSeconds}
        serviceName={service.name}
        showHttpCode={false}
      />
    </motion.article>
  );
}
