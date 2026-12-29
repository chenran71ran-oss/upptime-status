import type { BarMode, HeartbeatSample, PeriodKey, TimelineBucket } from "@shared/contracts";
import { AnimatePresence, motion } from "motion/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  formatBucketRange,
  formatFullDateTime,
  formatLocalMonthDay,
  formatShortDateTime,
  statusLabel,
} from "../lib/metrics";
import { springs } from "../lib/motion";

interface HeartbeatBarProps {
  mode: BarMode;
  timelines: Record<PeriodKey, TimelineBucket[]>;
  heartbeats: HeartbeatSample[];
  startTime: string | null;
  intervalSeconds: number;
  serviceName: string;
  showHttpCode?: boolean;
  compactAxis?: boolean;
}

interface BarDatum {
  id: string;
  status: TimelineBucket["status"];
  rangeLabel: string;
  uptimePct: number | null;
  avgMs: number | null;
  maxMs: number | null;
  lastCode: number | null;
  sampleCount: number;
  expectedSamples: number;
  startAt: string;
  endAt: string;
}

function buildHeartbeatBars(heartbeats: HeartbeatSample[], highFreq: boolean): BarDatum[] {
  const TARGET = 36;
  const chronological = [...heartbeats].slice(0, TARGET).reverse();
  const bars: BarDatum[] = [];

  // Only pad up to 36 slots in high-frequency Worker mode; in daily static mode show real recorded checks
  if (highFreq && chronological.length < TARGET) {
    const padCount = TARGET - chronological.length;
    for (let i = 0; i < padCount; i++) {
      bars.push({
        id: `hb-pad-${i}`,
        status: "unmonitored",
        rangeLabel: "暂无记录",
        uptimePct: null,
        avgMs: null,
        maxMs: null,
        lastCode: null,
        sampleCount: 0,
        expectedSamples: 0,
        startAt: "",
        endAt: "",
      });
    }
  }

  for (const h of chronological) {
    bars.push({
      id: h.id,
      status: h.status === "unknown" ? "gap" : h.status,
      rangeLabel: formatFullDateTime(h.checkedAt),
      uptimePct:
        h.status === "down" ? 0 : h.status === "up" || h.status === "degraded" ? 100 : null,
      avgMs: h.latencyMs,
      maxMs: h.latencyMs,
      lastCode: h.code,
      sampleCount: 1,
      expectedSamples: 1,
      startAt: h.checkedAt,
      endAt: h.checkedAt,
    });
  }
  return bars;
}

export function HeartbeatBar({
  mode,
  timelines,
  heartbeats,
  startTime,
  intervalSeconds,
  serviceName,
  showHttpCode = false,
  compactAxis = true,
}: HeartbeatBarProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [activeIdx, setActiveIdx] = useState<number | null>(null);
  const [tooltipX, setTooltipX] = useState(0);

  const highFreq = intervalSeconds > 0 && intervalSeconds <= 1800;

  const bars: BarDatum[] = useMemo(() => {
    if (mode === "heartbeat") {
      return buildHeartbeatBars(heartbeats, highFreq);
    }
    const list = timelines[mode] || [];
    return list.map((b) => ({
      id: b.id,
      status: b.status,
      rangeLabel: formatBucketRange(b),
      uptimePct: b.uptimePct,
      avgMs: b.avgMs,
      maxMs: b.maxMs,
      lastCode: b.lastCode,
      sampleCount: b.sampleCount,
      expectedSamples: b.expectedSamples,
      startAt: b.startAt,
      endAt: b.endAt,
    }));
  }, [mode, timelines, heartbeats, highFreq]);

  useEffect(() => {
    setActiveIdx(null);
  }, [mode]);

  const updatePointerAtClientX = useCallback(
    (clientX: number) => {
      const container = rootRef.current;
      if (!container || bars.length === 0) return;
      const rect = container.getBoundingClientRect();
      const relX = Math.min(Math.max(0, clientX - rect.left), rect.width - 0.01);
      const idx = Math.min(bars.length - 1, Math.max(0, Math.floor((relX / rect.width) * bars.length)));
      setActiveIdx(idx);

      const tooltipWidth = Math.min(220, rect.width);
      const barCenter = ((idx + 0.5) / bars.length) * rect.width;
      const clampedX = Math.min(
        Math.max(0, barCenter - tooltipWidth / 2),
        Math.max(0, rect.width - tooltipWidth)
      );
      setTooltipX(clampedX);
    },
    [bars.length]
  );

  const activeBar = activeIdx !== null ? bars[activeIdx] : null;

  const formatDayAxisLabel = (iso: string): string => {
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return "—";
    const aligned = iso.endsWith("T00:00:00.000Z")
      ? new Date(ms + 12 * 3600_000).toISOString()
      : iso;
    return formatLocalMonthDay(aligned);
  };

  const axisLeft = useMemo(() => {
    if (mode === "heartbeat") {
      const count = heartbeats.length;
      return count > 0 ? `近 ${Math.min(36, count)} 次检测` : "暂无记录";
    }
    if (bars.length === 0) return "—";
    if (mode === "day") {
      return highFreq ? "24 小时前" : `近 24 小时 · ${bars.reduce((s, b) => s + b.sampleCount, 0)} 次检测`;
    }
    if (mode === "week") return "7 天前";
    if (mode === "month") {
      const monitored = bars.filter((b) => b.status !== "unmonitored").length;
      if (monitored < bars.length && startTime) {
        return `始于 ${formatDayAxisLabel(startTime)}`;
      }
      return formatDayAxisLabel(bars[0].startAt);
    }
    if (mode === "year") {
      return bars.length >= 50 ? "52 周前" : `始于 ${formatDayAxisLabel(bars[0].startAt)}`;
    }
    return formatDayAxisLabel(bars[0].startAt);
  }, [mode, bars, heartbeats.length, startTime, highFreq]);

  const axisRight =
    mode === "heartbeat"
      ? "最新"
      : mode === "day"
      ? highFreq
        ? "现在"
        : bars[bars.length - 1]?.startAt
        ? formatShortDateTime(bars[bars.length - 1].startAt)
        : "现在"
      : "今天";

  const isDense = bars.length > 34;
  const isSparse = bars.length <= 2;

  const dotColor =
    activeBar?.status === "up"
      ? "var(--success-bar)"
      : activeBar?.status === "degraded"
      ? "var(--warning-bar)"
      : activeBar?.status === "down"
      ? "var(--danger-bar)"
      : "var(--text-tertiary)";

  return (
    <div
      ref={rootRef}
      className="hb-root"
      onPointerMove={(e) => {
        if (e.pointerType === "mouse" || e.buttons > 0) {
          updatePointerAtClientX(e.clientX);
        }
      }}
      onPointerDown={(e) => {
        if (e.pointerType !== "mouse") {
          e.stopPropagation();
          updatePointerAtClientX(e.clientX);
        }
      }}
      onPointerLeave={() => setActiveIdx(null)}
      onPointerCancel={() => setActiveIdx(null)}
    >
      <AnimatePresence>
        {activeBar && (
          <motion.div
            key="hb-tooltip"
            className="hb-tooltip"
            role="tooltip"
            initial={{ opacity: 0, y: 6, x: tooltipX, scale: 0.96 }}
            animate={{ opacity: 1, y: 0, x: tooltipX, scale: 1 }}
            exit={{ opacity: 0, y: 4, scale: 0.97 }}
            transition={{
              x: springs.tooltip,
              opacity: { duration: 0.12 },
              y: { duration: 0.12 },
              scale: { duration: 0.12 },
            }}
          >
            <div className="hb-tt-range metric">{activeBar.rangeLabel}</div>
            <div className="hb-tt-status">
              <span className="hb-tt-status-left">
                <span className="status-dot" style={{ background: dotColor }} />
                <span>{statusLabel(activeBar.status)}</span>
              </span>
              {activeBar.uptimePct !== null && (
                <span className="metric">{activeBar.uptimePct.toFixed(2)}%</span>
              )}
            </div>

            {activeBar.status === "unmonitored" ? (
              <div className="hb-tt-rows">
                <span>说明</span>
                <strong>该时段尚未启用监控</strong>
              </div>
            ) : activeBar.status === "gap" ? (
              <div className="hb-tt-rows">
                <span>说明</span>
                <strong>该时段暂无检测记录</strong>
                {activeBar.expectedSamples > 0 && (
                  <>
                    <span>检测覆盖</span>
                    <strong className="metric">0/{activeBar.expectedSamples}</strong>
                  </>
                )}
              </div>
            ) : (
              <div className="hb-tt-rows">
                <span>{mode === "heartbeat" || activeBar.sampleCount === 1 ? "响应耗时" : "平均响应"}</span>
                <strong className="metric">
                  {activeBar.avgMs !== null ? `${activeBar.avgMs} ms` : "—"}
                </strong>
                {mode !== "heartbeat" && activeBar.maxMs !== null && activeBar.sampleCount > 1 && (
                  <>
                    <span>最慢响应</span>
                    <strong className="metric">{activeBar.maxMs} ms</strong>
                  </>
                )}
                {showHttpCode && activeBar.lastCode !== null && (
                  <>
                    <span>状态码</span>
                    <strong className="metric">HTTP {activeBar.lastCode}</strong>
                  </>
                )}
                {mode !== "heartbeat" && activeBar.expectedSamples > 0 && (
                  <>
                    <span>检测次数</span>
                    <strong className="metric">
                      {activeBar.sampleCount}/{activeBar.expectedSamples}
                    </strong>
                  </>
                )}
              </div>
            )}
          </motion.div>
        )}
      </AnimatePresence>

      {isSparse && bars.length > 0 ? (
        <div
          className="hb-single-row"
          role="img"
          aria-label={`${serviceName} 近 24 小时检测记录`}
        >
          {bars.map((bar, idx) => (
            <div
              key={bar.id}
              className={`hb-single-pill is-${bar.status} ${activeIdx === idx ? "is-active" : ""}`}
              onPointerEnter={(e) => updatePointerAtClientX(e.clientX)}
            >
              <span className="hb-single-bar" aria-hidden="true" />
              <span className="hb-single-text">
                {bar.status === "gap"
                  ? "暂无检测记录"
                  : `${statusLabel(bar.status)}${bar.avgMs !== null ? ` · ${bar.avgMs} ms` : ""}`}
              </span>
            </div>
          ))}
        </div>
      ) : (
        <div
          className={`hb-track ${isDense ? "is-dense" : ""} ${
            bars.length <= 10 ? "is-wide" : ""
          } ${activeIdx !== null ? "has-active" : ""}`}
          style={{ gridTemplateColumns: `repeat(${Math.max(1, bars.length)}, minmax(0, 1fr))` }}
          role="img"
          aria-label={`${serviceName} 运行状态柱形图`}
        >
          {bars.map((bar, idx) => {
            const isActive = activeIdx === idx;
            const isNeighbor = activeIdx !== null && Math.abs(activeIdx - idx) === 1;
            return (
              <span
                key={bar.id}
                className={`hb-bar is-${bar.status} ${isActive ? "is-active" : ""} ${
                  isNeighbor ? "is-neighbor" : ""
                }`}
                onPointerEnter={(e) => updatePointerAtClientX(e.clientX)}
              />
            );
          })}
        </div>
      )}

      {compactAxis && (
        <div className="hb-axis metric">
          <span>{axisLeft}</span>
          <span>{axisRight}</span>
        </div>
      )}
    </div>
  );
}
