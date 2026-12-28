import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import * as Tooltip from "@radix-ui/react-tooltip";
import type { BarMode, PeriodKey, StatusServiceV2 } from "@shared/contracts";
import { GROUP_ORDER, PERIOD_CONFIG } from "@shared/services";
import { useQuery } from "@tanstack/react-query";
import {
  Activity,
  Check,
  Github,
  Moon,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Sun,
  X,
} from "lucide-react";
import { LayoutGroup, MotionConfig } from "motion/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { IncidentTimeline } from "./components/IncidentTimeline";
import { SegmentedControl, type SegmentedOption } from "./components/SegmentedControl";
import { ServiceCard } from "./components/ServiceCard";
import { ServiceDetail } from "./components/ServiceDetail";
import { StatusBanner } from "./components/StatusBanner";
import { useTheme } from "./hooks/useTheme";
import { fetchStatus } from "./lib/api";
import { computeFreshness, formatShortDateTime } from "./lib/metrics";

type NavView = "overview" | "incidents";
type StatusFilter = "all" | "up" | "issue";
type SortMode = "default" | "latency-asc" | "latency-desc" | "uptime-asc" | "name";

function TooltipIconButton({
  label,
  onClick,
  spinning = false,
  children,
}: {
  label: string;
  onClick: () => void;
  spinning?: boolean;
  children: React.ReactNode;
}) {
  return (
    <Tooltip.Root delayDuration={250}>
      <Tooltip.Trigger asChild>
        <button
          type="button"
          className={`icon-btn ${spinning ? "is-spinning" : ""}`}
          aria-label={label}
          onClick={onClick}
        >
          {children}
        </button>
      </Tooltip.Trigger>
      <Tooltip.Portal>
        <Tooltip.Content className="radix-tooltip" sideOffset={6}>
          {label}
        </Tooltip.Content>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}

export function App() {
  const { theme, toggleTheme } = useTheme();
  const searchRef = useRef<HTMLInputElement>(null);

  const [view, setView] = useState<NavView>("overview");
  const [period, setPeriod] = useState<PeriodKey>("month");
  const [useHeartbeatBars, setUseHeartbeatBars] = useState(false);
  const [showMinMax, setShowMinMax] = useState(false);
  const [group, setGroup] = useState("all");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [sortMode, setSortMode] = useState<SortMode>("default");
  const [query, setQuery] = useState("");
  const [selectedSlug, setSelectedSlug] = useState<string | null>(null);
  const [routeInitialized, setRouteInitialized] = useState(false);

  const statusQuery = useQuery({
    queryKey: ["status"],
    queryFn: ({ signal }) => fetchStatus(signal),
    staleTime: 60_000,
    refetchInterval: 300_000,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
    retry: 1,
  });

  const data = statusQuery.data;
  const freshness = useMemo(
    () => computeFreshness(data, statusQuery.dataUpdatedAt, statusQuery.isError),
    [data, statusQuery.dataUpdatedAt, statusQuery.isError]
  );

  // Handle deep-link routes: /history/:slug, /services/:slug, /incident/:number
  useEffect(() => {
    if (!data || routeInitialized) return;
    const pathname = window.location.pathname || "/";
    const svcMatch = pathname.match(/^\/(?:history|services)\/([a-zA-Z0-9_-]+)/);
    if (svcMatch && data.services.some((s) => s.slug === svcMatch[1])) {
      setSelectedSlug(svcMatch[1]);
    } else if (pathname.startsWith("/incident") || window.location.hash === "#incidents") {
      setView("incidents");
    }
    setRouteInitialized(true);
  }, [data, routeInitialized]);

  // Keep browser history in sync with modal open/close
  useEffect(() => {
    const onPopState = () => {
      const pathname = window.location.pathname || "/";
      const svcMatch = pathname.match(/^\/(?:history|services)\/([a-zA-Z0-9_-]+)/);
      if (svcMatch) {
        setSelectedSlug(svcMatch[1]);
      } else {
        setSelectedSlug(null);
        if (pathname.startsWith("/incident")) setView("incidents");
      }
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  const handleSelectService = useCallback((slug: string) => {
    setSelectedSlug(slug);
    try {
      window.history.pushState({ slug }, "", `/history/${encodeURIComponent(slug)}`);
    } catch {
      // ignore
    }
  }, []);

  const handleCloseDetail = useCallback(() => {
    setSelectedSlug(null);
    try {
      if (window.location.pathname.startsWith("/history/") || window.location.pathname.startsWith("/services/")) {
        window.history.pushState({}, "", "/");
      }
    } catch {
      // ignore
    }
  }, []);

  // Global "/" search shortcut
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        e.key === "/" &&
        !selectedSlug &&
        document.activeElement !== searchRef.current &&
        !/INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName || "")
      ) {
        e.preventDefault();
        setView("overview");
        searchRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [selectedSlug]);

  const openIncidentCount = useMemo(
    () => (data?.incidents || []).filter((i) => i.state === "open").length,
    [data]
  );

  const groupOptions = useMemo<SegmentedOption<string>[]>(() => {
    const services = data?.services || [];
    const counts = new Map<string, { label: string; count: number }>();
    for (const s of services) {
      const prev = counts.get(s.groupId);
      counts.set(s.groupId, { label: s.groupLabel, count: (prev?.count || 0) + 1 });
    }
    const opts: SegmentedOption<string>[] = [
      { value: "all", label: "全部", count: services.length },
    ];
    for (const id of GROUP_ORDER) {
      if (id === "all") continue;
      const entry = counts.get(id);
      if (entry) opts.push({ value: id, label: entry.label, count: entry.count });
    }
    return opts;
  }, [data]);

  const filteredServices = useMemo<StatusServiceV2[]>(() => {
    if (!data) return [];
    const q = query.trim().toLowerCase();
    let list = [...data.services];

    if (group !== "all") {
      list = list.filter((s) => s.groupId === group);
    }
    if (statusFilter === "up") {
      list = list.filter((s) => s.status === "up");
    } else if (statusFilter === "issue") {
      list = list.filter((s) => s.status !== "up");
    }
    if (q) {
      list = list.filter((s) =>
        `${s.name} ${s.hostname} ${s.groupLabel} ${s.description} ${s.slug}`
          .toLowerCase()
          .includes(q)
      );
    }

    if (sortMode === "latency-asc") {
      list.sort(
        (a, b) =>
          (a.metrics[period]?.avgMs ?? Number.MAX_SAFE_INTEGER) -
          (b.metrics[period]?.avgMs ?? Number.MAX_SAFE_INTEGER)
      );
    } else if (sortMode === "latency-desc") {
      list.sort(
        (a, b) => (b.metrics[period]?.avgMs ?? -1) - (a.metrics[period]?.avgMs ?? -1)
      );
    } else if (sortMode === "uptime-asc") {
      list.sort(
        (a, b) =>
          (a.metrics[period]?.uptimePct ?? 999) - (b.metrics[period]?.uptimePct ?? 999)
      );
    } else if (sortMode === "name") {
      list.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
    }

    return list;
  }, [data, group, statusFilter, query, sortMode, period]);

  const selectedService = useMemo(
    () => (selectedSlug ? data?.services.find((s) => s.slug === selectedSlug) || null : null),
    [data, selectedSlug]
  );

  const barMode: BarMode = useHeartbeatBars ? "heartbeat" : period;

  const hasExtraFilter =
    statusFilter !== "all" || sortMode !== "default" || useHeartbeatBars || showMinMax;

  const resetFilters = () => {
    setQuery("");
    setGroup("all");
    setStatusFilter("all");
    setSortMode("default");
    setUseHeartbeatBars(false);
    setShowMinMax(false);
  };

  const navOptions: SegmentedOption<NavView>[] = [
    { value: "overview", label: "状态总览" },
    { value: "incidents", label: "事件记录", alertCount: openIncidentCount },
  ];

  const periodOptions: SegmentedOption<PeriodKey>[] = PERIOD_CONFIG.map((p) => ({
    value: p.key as PeriodKey,
    label: p.shortLabel,
  }));

  const timezone = useMemo(() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || "Local";
    } catch {
      return "Local";
    }
  }, []);

  return (
    <MotionConfig reducedMotion="user">
      <Tooltip.Provider delayDuration={250}>
        <div className="app-shell">
          {/* Translucent Apple Sticky Topbar */}
          <header className="topbar">
            <div className="container topbar-inner">
              <a
                className="brand"
                href="/"
                onClick={(e) => {
                  e.preventDefault();
                  setView("overview");
                  handleCloseDetail();
                }}
              >
                <span className="brand-mark" aria-hidden="true">
                  <Activity size={17} strokeWidth={2.3} />
                </span>
                <span className="brand-text">
                  <span className="brand-title">{data?.site.name || "服务状态"}</span>
                  <span className="brand-sub metric">
                    {data?.site.cname || "status.chenran71ran.cc"}
                  </span>
                </span>
              </a>

              <div className="topbar-nav-wrap">
                <SegmentedControl
                  options={navOptions}
                  value={view}
                  onChange={setView}
                  layoutId="top-nav-pill"
                  ariaLabel="主视图切换"
                />
              </div>

              <div className="topbar-actions">
                <TooltipIconButton
                  label="立即刷新状态"
                  spinning={statusQuery.isFetching}
                  onClick={() => statusQuery.refetch()}
                >
                  <RefreshCw size={15} strokeWidth={2} />
                </TooltipIconButton>

                <TooltipIconButton
                  label={theme === "dark" ? "切换浅色外观" : "切换深色外观"}
                  onClick={toggleTheme}
                >
                  {theme === "dark" ? (
                    <Sun size={15} strokeWidth={2} />
                  ) : (
                    <Moon size={15} strokeWidth={2} />
                  )}
                </TooltipIconButton>

                <Tooltip.Root delayDuration={250}>
                  <Tooltip.Trigger asChild>
                    <a
                      className="icon-btn"
                      href={data?.repo.url || "https://github.com/chenran71ran-oss/upptime-status"}
                      target="_blank"
                      rel="noopener noreferrer"
                      aria-label="查看 GitHub 监测仓库"
                    >
                      <Github size={15} strokeWidth={2} />
                    </a>
                  </Tooltip.Trigger>
                  <Tooltip.Portal>
                    <Tooltip.Content className="radix-tooltip" sideOffset={6}>
                      GitHub 监测仓库
                    </Tooltip.Content>
                  </Tooltip.Portal>
                </Tooltip.Root>
              </div>
            </div>
          </header>

          <main className="container main-content">
            {/* Hero Header + Period Switch */}
            <section className="hero">
              <div className="hero-copy">
                <h1 className="hero-title">{data?.site.introTitle || "服务运行概览"}</h1>
                <p className="hero-desc">
                  {data?.site.introMessage ||
                    "查看各项服务的可用率、响应时间和故障记录。检测以服务入口或健康检查接口的响应为准，不涵盖登录后的功能。"}
                </p>
              </div>
              <div className="hero-controls">
                <SegmentedControl
                  options={periodOptions}
                  value={period}
                  onChange={(next) => {
                    setPeriod(next);
                    setUseHeartbeatBars(false);
                  }}
                  layoutId="hero-period-pill"
                  ariaLabel="统计周期"
                  size="sm"
                />
              </div>
            </section>

            {/* Loading / Error / Content */}
            {statusQuery.isPending && !data ? (
              <div className="empty-card">
                <p className="empty-title">正在读取服务状态…</p>
              </div>
            ) : statusQuery.isError && !data ? (
              <div className="empty-card">
                <p className="empty-title">无法获取监控数据</p>
                <p className="empty-sub metric">{(statusQuery.error as Error)?.message}</p>
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => statusQuery.refetch()}
                >
                  重试
                </button>
              </div>
            ) : data ? (
              <>
                <StatusBanner
                  data={data}
                  freshness={freshness}
                  period={period}
                  onJumpIncidents={() => setView("incidents")}
                />

                {view === "overview" ? (
                  <>
                    {/* Clean Toolbar */}
                    <div className="toolbar">
                      <div className="search-wrap">
                        <Search size={15} strokeWidth={2} className="search-icon" />
                        <input
                          ref={searchRef}
                          type="search"
                          className="search-input"
                          placeholder="搜索服务名称、域名或分组…"
                          value={query}
                          onChange={(e) => setQuery(e.target.value)}
                          aria-label="搜索服务"
                        />
                        {query ? (
                          <button
                            type="button"
                            className="search-clear"
                            aria-label="清空搜索"
                            onClick={() => setQuery("")}
                          >
                            <X size={12} />
                          </button>
                        ) : (
                          <kbd className="search-kbd">/</kbd>
                        )}
                      </div>

                      <div className="toolbar-controls">
                        <SegmentedControl
                          options={groupOptions}
                          value={group}
                          onChange={setGroup}
                          layoutId="group-filter-pill"
                          ariaLabel="按分组筛选"
                          size="sm"
                        />

                        <DropdownMenu.Root>
                          <DropdownMenu.Trigger asChild>
                            <button
                              type="button"
                              className={`filter-trigger ${hasExtraFilter ? "has-active" : ""}`}
                              aria-label="视图与排序选项"
                            >
                              <SlidersHorizontal size={14} strokeWidth={2} />
                              <span>视图与排序</span>
                              {hasExtraFilter && <span className="filter-dot" aria-hidden="true" />}
                            </button>
                          </DropdownMenu.Trigger>
                          <DropdownMenu.Portal>
                            <DropdownMenu.Content
                              className="dropdown-content"
                              align="end"
                              sideOffset={6}
                            >
                              <DropdownMenu.Label className="dropdown-label">
                                状态柱视图
                              </DropdownMenu.Label>
                              <DropdownMenu.Item
                                className="dropdown-item"
                                onSelect={() => setUseHeartbeatBars(false)}
                              >
                                <span>按所选周期聚合</span>
                                {!useHeartbeatBars && (
                                  <span className="dropdown-check">
                                    <Check size={14} />
                                  </span>
                                )}
                              </DropdownMenu.Item>
                              <DropdownMenu.Item
                                className="dropdown-item"
                                onSelect={() => setUseHeartbeatBars(true)}
                              >
                                <span>实时心跳（最近 36 次）</span>
                                {useHeartbeatBars && (
                                  <span className="dropdown-check">
                                    <Check size={14} />
                                  </span>
                                )}
                              </DropdownMenu.Item>
                              <DropdownMenu.Item
                                className="dropdown-item"
                                onSelect={() => setShowMinMax((v) => !v)}
                              >
                                <span>显示最小–最大延迟区间</span>
                                {showMinMax && (
                                  <span className="dropdown-check">
                                    <Check size={14} />
                                  </span>
                                )}
                              </DropdownMenu.Item>

                              <DropdownMenu.Separator className="dropdown-sep" />
                              <DropdownMenu.Label className="dropdown-label">
                                状态筛选
                              </DropdownMenu.Label>
                              {(
                                [
                                  ["all", "全部状态"],
                                  ["up", "仅看正常"],
                                  ["issue", "仅看异常 / 降级"],
                                ] as const
                              ).map(([val, lbl]) => (
                                <DropdownMenu.Item
                                  key={val}
                                  className="dropdown-item"
                                  onSelect={() => setStatusFilter(val)}
                                >
                                  <span>{lbl}</span>
                                  {statusFilter === val && (
                                    <span className="dropdown-check">
                                      <Check size={14} />
                                    </span>
                                  )}
                                </DropdownMenu.Item>
                              ))}

                              <DropdownMenu.Separator className="dropdown-sep" />
                              <DropdownMenu.Label className="dropdown-label">
                                排序方式
                              </DropdownMenu.Label>
                              {(
                                [
                                  ["default", "默认顺序"],
                                  ["latency-asc", "响应最快优先"],
                                  ["latency-desc", "响应最慢优先"],
                                  ["uptime-asc", "可用率从低到高"],
                                  ["name", "按名称排序"],
                                ] as const
                              ).map(([val, lbl]) => (
                                <DropdownMenu.Item
                                  key={val}
                                  className="dropdown-item"
                                  onSelect={() => setSortMode(val)}
                                >
                                  <span>{lbl}</span>
                                  {sortMode === val && (
                                    <span className="dropdown-check">
                                      <Check size={14} />
                                    </span>
                                  )}
                                </DropdownMenu.Item>
                              ))}

                              {hasExtraFilter && (
                                <>
                                  <DropdownMenu.Separator className="dropdown-sep" />
                                  <DropdownMenu.Item
                                    className="dropdown-item"
                                    onSelect={resetFilters}
                                  >
                                    <span style={{ color: "var(--accent)", fontWeight: 550 }}>
                                      恢复默认视图
                                    </span>
                                  </DropdownMenu.Item>
                                </>
                              )}
                            </DropdownMenu.Content>
                          </DropdownMenu.Portal>
                        </DropdownMenu.Root>
                      </div>
                    </div>

                    {/* 3×3 Responsive Service Grid with Motion FLIP layout="position" */}
                    {filteredServices.length > 0 ? (
                      <LayoutGroup id="services-grid">
                        <div className="service-grid">
                          {filteredServices.map((service) => (
                            <ServiceCard
                              key={service.slug}
                              service={service}
                              period={period}
                              barMode={barMode}
                              showMinMax={showMinMax}
                              onSelect={handleSelectService}
                            />
                          ))}
                        </div>
                      </LayoutGroup>
                    ) : (
                      <div className="empty-card">
                        <p className="empty-title">没有匹配的服务</p>
                        <p className="empty-sub">尝试清空搜索关键词或调整分组与状态筛选条件。</p>
                        <button type="button" className="btn btn-secondary" onClick={resetFilters}>
                          重置筛选
                        </button>
                      </div>
                    )}
                  </>
                ) : (
                  <IncidentTimeline
                    incidents={data.incidents}
                    issuesUrl={data.repo.issuesUrl}
                  />
                )}

                <ServiceDetail
                  service={selectedService}
                  source={data.source}
                  repoUrl={data.repo.url}
                  incidents={data.incidents}
                  initialPeriod={period}
                  onClose={handleCloseDetail}
                />
              </>
            ) : null}
          </main>

          {/* Simplified Footer (no duplicate controls) */}
          <footer className="footer">
            <div className="container footer-inner">
              <div className="footer-group">
                <a
                  href={data?.repo.url || "https://github.com/chenran71ran-oss/upptime-status"}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  监测数据仓库
                </a>
                <span className="footer-dot" aria-hidden="true">·</span>
                <a href="/data/status.json" target="_blank" rel="noopener noreferrer">
                  V2 静态快照
                </a>
                {data && (
                  <>
                    <span className="footer-dot" aria-hidden="true">·</span>
                    <span className="metric">
                      快照生成 {formatShortDateTime(freshness.generatedAt)} · 页面获取{" "}
                      {formatShortDateTime(freshness.fetchedAt)}
                    </span>
                  </>
                )}
              </div>
              <div className="footer-group metric">
                <span>每 5 分钟自动轮询</span>
                <span className="footer-dot" aria-hidden="true">·</span>
                <span>{timezone}</span>
              </div>
            </div>
          </footer>
        </div>
      </Tooltip.Provider>
    </MotionConfig>
  );
}
