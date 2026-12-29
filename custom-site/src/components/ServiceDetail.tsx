import * as Dialog from "@radix-ui/react-dialog";
import type {
  HeartbeatSample,
  IncidentV2,
  PeriodKey,
  PeriodMetric,
  StatusServiceV2,
} from "@shared/contracts";
import { PERIOD_CONFIG } from "@shared/services";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Globe, X } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useEffect, useMemo, useState } from "react";
import {
  VersionAheadError,
  compareVersion,
  fetchServiceDetailResult,
  sameVersion,
  type Representation,
  type ServiceDetailResult,
  type Version,
} from "../lib/api";
import {
  formatFullDateTime,
  formatLocalMonthDay,
  formatRelativeTime,
  formatShortDateTime,
  incidentTitle,
  statusLabel,
} from "../lib/metrics";
import { springs, transitions } from "../lib/motion";
import { HeartbeatBar } from "./HeartbeatBar";
import { MetricNumber } from "./MetricNumber";
import { SegmentedControl } from "./SegmentedControl";

interface OriginOffset {
  x: number;
  y: number;
}

interface ServiceDetailProps {
  service: StatusServiceV2 | null;
  representation: Representation;
  overviewVersion: Version | null;
  versionToken: readonly [Representation, string | number, string | number] | null;
  intervalSeconds: number;
  incidents: IncidentV2[];
  initialPeriod: PeriodKey;
  nowMs?: number;
  originOffset: OriginOffset | null;
  onAheadVersion?: (version: Version) => void;
  onClose: () => void;
}

function LatencyChartSection({
  series,
  trend,
  intervalSeconds,
  metric,
  serviceName,
  range,
  onSwitchToWeek,
}: {
  series: HeartbeatSample[];
  trend?: { intervalSeconds: number; points: HeartbeatSample[] };
  intervalSeconds: number;
  metric: PeriodMetric | undefined;
  serviceName: string;
  range: PeriodKey;
  onSwitchToWeek: () => void;
}) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  useEffect(() => {
    setHoverIdx(null);
  }, [serviceName, range]);

  const chartSource = trend?.points?.length ? trend.points : series;
  const effectiveIntervalSec = trend?.intervalSeconds ?? intervalSeconds;
  const isAggregated = Boolean(trend?.points?.length);

  const points = useMemo(() => {
    return [...chartSource]
      .filter(
        (s) =>
          typeof s.latencyMs === "number" &&
          Number.isFinite(s.latencyMs) &&
          s.latencyMs >= 0 &&
          Number.isFinite(Date.parse(s.checkedAt))
      )
      .sort((a, b) => Date.parse(a.checkedAt) - Date.parse(b.checkedAt));
  }, [chartSource]);

  // 0 valid samples -> clean empty state, no duplicate empty percentile grid
  if (points.length === 0) {
    return (
      <div className="chart-card chart-empty">
        <p className="chart-empty-title">暂无响应记录</p>
        <p className="chart-empty-sub">当前统计周期内尚未收集到有效响应时间。</p>
      </div>
    );
  }

  // 1 valid sample -> focused single-check card (never plot 1 lonely dot + 5 identical metrics)
  if (points.length === 1) {
    const pt = points[0];
    const toneCls =
      pt.status === "down" ? "is-down" : pt.status === "degraded" ? "is-degraded" : "is-up";
    return (
      <div className="chart-card single-sample-card">
        <div className="single-sample-value metric">{pt.latencyMs} ms</div>
        <div className={`status-indicator ${toneCls}`}>
          <span className="status-dot" />
          <span>
            {pt.status === "down"
              ? "服务响应中断"
              : pt.status === "degraded"
              ? "服务响应较慢"
              : "服务响应正常"}
          </span>
        </div>
        <div className="single-sample-time metric">
          {formatFullDateTime(pt.checkedAt)}
          {pt.code !== null ? ` · HTTP ${pt.code}` : ""}
        </div>
        <div className="single-sample-hint">当前周期仅有 1 次检测</div>
        {range === "day" && (
          <button type="button" className="btn btn-secondary" onClick={onSwitchToWeek}>
            查看 7 天趋势
          </button>
        )}
      </div>
    );
  }

  // >= 2 samples: compute true timestamp-proportional X coordinates & break curve on large gaps
  const W = 600;
  const H = 158;
  const padL = 44;
  const padR = 14;
  const padT = 14;
  const padB = 26;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const timestamps = points.map((p) => Date.parse(p.checkedAt));
  const minTs = timestamps[0];
  const maxTs = timestamps[timestamps.length - 1];
  const tsSpan = Math.max(1, maxTs - minTs);

  const rts = points.map((p) => p.latencyMs as number);
  const maxVal = Math.max(...rts, 100);
  const yMax = Math.ceil((maxVal * 1.18) / 50) * 50;

  // Detect real sampling gaps (> 3x median step, minimum 2x standard interval) so we do not draw misleading lines
  const diffs: number[] = [];
  for (let i = 1; i < timestamps.length; i++) {
    const d = timestamps[i] - timestamps[i - 1];
    if (d > 0) diffs.push(d);
  }
  const sortedDiffs = [...diffs].sort((a, b) => a - b);
  const medianDiff = sortedDiffs.length
    ? sortedDiffs[Math.floor(sortedDiffs.length / 2)]
    : Infinity;
  const gapThresholdMs = Math.max(medianDiff * 3, effectiveIntervalSec * 2500);

  const coords = points.map((p, i) => {
    const x =
      maxTs === minTs
        ? padL + (i / (points.length - 1)) * plotW
        : padL + ((timestamps[i] - minTs) / tsSpan) * plotW;
    const y = padT + plotH - ((p.latencyMs as number) / yMax) * plotH;
    const breakBefore = i > 0 && timestamps[i] - timestamps[i - 1] > gapThresholdMs;
    return { x, y, p, breakBefore };
  });

  // Group into continuous segments so gaps break the stroke & fill honestly
  const segments: Array<typeof coords> = [];
  let currentSeg: typeof coords = [];
  for (const c of coords) {
    if (c.breakBefore && currentSeg.length > 0) {
      segments.push(currentSeg);
      currentSeg = [c];
    } else {
      currentSeg.push(c);
    }
  }
  if (currentSeg.length > 0) segments.push(currentSeg);

  const activePoint = hoverIdx !== null ? coords[hoverIdx] : null;
  const isDailyAggregate = isAggregated && effectiveIntervalSec >= 86400;
  const isSubDaySpan = !isDailyAggregate && tsSpan < 24 * 3600_000;
  const timeOnlyFmt = new Intl.DateTimeFormat("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const formatAxisLabel = (iso: string) => {
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return "—";
    if (isDailyAggregate) {
      return formatLocalMonthDay(new Date(ms + 12 * 3600_000).toISOString());
    }
    if (isSubDaySpan) {
      return timeOnlyFmt.format(new Date(ms));
    }
    return formatLocalMonthDay(iso);
  };
  const formatHoverLabel = (iso: string) => {
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return "—";
    if (isDailyAggregate) {
      return new Date(ms + 12 * 3600_000).toLocaleDateString("zh-CN", {
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      });
    }
    return formatFullDateTime(iso);
  };
  const showFullPercentiles =
    points.length >= 5 &&
    metric?.p75Ms !== null &&
    metric?.p75Ms !== undefined &&
    metric?.p95Ms !== null &&
    metric?.p95Ms !== undefined;

  // Pick up to 5 well-spaced X-axis labels
  const labelIndices: number[] = [];
  const maxLabels = Math.min(5, coords.length);
  if (maxLabels === coords.length) {
    for (let i = 0; i < coords.length; i++) labelIndices.push(i);
  } else {
    const minPxGap = 86;
    labelIndices.push(0);
    let lastX = coords[0].x;
    for (let i = 1; i < coords.length - 1; i++) {
      if (coords[i].x - lastX >= minPxGap && coords[coords.length - 1].x - coords[i].x >= minPxGap) {
        labelIndices.push(i);
        lastX = coords[i].x;
      }
    }
    labelIndices.push(coords.length - 1);
  }

  const handleScrub = (clientX: number, svgEl: SVGSVGElement) => {
    const rect = svgEl.getBoundingClientRect();
    const relX = ((clientX - rect.left) / rect.width) * W;
    let best = 0;
    let bestDist = Infinity;
    for (let i = 0; i < coords.length; i++) {
      const dist = Math.abs(coords[i].x - relX);
      if (dist < bestDist) {
        bestDist = dist;
        best = i;
      }
    }
    setHoverIdx(best);
  };

  return (
    <div className="chart-card">
      <div className="chart-scrub-bar metric">
        {activePoint ? (
          <>
            <span>{formatHoverLabel(activePoint.p.checkedAt)}</span>
            <span style={{ color: "var(--text)", fontWeight: 600 }}>
              {activePoint.p.latencyMs} ms
              {activePoint.p.code !== null ? ` · HTTP ${activePoint.p.code}` : ""}
            </span>
          </>
        ) : (
          <>
            <span>
              {isAggregated
                ? effectiveIntervalSec >= 86400
                  ? "日均响应时间（ms）"
                  : "小时平均响应（ms）"
                : "悬停或滑动查看单次响应"}
            </span>
            <span>
              共 {points.length} {isAggregated ? "个时段" : "次有效检测"}
            </span>
          </>
        )}
      </div>

      <svg
        className="chart-svg"
        viewBox={`0 0 ${W} ${H}`}
        role="img"
        aria-label={`${serviceName} 响应时间趋势图`}
        onPointerMove={(e) => handleScrub(e.clientX, e.currentTarget)}
        onPointerDown={(e) => handleScrub(e.clientX, e.currentTarget)}
        onPointerLeave={() => setHoverIdx(null)}
        onPointerCancel={() => setHoverIdx(null)}
      >
        <defs>
          <linearGradient id="v2LatencyFill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--success-bar)" stopOpacity="0.22" />
            <stop offset="100%" stopColor="var(--success-bar)" stopOpacity="0.01" />
          </linearGradient>
        </defs>

        {[0, 0.25, 0.5, 0.75, 1].map((ratio) => {
          const y = padT + plotH - ratio * plotH;
          const val = Math.round(yMax * ratio);
          return (
            <g key={ratio}>
              <line
                x1={padL}
                y1={y}
                x2={W - padR}
                y2={y}
                stroke="var(--hairline)"
                strokeDasharray="3 3"
              />
              <text
                x={padL - 8}
                y={y + 4}
                textAnchor="end"
                fill="var(--text-tertiary)"
                fontSize="11.5"
                fontFamily="var(--font-mono)"
              >
                {val}
              </text>
            </g>
          );
        })}

        {segments.map((seg, sIdx) => {
          if (seg.length < 2) return null;
          const dLine = seg
            .map((c, idx) => `${idx === 0 ? "M" : "L"}${c.x.toFixed(1)},${c.y.toFixed(1)}`)
            .join(" ");
          const dArea = `${dLine} L${seg[seg.length - 1].x.toFixed(1)},${(padT + plotH).toFixed(1)} L${seg[0].x.toFixed(1)},${(padT + plotH).toFixed(1)} Z`;
          return (
            <g key={`seg-${sIdx}`}>
              <path d={dArea} fill="url(#v2LatencyFill)" />
              <path
                d={dLine}
                fill="none"
                stroke="var(--success)"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </g>
          );
        })}

        {activePoint && (
          <line
            x1={activePoint.x}
            y1={padT}
            x2={activePoint.x}
            y2={padT + plotH}
            stroke="var(--text-tertiary)"
            strokeWidth="1"
            strokeDasharray="2 2"
          />
        )}

        {coords.map((c, idx) => {
          const isFocused = hoverIdx === idx;
          const isGapEdge = c.breakBefore || Boolean(coords[idx + 1]?.breakBefore);
          if (coords.length > 40 && !isFocused && !isGapEdge) return null;
          return (
            <circle
              key={c.p.id}
              cx={c.x}
              cy={c.y}
              r={isFocused ? 5 : 3.2}
              fill="var(--surface)"
              stroke="var(--success)"
              strokeWidth={isFocused ? 2.5 : 1.8}
            />
          );
        })}

        {labelIndices.map((idx) => {
          const c = coords[idx];
          return (
            <text
              key={`lbl-${c.p.id}`}
              x={c.x}
              y={H - 6}
              textAnchor={
                idx === 0 ? "start" : idx === coords.length - 1 ? "end" : "middle"
              }
              fill="var(--text-tertiary)"
              fontSize="11.5"
              fontFamily="var(--font-mono)"
            >
              {formatAxisLabel(c.p.checkedAt)}
            </text>
          );
        })}
      </svg>

      <div
        className={`percentiles-row metric ${showFullPercentiles ? "" : "is-compact"}`}
      >
        <div className="pct-cell">
          <span className="pct-label">最小</span>
          <MetricNumber value={metric?.minMs} suffix=" ms" className="pct-val" />
        </div>
        <div className="pct-cell">
          <span className="pct-label">平均</span>
          <MetricNumber value={metric?.avgMs} suffix=" ms" className="pct-val" />
        </div>
        {showFullPercentiles && (
          <>
            <div className="pct-cell">
              <span className="pct-label">P75</span>
              <MetricNumber value={metric?.p75Ms} suffix=" ms" className="pct-val" />
            </div>
            <div className="pct-cell">
              <span className="pct-label">P95</span>
              <MetricNumber value={metric?.p95Ms} suffix=" ms" className="pct-val" />
            </div>
          </>
        )}
        <div className="pct-cell">
          <span className="pct-label">最大</span>
          <MetricNumber value={metric?.maxMs} suffix=" ms" className="pct-val" />
        </div>
      </div>
    </div>
  );
}

export function ServiceDetail({
  service,
  representation,
  overviewVersion,
  versionToken,
  intervalSeconds,
  incidents,
  initialPeriod,
  nowMs,
  originOffset,
  onAheadVersion,
  onClose,
}: ServiceDetailProps) {
  const queryClient = useQueryClient();
  const [range, setRange] = useState<PeriodKey>(initialPeriod);
  const [syncedTarget, setSyncedTarget] = useState<{ slug: string | null; initialPeriod: PeriodKey }>(() => ({
    slug: service?.slug ?? null,
    initialPeriod,
  }));
  const currentSlug = service?.slug ?? null;
  const needsSync = syncedTarget.slug !== currentSlug || syncedTarget.initialPeriod !== initialPeriod;
  // Use effectiveRange synchronously on the very first render pass so opening after 24h never fires a spurious month request
  const effectiveRange: PeriodKey = needsSync ? initialPeriod : range;
  if (needsSync) {
    setSyncedTarget({ slug: currentSlug, initialPeriod });
    setRange(initialPeriod);
  }

  const [isMobile, setIsMobile] = useState(
    () => typeof window !== "undefined" && window.matchMedia("(max-width: 680px)").matches
  );

  useEffect(() => {
    const mq = window.matchMedia("(max-width: 680px)");
    const onChange = () => setIsMobile(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  // R6: Single version-driven query key. Overview discovers the version; changing versionToken
  // automatically triggers exactly 1 detail fetch with zero duplicate invalidations or effects.
  const detailQueryKey = useMemo(
    () => ["service-detail", currentSlug, effectiveRange, ...(versionToken ?? ["none"])] as const,
    [currentSlug, effectiveRange, versionToken]
  );

  const detailQuery = useQuery<ServiceDetailResult>({
    queryKey: detailQueryKey,
    enabled: Boolean(service && versionToken),
    queryFn: async ({ signal }) => {
      const res = await fetchServiceDetailResult(
        service as StatusServiceV2,
        effectiveRange,
        representation,
        overviewVersion,
        signal,
        { isKnownValidSlug: true }
      );
      if (overviewVersion !== null) {
        if (!res.version) {
          throw new Error("已版本化主视图拒绝未版本化详情");
        }
        const cmp = compareVersion(res.version, overviewVersion);
        if (cmp < 0) {
          throw new Error("详情版本落后于当前总览版本");
        }
        if (cmp > 0) {
          onAheadVersion?.(res.version);
          throw new VersionAheadError(res.version);
        }
      }
      return res;
    },
    staleTime: representation === "static" ? 60_000 : Infinity,
    gcTime: 120_000,
    refetchInterval: false,
    refetchOnWindowFocus: false,
    retry: (failureCount, err) => !(err instanceof VersionAheadError) && failureCount < 1,
  });

  // Cancel departing in-flight detail requests when closing modal, switching slug/range, or version advancing
  useEffect(() => {
    if (!currentSlug || !versionToken) return;
    return () => {
      void queryClient.cancelQueries({ queryKey: detailQueryKey, exact: true });
    };
  }, [currentSlug, versionToken, detailQueryKey, queryClient]);

  // R8 strict same-version merge gate: NEVER mix versions (no >=, no slot-only, no unversioned-into-versioned)
  const matchedDetail = useMemo(() => {
    const d = detailQuery.data;
    if (!d || d.slug !== currentSlug || d.range !== effectiveRange) return undefined;
    if (overviewVersion !== null) {
      return sameVersion(d.version, overviewVersion) ? d : undefined;
    }
    return d.version === null && d.representation === representation ? d : undefined;
  }, [detailQuery.data, currentSlug, effectiveRange, overviewVersion, representation]);

  const activeService = service ? (matchedDetail?.service ?? service) : null;
  // Never pretend 36 heartbeats are a full 30d/range series when Worker detail is loading or failed
  const series = service
    ? matchedDetail?.series ?? (representation === "static" ? service.heartbeats : [])
    : [];

  const incidentPool = matchedDetail?.incidents ?? incidents;
  const relatedIncidents = useMemo(() => {
    if (!activeService) return [];
    return incidentPool.filter(
      (i) =>
        i.affectedSlugs?.includes(activeService.slug) ||
        i.title.toLowerCase().includes(activeService.name.toLowerCase()) ||
        i.title.toLowerCase().includes(activeService.slug.toLowerCase())
    );
  }, [incidentPool, activeService]);

  const metric =
    matchedDetail?.metric ??
    (effectiveRange === initialPeriod || representation === "static"
      ? service?.metrics[effectiveRange]
      : undefined);
  const periodOptions = PERIOD_CONFIG.map((p) => ({
    value: p.key as PeriodKey,
    label: p.shortLabel,
  }));

  const activeTimeline =
    matchedDetail?.timeline ??
    (effectiveRange === initialPeriod || representation === "static"
      ? service?.timelines[effectiveRange] ?? []
      : []);
  const hasUnmonitored = activeTimeline.some((b) => b.status === "unmonitored");
  const hasGap = activeTimeline.some((b) => b.status === "gap");

  const dx = originOffset ? Math.max(-180, Math.min(180, originOffset.x * 0.26)) : 0;
  const dy = originOffset ? Math.max(-120, Math.min(120, originOffset.y * 0.26)) : 18;

  const dialogInitial = isMobile
    ? { opacity: 0.92, y: "100%", x: 0, scale: 1 }
    : { opacity: 0, x: dx, y: dy, scale: 0.9 };
  const dialogAnimate = { opacity: 1, x: 0, y: 0, scale: 1 };
  const dialogExit = isMobile
    ? { opacity: 0.85, y: "100%", x: 0, scale: 1 }
    : { opacity: 0, x: dx * 0.6, y: dy * 0.6, scale: 0.93 };

  return (
    <Dialog.Root open={Boolean(service)} onOpenChange={(open) => !open && onClose()}>
      <AnimatePresence>
        {activeService && (
          <Dialog.Portal forceMount>
            <Dialog.Overlay asChild>
              <motion.div
                className="detail-overlay"
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                transition={transitions.backdrop}
              />
            </Dialog.Overlay>

            <div className="detail-positioner">
              <Dialog.Content
                asChild
                onOpenAutoFocus={(e) => e.preventDefault()}
              >
                <motion.div
                  className="detail-content"
                  initial={dialogInitial}
                  animate={dialogAnimate}
                  exit={dialogExit}
                  transition={springs.detail}
                >
                  <div className="detail-header">
                    <div className="detail-head-left">
                      <span
                        className={`service-logo is-lg ${
                          activeService.iconFit === "cover" ? "is-cover" : ""
                        } ${activeService.slug === "it-tools" ? "has-dark-icon" : ""}`}
                        data-slug={activeService.slug}
                        aria-hidden="true"
                      >
                        {activeService.iconUrl ? (
                          <>
                            <img
                              src={`${activeService.iconUrl}?v=2`}
                              alt=""
                              className={activeService.slug === "it-tools" ? "icon-light" : undefined}
                            />
                            {activeService.slug === "it-tools" && (
                              <img
                                src="/icons/it-tools-dark.png?v=2"
                                alt=""
                                className="icon-dark"
                              />
                            )}
                          </>
                        ) : (
                          <Globe size={20} strokeWidth={1.8} />
                        )}
                      </span>
                      <div style={{ minWidth: 0 }}>
                        <div className="detail-title-row">
                          <Dialog.Title className="detail-title">
                            {activeService.name}
                          </Dialog.Title>
                          <span className={`status-indicator is-${activeService.status}`}>
                            <span className="status-dot" />
                            <span>{statusLabel(activeService.status)}</span>
                          </span>
                        </div>
                        <Dialog.Description className="detail-sub">
                          {activeService.groupLabel}
                        </Dialog.Description>
                      </div>
                    </div>

                    <div className="detail-header-period">
                      <SegmentedControl
                        options={periodOptions}
                        value={effectiveRange}
                        onChange={setRange}
                        layoutId="detail-period-pill"
                        ariaLabel="详情统计周期"
                        size="sm"
                      />
                    </div>

                    <div className="detail-head-actions">
                      <a
                        className="btn btn-secondary visit-service"
                        href={activeService.visitUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        aria-label={`访问 ${activeService.name}（新窗口）`}
                      >
                        访问服务
                      </a>
                      <Dialog.Close asChild>
                        <button type="button" className="icon-btn" aria-label="关闭详情">
                          <X size={16} strokeWidth={2} />
                        </button>
                      </Dialog.Close>
                    </div>
                  </div>

                  <div className="detail-body">
                    <div className="detail-bento">
                      {/* Left Primary Column: KPI Strip + Trend Chart + Availability Bars */}
                      <div className="detail-col-main">
                        <div className="detail-kpis">
                          <div className="kpi-tile">
                            <div className="kpi-label">最近响应</div>
                            <MetricNumber
                              value={activeService.lastCheck.latencyMs}
                              suffix=" ms"
                              className="kpi-value"
                            />
                            <div className="kpi-sub metric">
                              {activeService.lastCheck.code !== null
                                ? `HTTP ${activeService.lastCheck.code}`
                                : "—"}
                            </div>
                          </div>

                          <div className="kpi-tile">
                            <div className="kpi-label">
                              {PERIOD_CONFIG.find((p) => p.key === effectiveRange)?.label}可用率
                            </div>
                            <MetricNumber
                              value={metric?.uptimePct}
                              decimals={2}
                              suffix="%"
                              className="kpi-value"
                            />
                            <div className="kpi-sub metric">
                              平均 {metric?.avgMs == null ? "—" : `${metric.avgMs} ms`}
                            </div>
                          </div>

                          <div className="kpi-tile">
                            <div className="kpi-label">采样覆盖率</div>
                            <MetricNumber
                              value={metric?.coveragePct}
                              decimals={1}
                              suffix="%"
                              className="kpi-value"
                            />
                            <div className="kpi-sub metric">
                              已检测 {metric?.sampleCount ?? 0} 次
                            </div>
                          </div>

                          <div className="kpi-tile">
                            <div className="kpi-label">最近检测</div>
                            <div className="kpi-value metric kpi-value-rel">
                              {formatRelativeTime(activeService.lastCheck.checkedAt, nowMs)}
                            </div>
                            <div className="kpi-sub metric">
                              {formatShortDateTime(activeService.lastCheck.checkedAt)}
                            </div>
                          </div>
                        </div>

                        <div>
                          <div className="detail-section-head">
                            <h3 className="detail-section-title">响应时间趋势</h3>
                          </div>

                          <LatencyChartSection
                            series={series}
                            trend={matchedDetail?.trend}
                            intervalSeconds={intervalSeconds}
                            metric={metric}
                            serviceName={activeService.name}
                            range={effectiveRange}
                            onSwitchToWeek={() => setRange("week")}
                          />
                        </div>

                        <div>
                          <div className="detail-section-head">
                            <h3 className="detail-section-title">历史可用性</h3>
                            <div className="legend-row">
                              <span className="legend-item">
                                <span className="legend-swatch is-up" />
                                <span>正常</span>
                              </span>
                              {hasUnmonitored && (
                                <span className="legend-item">
                                  <span className="legend-swatch is-unmonitored" />
                                  <span>尚未监控</span>
                                </span>
                              )}
                              {hasGap && (
                                <span className="legend-item">
                                  <span className="legend-swatch is-gap" />
                                  <span>暂无数据</span>
                                </span>
                              )}
                            </div>
                          </div>
                          <div className="detail-availability-box">
                            <HeartbeatBar
                              mode={effectiveRange}
                              timelines={activeService.timelines}
                              heartbeats={series}
                              startTime={activeService.startTime}
                              intervalSeconds={intervalSeconds}
                              serviceName={activeService.name}
                              showHttpCode
                            />
                          </div>
                        </div>
                      </div>

                      {/* Right Side Column: Recent Checks + Incident Status */}
                      <div className="detail-col-side">
                        <div className="detail-side-checks">
                          <div className="detail-section-head">
                            <h3 className="detail-section-title">最近检测记录</h3>
                            <span className="detail-section-meta metric">
                              最近 {Math.min(9, series.length)} 次
                            </span>
                          </div>
                          <div className="checks-table-wrap">
                            <table className="checks-table">
                              <thead>
                                <tr>
                                  <th>检测时间</th>
                                  <th>状态</th>
                                  <th>状态码</th>
                                  <th className="col-num">耗时</th>
                                </tr>
                              </thead>
                              <tbody>
                                {series.length === 0 ? (
                                  <tr>
                                    <td
                                      colSpan={4}
                                      style={{ textAlign: "center", color: "var(--text-tertiary)" }}
                                    >
                                      暂无检测记录
                                    </td>
                                  </tr>
                                ) : (
                                  series.slice(0, 9).map((row) => (
                                    <tr key={row.id}>
                                      <td
                                        className="metric"
                                        title={formatFullDateTime(row.checkedAt)}
                                      >
                                        {formatShortDateTime(row.checkedAt)}
                                      </td>
                                      <td>
                                        <span className={`status-indicator is-${row.status}`}>
                                          <span className="status-dot" />
                                          <span>{statusLabel(row.status)}</span>
                                        </span>
                                      </td>
                                      <td className="metric">
                                        {row.code !== null ? `HTTP ${row.code}` : "—"}
                                      </td>
                                      <td className="metric col-num">
                                        {row.latencyMs !== null ? `${row.latencyMs} ms` : "—"}
                                      </td>
                                    </tr>
                                  ))
                                )}
                              </tbody>
                            </table>
                          </div>
                        </div>

                        {relatedIncidents.length > 0 ? (
                          <div className="detail-side-incidents">
                            <div className="detail-section-head">
                              <h3 className="detail-section-title">最近故障记录</h3>
                              <span className="detail-section-meta metric">
                                {relatedIncidents.length} 起
                              </span>
                            </div>
                            <div className="timeline-list">
                              {relatedIncidents.slice(0, 2).map((inc) => (
                                <div key={inc.number} className="detail-incident-mini">
                                  <div className="incident-card-head" style={{ marginBottom: 3 }}>
                                    <span className="detail-incident-title">
                                      {incidentTitle(inc.title)}
                                    </span>
                                    <span
                                      className={`status-indicator ${
                                        inc.state === "open" ? "is-down" : "is-up"
                                      }`}
                                    >
                                      <span className="status-dot" />
                                      <span>{inc.state === "open" ? "处理中" : "已恢复"}</span>
                                    </span>
                                  </div>
                                  <div className="detail-incident-time metric">
                                    {formatShortDateTime(inc.createdAt)}
                                  </div>
                                </div>
                              ))}
                            </div>
                          </div>
                        ) : (
                          <div className="detail-calm-card">
                            <span className="detail-calm-icon" aria-hidden="true">
                              <Check size={14} strokeWidth={2.5} />
                            </span>
                            <span className="detail-calm-text">近期无故障记录</span>
                            <span className="detail-calm-meta">运行平稳</span>
                          </div>
                        )}
                      </div>
                    </div>
                  </div>
                </motion.div>
              </Dialog.Content>
            </div>
          </Dialog.Portal>
        )}
      </AnimatePresence>
    </Dialog.Root>
  );
}
