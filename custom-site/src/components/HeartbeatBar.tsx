import type { BarMode, HeartbeatSample, PeriodKey, TimelineBucket } from "@shared/contracts";
import { AnimatePresence, motion } from "motion/react";
import { useCallback, useMemo, useRef, useState } from "react";
import { formatFullDateTime, statusLabel } from "../lib/metrics";
import { springs } from "../lib/motion";

interface HeartbeatBarProps {
  mode: BarMode;
  timelines: Record<PeriodKey, TimelineBucket[]>;
  heartbeats: HeartbeatSample[];
  startTime: string | null;
  serviceName: string;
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
  colo?: string | null;
}

function buildHeartbeatBars(heartbeats: HeartbeatSample[]): BarDatum[] {
  const TARGET = 36;
  const chronological = [...heartbeats].slice(0, TARGET).reverse();
  const padCount = Math.max(0, TARGET - chronological.length);
  const bars: BarDatum[] = [];

  for (let i = 0; i < padCount; i++) {
    bars.push({
      id: `hb-pad-${i}`,
      status: "unmonitored",
      rangeLabel: "历史探测槽位",
      uptimePct: null,
      avgMs: null,
      maxMs: null,
      lastCode: null,
      sampleCount: 0,
      expectedSamples: 0,
    });
  }

  for (const h of chronological) {
    bars.push({
      id: h.id,
      status: h.status === "unknown" ? "gap" : h.status,
      rangeLabel: formatFullDateTime(h.checkedAt),
      uptimePct: h.status === "down" ? 0 : h.status === "up" ? 100 : 50,
      avgMs: h.latencyMs,
      maxMs: h.latencyMs,
      lastCode: h.code,
      sampleCount: 1,
      expectedSamples: 1,
      colo: h.colo,
    });
  }
  return bars;
}

export function HeartbeatBar({
  mode,
  timelines,
  heartbeats,
  startTime,
  serviceName,
  compactAxis = true,
}: HeartbeatBarProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [activeIdx, setActiveIdx] = useState<number | null>(null);
  const [tooltipX, setTooltipX] = useState(0);

  const bars: BarDatum[] = useMemo(() => {
    if (mode === "heartbeat") {
      return buildHeartbeatBars(heartbeats);
    }
    const list = timelines[mode] || timelines.month || [];
    return list.map((b) => ({
      id: b.id,
      status: b.status,
      rangeLabel: b.rangeLabel,
      uptimePct: b.uptimePct,
      avgMs: b.avgMs,
      maxMs: b.maxMs,
      lastCode: b.lastCode,
      sampleCount: b.sampleCount,
      expectedSamples: b.expectedSamples,
    }));
  }, [mode, timelines, heartbeats]);

  const updatePointerAtClientX = useCallback(
    (clientX: number) => {
      const container = rootRef.current;
      if (!container || bars.length === 0) return;
      const rect = container.getBoundingClientRect();
      const relX = Math.min(Math.max(0, clientX - rect.left), rect.width - 0.01);
      const idx = Math.min(bars.length - 1, Math.max(0, Math.floor((relX / rect.width) * bars.length)));
      setActiveIdx(idx);

      const tooltipWidth = 220;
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

  const axisLeft = useMemo(() => {
    if (mode === "heartbeat") {
      const count = heartbeats.length;
      return count > 0 ? `近 ${count} 次探测` : "暂无探测";
    }
    const list = timelines[mode] || [];
    if (!list.length) return "—";
    if (mode === "day") return "24 小时前";
    if (mode === "week") return "7 天前";
    if (mode === "month") {
      const monitored = list.filter((b) => b.status !== "unmonitored").length;
      if (monitored < 30 && startTime) {
        const d = new Date(startTime);
        return `始于 ${d.getMonth() + 1}月${d.getDate()}日`;
      }
      return list[0].label;
    }
    if (mode === "year") return "52 周前";
    return list[0].label;
  }, [mode, timelines, heartbeats.length, startTime]);

  const axisRight = mode === "heartbeat" ? "最新" : mode === "day" ? "现在" : "今天";
  const isDense = bars.length > 34;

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
                <span
                  className="status-dot"
                  style={{ background: dotColor }}
                />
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
                <strong>该时段无采样落盘</strong>
                <span>探测覆盖</span>
                <strong className="metric">0/{activeBar.expectedSamples || 1}</strong>
              </div>
            ) : (
              <div className="hb-tt-rows">
                <span>{mode === "heartbeat" ? "响应耗时" : "平均响应"}</span>
                <strong className="metric">
                  {activeBar.avgMs !== null ? `${activeBar.avgMs} ms` : "—"}
                </strong>
                {mode !== "heartbeat" && activeBar.maxMs !== null && activeBar.sampleCount > 1 && (
                  <>
                    <span>最慢响应</span>
                    <strong className="metric">{activeBar.maxMs} ms</strong>
                  </>
                )}
                {activeBar.lastCode !== null && (
                  <>
                    <span>状态码</span>
                    <strong className="metric">HTTP {activeBar.lastCode}</strong>
                  </>
                )}
                {mode !== "heartbeat" && activeBar.expectedSamples > 0 && (
                  <>
                    <span>探测覆盖</span>
                    <strong className="metric">
                      {activeBar.sampleCount}/{activeBar.expectedSamples}
                    </strong>
                  </>
                )}
                {activeBar.colo && (
                  <>
                    <span>探测节点</span>
                    <strong className="metric">{activeBar.colo}</strong>
                  </>
                )}
              </div>
            )}
          </motion.div>
        )}
      </AnimatePresence>

      <div
        className={`hb-track ${isDense ? "is-dense" : ""} ${activeIdx !== null ? "has-active" : ""}`}
        style={{ gridTemplateColumns: `repeat(${bars.length}, minmax(0, 1fr))` }}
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

      {compactAxis && (
        <div className="hb-axis metric">
          <span>{axisLeft}</span>
          <span>{axisRight}</span>
        </div>
      )}
    </div>
  );
}
