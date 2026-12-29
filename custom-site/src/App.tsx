import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import * as Tooltip from "@radix-ui/react-tooltip";
import type { BarMode, PeriodKey, StatusServiceV2 } from "@shared/contracts";
import { GROUP_ORDER, PERIOD_CONFIG } from "@shared/services";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Check,
  Moon,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Sun,
  X,
} from "lucide-react";
import { LayoutGroup, MotionConfig } from "motion/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BrandLogo } from "./components/BrandLogo";
import { IncidentTimeline } from "./components/IncidentTimeline";
import { SegmentedControl, type SegmentedOption } from "./components/SegmentedControl";
import { ServiceCard } from "./components/ServiceCard";
import { ServiceDetail } from "./components/ServiceDetail";
import { StatusBanner } from "./components/StatusBanner";
import { useTheme } from "./hooks/useTheme";
import {
  VersionAheadError,
  compareVersion,
  fetchHeartbeatsResult,
  fetchIncidentsResult,
  fetchOverviewResult,
  sameVersion,
  type OverviewResult,
  type Version,
} from "./lib/api";
import { computeFreshness } from "./lib/metrics";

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
  const queryClient = useQueryClient();
  const searchRef = useRef<HTMLInputElement>(null);
  const forceProbeV3Ref = useRef(false);
  const lastOverviewRef = useRef<OverviewResult | undefined>(undefined);
  const highestVersionRef = useRef<Version | null>(null);
  const alignRequestedRef = useRef<string | null>(null);

  const [view, setView] = useState<NavView>("overview");
  const [period, setPeriod] = useState<PeriodKey>("month");
  const [useHeartbeatBars, setUseHeartbeatBars] = useState(false);
  const [showMinMax, setShowMinMax] = useState(false);
  const [group, setGroup] = useState("all");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [sortMode, setSortMode] = useState<SortMode>("default");
  const [query, setQuery] = useState("");
  const [selectedSlug, setSelectedSlug] = useState<string | null>(null);
  const [originOffset, setOriginOffset] = useState<{ x: number; y: number } | null>(null);
  const [routeInitialized, setRouteInitialized] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const statusQuery = useQuery<OverviewResult>({
    queryKey: ["status-overview", period],
    queryFn: ({ signal }) => {
      const forceProbeV3 = forceProbeV3Ref.current;
      forceProbeV3Ref.current = false;
      return fetchOverviewResult(period, signal, { forceProbeV3 });
    },
    staleTime: 60_000,
    gcTime: 180_000,
    refetchInterval: 300_000,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
    retry: 1,
  });

  // Never allow a stale warm range cache entry to downgrade the active overview version
  const incomingOverview = statusQuery.data;
  const incomingIsBehindHighest = Boolean(
    incomingOverview?.version &&
      highestVersionRef.current &&
      compareVersion(incomingOverview.version, highestVersionRef.current) < 0
  );

  if (incomingOverview && !incomingIsBehindHighest) {
    lastOverviewRef.current = incomingOverview;
    if (
      incomingOverview.version &&
      (!highestVersionRef.current ||
        compareVersion(incomingOverview.version, highestVersionRef.current) > 0)
    ) {
      highestVersionRef.current = incomingOverview.version;
    }
  }

  const overviewResult = !incomingIsBehindHighest
    ? incomingOverview ?? lastOverviewRef.current
    : lastOverviewRef.current;
  const data = overviewResult?.data;

  // Bounded coalesced overview alignment: called when a subview observes a newer version C > B,
  // or when switching to a stale warm overview period behind highestVersionRef.
  const requestOverviewAlign = useCallback(
    (targetVersion: Version) => {
      const tag = `${period}:${targetVersion.publishedSlot}:${targetVersion.revision}`;
      if (alignRequestedRef.current === tag) return;
      alignRequestedRef.current = tag;
      void statusQuery.refetch();
    },
    [period, statusQuery]
  );

  // Evict stale inactive overview period caches when version advances; align if active period is behind
  useEffect(() => {
    const activeVer = overviewResult?.version ?? null;
    if (activeVer) {
      alignRequestedRef.current = null;
      queryClient.removeQueries({
        queryKey: ["status-overview"],
        type: "inactive",
        predicate: (q) => {
          const cached = q.state.data as OverviewResult | undefined;
          return Boolean(cached?.version && compareVersion(cached.version, activeVer) < 0);
        },
      });
    }
  }, [overviewResult?.version?.publishedSlot, overviewResult?.version?.revision, queryClient]);

  useEffect(() => {
    if (incomingIsBehindHighest && highestVersionRef.current) {
      requestOverviewAlign(highestVersionRef.current);
    }
  }, [incomingIsBehindHighest, requestOverviewAlign]);

  // Canonical version token drives ALL active subqueries (R6: single version-driven trigger chain!)
  // Heartbeats and incidents intentionally do NOT include `period` in their key.
  const versionToken = useMemo(() => {
    if (!overviewResult) return null;
    if (overviewResult.version) {
      return [
        overviewResult.representation,
        overviewResult.version.publishedSlot,
        overviewResult.version.revision,
      ] as const;
    }
    return [
      overviewResult.representation,
      overviewResult.data.lastCheckAt ?? overviewResult.data.generatedAt,
      overviewResult.data.generatedAt,
    ] as const;
  }, [overviewResult]);

  const activeRepresentation = overviewResult?.representation ?? null;
  const activeVersion = overviewResult?.version ?? null;

  // On-demand recent 36 checks: enabled ONLY when heartbeat bars are active on V3 overview
  const heartbeatsQuery = useQuery({
    queryKey: ["heartbeats", ...(versionToken ?? ["none"])],
    enabled: Boolean(
      useHeartbeatBars &&
        activeRepresentation === "v3" &&
        activeVersion !== null &&
        versionToken
    ),
    queryFn: async ({ signal }) => {
      const expected = activeVersion!;
      const res = await fetchHeartbeatsResult(signal);
      const cmp = compareVersion(res.version, expected);
      if (cmp < 0) {
        throw new Error("检测记录版本落后于当前总览版本");
      }
      if (cmp > 0) {
        requestOverviewAlign(res.version);
        throw new VersionAheadError(res.version);
      }
      return res;
    },
    staleTime: Infinity,
    gcTime: 120_000,
    refetchInterval: false,
    refetchOnWindowFocus: false,
    retry: (failureCount, err) => !(err instanceof VersionAheadError) && failureCount < 1,
  });

  // On-demand full incidents timeline: enabled ONLY when Incidents tab is active on V3 overview
  const incidentsQuery = useQuery({
    queryKey: ["incidents", ...(versionToken ?? ["none"])],
    enabled: Boolean(
      view === "incidents" &&
        activeRepresentation === "v3" &&
        activeVersion !== null &&
        versionToken
    ),
    queryFn: async ({ signal }) => {
      const expected = activeVersion!;
      const res = await fetchIncidentsResult(signal);
      const cmp = compareVersion(res.version, expected);
      if (cmp < 0) {
        throw new Error("事件记录版本落后于当前总览版本");
      }
      if (cmp > 0) {
        requestOverviewAlign(res.version);
        throw new VersionAheadError(res.version);
      }
      return res;
    },
    staleTime: Infinity,
    gcTime: 120_000,
    refetchInterval: false,
    refetchOnWindowFocus: false,
    retry: (failureCount, err) => !(err instanceof VersionAheadError) && failureCount < 1,
  });

  // Lightweight reactive staleness clock: exact expiry timeout + visible-only 60s tick
  useEffect(() => {
    const syncNow = () => setNowMs(Date.now());
    syncNow();

    let expiryTimer: ReturnType<typeof setTimeout> | null = null;
    if (data?.lastCheckAt) {
      const lastCheckMs = Date.parse(data.lastCheckAt);
      if (Number.isFinite(lastCheckMs)) {
        const thresholdMs =
          data.source === "cloudflare-worker"
            ? Math.max(12 * 60_000, Math.ceil(data.intervalSeconds * 2.4) * 1000)
            : 30 * 3600_000;
        const remaining = lastCheckMs + thresholdMs + 250 - Date.now();
        if (remaining > 0 && remaining <= 24 * 3600_000) {
          expiryTimer = setTimeout(syncNow, remaining);
        }
      }
    }

    let intervalId: ReturnType<typeof setInterval> | null = null;
    const startTick = () => {
      if (intervalId === null) {
        intervalId = setInterval(syncNow, 60_000);
      }
    };
    const stopTick = () => {
      if (intervalId !== null) {
        clearInterval(intervalId);
        intervalId = null;
      }
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        syncNow();
        startTick();
      } else {
        stopTick();
      }
    };

    if (typeof document === "undefined" || document.visibilityState === "visible") {
      startTick();
    }
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      if (expiryTimer !== null) clearTimeout(expiryTimer);
      stopTick();
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [data?.lastCheckAt, data?.source, data?.intervalSeconds]);

  const freshness = useMemo(
    () => computeFreshness(data, statusQuery.dataUpdatedAt, statusQuery.isError, nowMs),
    [data, statusQuery.dataUpdatedAt, statusQuery.isError, nowMs]
  );

  // Handle deep-link routes: /history/:slug, /services/:slug, /incident/:number
  useEffect(() => {
    if (!data || routeInitialized) return;
    const pathname = window.location.pathname || "/";
    const svcMatch = pathname.match(/^\/(?:history|services)\/([a-zA-Z0-9_-]+)/);
    if (svcMatch && data.services.some((s) => s.slug === svcMatch[1])) {
      setSelectedSlug(svcMatch[1]);
      setOriginOffset(null);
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
        setOriginOffset(null);
      } else {
        setSelectedSlug(null);
        if (pathname.startsWith("/incident")) {
          setView("incidents");
        } else {
          setView("overview");
        }
      }
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  const handleSelectService = useCallback((slug: string, originRect?: DOMRect) => {
    if (originRect && typeof window !== "undefined") {
      setOriginOffset({
        x: originRect.left + originRect.width / 2 - window.innerWidth / 2,
        y: originRect.top + originRect.height / 2 - window.innerHeight / 2,
      });
    } else {
      setOriginOffset(null);
    }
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
      if (
        window.location.pathname.startsWith("/history/") ||
        window.location.pathname.startsWith("/services/")
      ) {
        window.history.pushState({}, "", "/");
      }
    } catch {
      // ignore
    }
  }, []);

  // R6: Manual refresh ONLY refreshes overview; if version changes, versionToken drives 1 single
  // subquery fetch automatically. Same-version valid subviews are reused; only errored subviews retry once.
  const handleManualRefresh = useCallback(() => {
    forceProbeV3Ref.current = true;
    alignRequestedRef.current = null;
    const prevVer = activeVersion;
    void statusQuery.refetch().then((res) => {
      const nextVer = res.data?.version ?? null;
      const versionChanged =
        prevVer !== null && nextVer !== null
          ? !sameVersion(prevVer, nextVer)
          : prevVer !== nextVer;
      if (versionChanged) return;
      if (useHeartbeatBars && heartbeatsQuery.isError) {
        void heartbeatsQuery.refetch();
      }
      if (view === "incidents" && incidentsQuery.isError) {
        void incidentsQuery.refetch();
      }
      if (selectedSlug) {
        void queryClient.refetchQueries({
          queryKey: ["service-detail"],
          type: "active",
          predicate: (q) => q.state.status === "error",
        });
      }
    });
  }, [
    activeVersion,
    statusQuery,
    useHeartbeatBars,
    heartbeatsQuery,
    view,
    incidentsQuery,
    selectedSlug,
    queryClient,
  ]);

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

  // R8 strict same-version merge gate for heartbeats (ZERO mixed-version frames!)
  const matchedHeartbeats =
    activeRepresentation === "v3" &&
    heartbeatsQuery.data &&
    sameVersion(heartbeatsQuery.data.version, activeVersion)
      ? heartbeatsQuery.data.data
      : null;

  const effectiveServices = useMemo<StatusServiceV2[]>(() => {
    if (!data) return [];
    if (!useHeartbeatBars || !matchedHeartbeats) return data.services;
    return data.services.map((s) => {
      const hb = matchedHeartbeats[s.slug];
      return hb ? { ...s, heartbeats: hb } : s;
    });
  }, [data, useHeartbeatBars, matchedHeartbeats]);

  // R8 strict same-version merge gate for incidents (never blanks active open incidents!)
  const effectiveIncidents = useMemo(() => {
    if (
      activeRepresentation === "v3" &&
      incidentsQuery.data &&
      sameVersion(incidentsQuery.data.version, activeVersion)
    ) {
      return incidentsQuery.data.data;
    }
    return data?.incidents || [];
  }, [activeRepresentation, incidentsQuery.data, activeVersion, data]);

  const openIncidentCount = useMemo(
    () => (data?.incidents || []).filter((i) => i.state === "open").length,
    [data]
  );

  const groupOptions = useMemo<SegmentedOption<string>[]>(() => {
    const services = effectiveServices;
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
  }, [effectiveServices]);

  const filteredServices = useMemo<StatusServiceV2[]>(() => {
    if (!effectiveServices.length) return [];
    const q = query.trim().toLowerCase();
    let list = [...effectiveServices];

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
  }, [effectiveServices, group, statusFilter, query, sortMode, period]);

  const selectedService = useMemo(
    () => (selectedSlug ? effectiveServices.find((s) => s.slug === selectedSlug) || null : null),
    [effectiveServices, selectedSlug]
  );

  const barMode: BarMode = useHeartbeatBars ? "heartbeat" : period;
  const highFreq = (data?.intervalSeconds ?? 86400) <= 1800;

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
                  <BrandLogo size={34} />
                </span>
                <span className="brand-title">{data?.site.name || "Cloudflare Status"}</span>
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
                  label="刷新状态"
                  spinning={statusQuery.isFetching}
                  onClick={handleManualRefresh}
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
              </div>
            </div>
          </header>

          <main className="container main-content">
            {statusQuery.isPending && !data ? (
              <div className="empty-card">
                <p className="empty-title">正在读取服务状态…</p>
              </div>
            ) : statusQuery.isError && !data ? (
              <div className="empty-card">
                <p className="empty-title">暂时无法获取服务状态</p>
                <p className="empty-sub">请稍后重试刷新页面。</p>
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={handleManualRefresh}
                >
                  重新加载
                </button>
              </div>
            ) : data && overviewResult ? (
              <>
                {view === "overview" ? (
                  <>
                    <StatusBanner
                      data={data}
                      freshness={freshness}
                      period={period}
                      nowMs={nowMs}
                      onJumpIncidents={() => setView("incidents")}
                    >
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
                    </StatusBanner>

                    {/* Clean Toolbar */}
                    <div className="toolbar">
                      <div className="search-wrap">
                        <Search size={15} strokeWidth={2} className="search-icon" />
                        <input
                          ref={searchRef}
                          type="search"
                          className="search-input"
                          placeholder="搜索服务或分组"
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
                                <span>{highFreq ? "最近 36 次检测" : "最近检测记录"}</span>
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
                                  ["issue", "仅看异常 / 较慢"],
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
                              intervalSeconds={data.intervalSeconds}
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
                  <IncidentTimeline incidents={effectiveIncidents} />
                )}

                <ServiceDetail
                  service={selectedService}
                  representation={overviewResult.representation}
                  overviewVersion={overviewResult.version}
                  versionToken={versionToken}
                  intervalSeconds={data.intervalSeconds}
                  incidents={effectiveIncidents}
                  initialPeriod={period}
                  nowMs={nowMs}
                  originOffset={originOffset}
                  onAheadVersion={requestOverviewAlign}
                  onClose={handleCloseDetail}
                />
              </>
            ) : null}
          </main>
        </div>
      </Tooltip.Provider>
    </MotionConfig>
  );
}
