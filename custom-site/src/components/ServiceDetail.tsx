import * as Dialog from "@radix-ui/react-dialog";
import type {
  HeartbeatSample,
  IncidentV2,
  PeriodKey,
  StatusResponseV2,
  StatusServiceV2,
} from "@shared/contracts";
import { PERIOD_CONFIG } from "@shared/services";
import { useQuery } from "@tanstack/react-query";
import { ArrowUpRight, Globe, X } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useEffect, useMemo, useState } from "react";
import { fetchServiceDetail } from "../lib/api";
import {
  formatFullDateTime,
  formatRelativeTime,
  formatShortDateTime,
  statusLabel,
} from "../lib/metrics";
import { springs, transitions } from "../lib/motion";
import { HeartbeatBar } from "./HeartbeatBar";
import { MetricNumber } from "./MetricNumber";
import { SegmentedControl } from "./SegmentedControl";

interface ServiceDetailProps {
  service: StatusServiceV2 | null;
  source: StatusResponseV2["source"];
  repoUrl: string;
  incidents: IncidentV2[];
  initialPeriod: PeriodKey;
  onClose: () => void;
}

function LatencyChart({ series, serviceName }: { series: HeartbeatSample[]; serviceName: string }) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const points = useMemo(
    () =>
      [...series]
        .filter((s) => typeof s.latencyMs === "number" && s.latencyMs > 0)
        .reverse(),
    [series]
  );

  if (points.length === 0) {
    return (
      <div style={{ padding: "32px 0", textAlign: "center", color: "var(--text-tertiary)", fontSize: 13 }}>
        该周期暂无响应时间采样记录
      </div>
    );
  }

  const W = 680;
  const H = 170;
  const padL = 42;
  const padR = 14;
  const padT = 14;
  const padB = 24;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const rts = points.map((p) => p.latencyMs as number);
  const maxVal = Math.max(...rts, 100);
  const yMax = Math.ceil((maxVal * 1.18) / 50) * 50;

  const coords = points.map((p, i) => {
    const x = points.length === 1 ? padL + plotW / 2 : padL + (i / (points.length - 1)) * plotW;
    const y = padT + plotH - ((p.latencyMs as number) / yMax) * plotH;
    return { x, y, p };
  });

  const linePath = coords
    .map((c, idx) => `${idx === 0 ? "M" : "L"}${c.x.toFixed(1)},${c.y.toFixed(1)}`)
    .join(" ");
  const areaPath = `${linePath} L${coords[coords.length - 1].x.toFixed(1)},${(padT + plotH).toFixed(1)} L${coords[0].x.toFixed(1)},${(padT + plotH).toFixed(1)} Z`;

  const labelStep = Math.max(1, Math.ceil(points.length / 5));
  const minTailGap = Math.max(2, Math.ceil(labelStep * 0.65));

  const activePoint = hoverIdx !== null ? coords[hoverIdx] : null;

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
    <div>
      <div className="chart-scrub-bar metric">
        {activePoint ? (
          <>
            <span>{formatFullDateTime(activePoint.p.checkedAt)}</span>
            <span style={{ color: "var(--text)", fontWeight: 600 }}>
              {activePoint.p.latencyMs} ms
              {activePoint.p.code !== null ? ` · HTTP ${activePoint.p.code}` : ""}
              {activePoint.p.colo ? ` · ${activePoint.p.colo}` : ""}
            </span>
          </>
        ) : (
          <>
            <span>悬停或滑动曲线查看单次采样</span>
            <span>共 {points.length} 个有效采样点</span>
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
                y={y + 3.5}
                textAnchor="end"
                fill="var(--text-tertiary)"
                fontSize="10.5"
                fontFamily="var(--font-mono)"
              >
                {val}
              </text>
            </g>
          );
        })}

        <path d={areaPath} fill="url(#v2LatencyFill)" />
        <path
          d={linePath}
          fill="none"
          stroke="var(--success)"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />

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
          return (
            <circle
              key={c.p.id}
              cx={c.x}
              cy={c.y}
              r={isFocused ? 5 : 3}
              fill="var(--surface)"
              stroke="var(--success)"
              strokeWidth={isFocused ? 2.5 : 1.8}
            />
          );
        })}

        {coords.map((c, idx) => {
          const show =
            idx === 0 ||
            idx === coords.length - 1 ||
            (idx % labelStep === 0 && coords.length - 1 - idx >= minTailGap);
          if (!show) return null;
          return (
            <text
              key={`lbl-${c.p.id}`}
              x={c.x}
              y={H - 5}
              textAnchor="middle"
              fill="var(--text-tertiary)"
              fontSize="10.5"
              fontFamily="var(--font-mono)"
            >
              {formatShortDateTime(c.p.checkedAt).slice(0, 5)}
            </text>
          );
        })}
      </svg>
    </div>
  );
}

export function ServiceDetail({
  service,
  source,
  repoUrl,
  incidents,
  initialPeriod,
  onClose,
}: ServiceDetailProps) {
  const [range, setRange] = useState<PeriodKey>(initialPeriod);

  useEffect(() => {
    if (service) setRange(initialPeriod);
  }, [service?.slug, initialPeriod]);

  const detailQuery = useQuery({
    queryKey: ["service-detail", service?.slug, range, source],
    enabled: Boolean(service),
    queryFn: ({ signal }) =>
      fetchServiceDetail(service as StatusServiceV2, range, source, signal),
    staleTime: 60_000,
    placeholderData: (prev) => prev,
  });

  const activeService = service ? (detailQuery.data?.service ?? service) : null;
  const series = service ? (detailQuery.data?.series ?? service.heartbeats) : [];

  const relatedIncidents = useMemo(() => {
    if (!activeService) return [];
    return incidents.filter(
      (i) =>
        i.affectedSlugs?.includes(activeService.slug) ||
        i.title.toLowerCase().includes(activeService.name.toLowerCase()) ||
        i.title.toLowerCase().includes(activeService.slug.toLowerCase())
    );
  }, [incidents, activeService]);

  const metric = activeService?.metrics[range] || activeService?.metrics.all;
  const periodOptions = PERIOD_CONFIG.map((p) => ({
    value: p.key as PeriodKey,
    label: p.shortLabel,
  }));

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
                  initial={{ opacity: 0, scale: 0.94, y: 20 }}
                  animate={{ opacity: 1, scale: 1, y: 0 }}
                  exit={{ opacity: 0, scale: 0.96, y: 14 }}
                  transition={springs.detail}
                >
                  <div className="detail-header">
                    <div className="detail-head-left">
                      <span
                        className={`service-logo is-lg ${
                          activeService.iconFit === "cover" ? "is-cover" : ""
                        }`}
                        aria-hidden="true"
                      >
                        {activeService.iconUrl ? (
                          <img src={activeService.iconUrl} alt="" />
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
                          {activeService.groupLabel} · {activeService.description}
                        </Dialog.Description>
                      </div>
                    </div>

                    <Dialog.Close asChild>
                      <button type="button" className="icon-btn" aria-label="关闭详情">
                        <X size={16} strokeWidth={2} />
                      </button>
                    </Dialog.Close>
                  </div>

                  <div className="detail-body">
                    <div className="detail-kpis">
                      <div className="kpi-tile">
                        <div className="kpi-label">当前响应</div>
                        <MetricNumber
                          value={activeService.lastCheck.latencyMs}
                          suffix=" ms"
                          className="kpi-value"
                        />
                        <div className="kpi-sub metric">
                          {activeService.lastCheck.code !== null
                            ? `HTTP ${activeService.lastCheck.code}`
                            : "无状态码"}
                        </div>
                      </div>

                      <div className="kpi-tile">
                        <div className="kpi-label">
                          {PERIOD_CONFIG.find((p) => p.key === range)?.label}可用率
                        </div>
                        <MetricNumber
                          value={metric?.uptimePct}
                          decimals={2}
                          suffix="%"
                          className="kpi-value"
                        />
                        <div className="kpi-sub metric">
                          采样 {metric?.sampleCount ?? 0}
                          {metric && metric.expectedSamples > 0
                            ? ` / ${metric.expectedSamples}`
                            : " 次"}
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
                        <div className="kpi-sub">仅计真实落盘探测</div>
                      </div>

                      <div className="kpi-tile">
                        <div className="kpi-label">最近检测</div>
                        <div className="kpi-value metric" style={{ fontSize: 15, paddingTop: 2 }}>
                          {formatRelativeTime(activeService.lastCheck.checkedAt)}
                        </div>
                        <div className="kpi-sub metric">
                          {formatShortDateTime(activeService.lastCheck.checkedAt)}
                        </div>
                      </div>
                    </div>

                    <div className="detail-section-head">
                      <h3 className="detail-section-title">响应时间趋势</h3>
                      <SegmentedControl
                        options={periodOptions}
                        value={range}
                        onChange={setRange}
                        layoutId="detail-period-pill"
                        ariaLabel="详情统计周期"
                        size="sm"
                      />
                    </div>

                    <div className="chart-card">
                      <LatencyChart series={series} serviceName={activeService.name} />
                      <div className="percentiles-row metric">
                        <div className="pct-cell">
                          <span className="pct-label">最小</span>
                          <MetricNumber value={metric?.minMs} suffix=" ms" className="pct-val" />
                        </div>
                        <div className="pct-cell">
                          <span className="pct-label">平均</span>
                          <MetricNumber value={metric?.avgMs} suffix=" ms" className="pct-val" />
                        </div>
                        <div className="pct-cell">
                          <span className="pct-label">P75</span>
                          <MetricNumber value={metric?.p75Ms} suffix=" ms" className="pct-val" />
                        </div>
                        <div className="pct-cell">
                          <span className="pct-label">P95</span>
                          <MetricNumber value={metric?.p95Ms} suffix=" ms" className="pct-val" />
                        </div>
                        <div className="pct-cell">
                          <span className="pct-label">最大</span>
                          <MetricNumber value={metric?.maxMs} suffix=" ms" className="pct-val" />
                        </div>
                      </div>
                    </div>

                    <div>
                      <div className="detail-section-head">
                        <h3 className="detail-section-title">历史可用性分布</h3>
                        <div className="legend-row">
                          <span className="legend-item">
                            <span className="legend-swatch is-up" />
                            <span>正常</span>
                          </span>
                          <span className="legend-item">
                            <span className="legend-swatch is-unmonitored" />
                            <span>尚未监控</span>
                          </span>
                          <span className="legend-item">
                            <span className="legend-swatch is-gap" />
                            <span>采集缺口</span>
                          </span>
                        </div>
                      </div>
                      <div className="detail-availability-box">
                        <HeartbeatBar
                          mode={range}
                          timelines={activeService.timelines}
                          heartbeats={series}
                          startTime={activeService.startTime}
                          serviceName={activeService.name}
                        />
                      </div>
                    </div>

                    {relatedIncidents.length > 0 && (
                      <div>
                        <div className="detail-section-head">
                          <h3 className="detail-section-title">相关故障记录</h3>
                          <span className="detail-section-meta metric">
                            {relatedIncidents.length} 条
                          </span>
                        </div>
                        <div className="timeline-list">
                          {relatedIncidents.slice(0, 3).map((inc) => (
                            <div key={inc.number} className="incident-card" style={{ padding: 14 }}>
                              <div className="incident-card-head">
                                <span style={{ fontWeight: 600 }}>
                                  #{inc.number} {inc.title}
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
                              <div className="incident-meta metric">
                                {formatFullDateTime(inc.createdAt)}
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    <div>
                      <div className="detail-section-head">
                        <h3 className="detail-section-title">最近探测记录</h3>
                        <span className="detail-section-meta metric">
                          最近 {Math.min(15, series.length)} 次
                        </span>
                      </div>
                      <div className="checks-table-wrap">
                        <table className="checks-table">
                          <thead>
                            <tr>
                              <th>探测时间</th>
                              <th>状态</th>
                              <th>状态码</th>
                              <th>响应耗时</th>
                              <th>来源</th>
                            </tr>
                          </thead>
                          <tbody>
                            {series.length === 0 ? (
                              <tr>
                                <td
                                  colSpan={5}
                                  style={{ textAlign: "center", color: "var(--text-tertiary)" }}
                                >
                                  暂无探测记录
                                </td>
                              </tr>
                            ) : (
                              series.slice(0, 15).map((row) => (
                                <tr key={row.id}>
                                  <td className="metric">{formatFullDateTime(row.checkedAt)}</td>
                                  <td>
                                    <span className={`status-indicator is-${row.status}`}>
                                      <span className="status-dot" />
                                      <span>{statusLabel(row.status)}</span>
                                    </span>
                                  </td>
                                  <td className="metric">
                                    {row.code !== null ? `HTTP ${row.code}` : "—"}
                                  </td>
                                  <td className="metric">
                                    {row.latencyMs !== null ? `${row.latencyMs} ms` : "—"}
                                  </td>
                                  <td className="metric">
                                    {row.colo ? (
                                      row.colo
                                    ) : row.hash ? (
                                      <a
                                        href={`${repoUrl}/commit/${row.hash}`}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                      >
                                        {row.hash}
                                      </a>
                                    ) : (
                                      "—"
                                    )}
                                  </td>
                                </tr>
                              ))
                            )}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  </div>

                  <div className="detail-footer">
                    <span className="detail-endpoint metric">
                      监测目标：{activeService.monitorUrl}（预期{" "}
                      {activeService.expectedStatusCodes.join("/")}）
                    </span>
                    <div className="detail-footer-actions">
                      <a
                        className="btn btn-secondary"
                        href={`${repoUrl}/commits/master/history/${encodeURIComponent(
                          activeService.slug
                        )}.yml`}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        监测历史
                        <ArrowUpRight size={14} />
                      </a>
                      <a
                        className="btn btn-primary"
                        href={activeService.visitUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        访问服务
                        <ArrowUpRight size={14} />
                      </a>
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
