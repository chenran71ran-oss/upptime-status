(function () {
  "use strict";

  const PERIOD_LABELS = {
    day: "24 小时",
    week: "7 天",
    month: "30 天",
    year: "1 年",
    all: "全部",
  };

  const ICONS = {
    "home-lab":
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/></svg>',
    paperless:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z"/><polyline points="14 2 14 8 20 8"/><line x1="8" y1="13" x2="16" y2="13"/><line x1="8" y1="17" x2="13" y2="17"/></svg>',
    "ai-leader":
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1 0-5H20"/><path d="M8 7h6"/><path d="M8 11h8"/></svg>',
    "cloud-mail":
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="4" width="20" height="16" rx="2"/><path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7"/></svg>',
    emby:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="18" rx="2.5"/><polygon points="10 8.5 16 12 10 15.5 10 8.5"/></svg>',
    "github-radar":
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 12 17.5 6.5"/><circle cx="12" cy="12" r="4"/><circle cx="12" cy="12" r="1" fill="currentColor"/></svg>',
    "it-tools":
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76Z"/></svg>',
    "omni-tools":
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/></svg>',
    "json-crack":
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3H7a2 2 0 0 0-2 2v5a2 2 0 0 1-2 2 2 2 0 0 1 2 2v5c0 1.1.9 2 2 2h1"/><path d="M16 21h1a2 2 0 0 0 2-2v-5c0-1.1.9-2 2-2a2 2 0 0 1-2-2V5a2 2 0 0 0-2-2h-1"/></svg>',
    default:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M3.6 9h16.8M3.6 15h16.8"/><path d="M12 3a13.5 13.5 0 0 0 0 18 13.5 13.5 0 0 0 0-18Z"/></svg>',
  };

  const state = {
    data: null,
    view: "overview",
    period: "week",
    showMinMax: false,
    group: "all",
    statusFilter: "all",
    sort: "default",
    query: "",
    refreshTimerId: null,
    activeModalSlug: null,
  };

  const el = {
    siteTitle: document.getElementById("siteTitle"),
    siteDomain: document.getElementById("siteDomain"),
    introTitle: document.getElementById("introTitle"),
    introMessage: document.getElementById("introMessage"),
    repoLink: document.getElementById("repoLink"),
    footerRepoLink: document.getElementById("footerRepoLink"),
    issuesExternalLink: document.getElementById("issuesExternalLink"),
    liveSyncStatus: document.getElementById("liveSyncStatus"),
    timezoneBadge: document.getElementById("timezoneBadge"),

    tabOverview: document.getElementById("tabOverview"),
    tabIncidents: document.getElementById("tabIncidents"),
    incidentBadge: document.getElementById("incidentBadge"),
    viewOverview: document.getElementById("viewOverview"),
    viewIncidents: document.getElementById("viewIncidents"),

    periodSegmented: document.getElementById("periodSegmented"),
    btnMinMax: document.getElementById("btnMinMax"),
    btnRefreshTop: document.getElementById("btnRefreshTop"),
    btnThemeTop: document.getElementById("btnThemeTop"),
    btnThemeDock: document.getElementById("btnThemeDock"),
    refreshInterval: document.getElementById("refreshInterval"),

    statusBanner: document.getElementById("statusBanner"),
    bannerHeadline: document.getElementById("bannerHeadline"),
    bannerCount: document.getElementById("bannerCount"),
    bannerUptime: document.getElementById("bannerUptime"),
    bannerLatency: document.getElementById("bannerLatency"),
    bannerUpdated: document.getElementById("bannerUpdated"),
    activeIncidentBar: document.getElementById("activeIncidentBar"),

    searchInput: document.getElementById("searchInput"),
    searchKbd: document.getElementById("searchKbd"),
    groupPills: document.getElementById("groupPills"),
    statusFilter: document.getElementById("statusFilter"),
    sortSelect: document.getElementById("sortSelect"),
    cardsGrid: document.getElementById("cardsGrid"),
    filterEmptyState: document.getElementById("filterEmptyState"),
    btnResetFilters: document.getElementById("btnResetFilters"),

    incidentsList: document.getElementById("incidentsList"),
    barTooltip: document.getElementById("barTooltip"),

    serviceModal: document.getElementById("serviceModal"),
    modalPanel: document.getElementById("modalPanel"),
    btnCloseModal: document.getElementById("btnCloseModal"),
    modalIcon: document.getElementById("modalIcon"),
    modalServiceName: document.getElementById("modalServiceName"),
    modalStatusPill: document.getElementById("modalStatusPill"),
    modalSubtitle: document.getElementById("modalSubtitle"),
    modalStatsGrid: document.getElementById("modalStatsGrid"),
    modalChartMeta: document.getElementById("modalChartMeta"),
    modalChart: document.getElementById("modalChart"),
    modalChecksMeta: document.getElementById("modalChecksMeta"),
    modalChecksBody: document.getElementById("modalChecksBody"),
    modalEndpoint: document.getElementById("modalEndpoint"),
    modalHistoryLink: document.getElementById("modalHistoryLink"),
    modalVisitLink: document.getElementById("modalVisitLink"),
  };

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function parsePct(val) {
    const num = parseFloat(String(val || "0").replace("%", ""));
    return Number.isFinite(num) ? num : 0;
  }

  function statusLabel(status) {
    if (status === "down") return "异常";
    if (status === "degraded") return "降级";
    if (status === "nodata") return "未监控";
    return "正常";
  }

  function statusClass(status) {
    if (status === "down") return "is-down";
    if (status === "degraded") return "is-degraded";
    return "is-up";
  }

  function formatDateTime(iso) {
    if (!iso) return "—";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleString("zh-CN", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
  }

  function formatFullDateTime(iso) {
    if (!iso) return "—";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleString("zh-CN", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
  }

  function formatDurationMinutes(startIso, endIso) {
    if (!startIso) return "—";
    const start = new Date(startIso).getTime();
    const end = endIso ? new Date(endIso).getTime() : Date.now();
    const mins = Math.max(1, Math.round((end - start) / 60000));
    if (mins < 60) return `${mins} 分钟`;
    const hours = Math.floor(mins / 60);
    const rem = mins % 60;
    return rem ? `${hours} 小时 ${rem} 分钟` : `${hours} 小时`;
  }

  function getServiceIconHtml(service) {
    if (service?.iconUrl) {
      const fitCls = service.iconFit === "cover" ? "is-cover" : "is-contain";
      return `<img class="service-icon-img ${fitCls}" src="${escapeHtml(service.iconUrl)}" alt="" loading="lazy" decoding="async" />`;
    }
    return ICONS[service?.slug] || ICONS.default;
  }

  function getServiceIconBoxClass(service) {
    if (!service?.iconUrl) return "";
    return service.iconFit === "cover" ? "has-img is-fullbleed" : "has-img";
  }

  function toggleTheme() {
    const current = document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light";
    const next = current === "dark" ? "light" : "dark";
    document.documentElement.setAttribute("data-theme", next);
    try {
      localStorage.setItem("status-theme", next);
    } catch {}
    if (state.activeModalSlug) {
      renderModalChart(findService(state.activeModalSlug));
    }
  }

  function findService(slug) {
    return state.data?.services?.find((s) => s.slug === slug) || null;
  }

  function setView(view) {
    state.view = view === "incidents" ? "incidents" : "overview";
    const isOverview = state.view === "overview";
    el.viewOverview.hidden = !isOverview;
    el.viewIncidents.hidden = isOverview;
    el.tabOverview.classList.toggle("is-active", isOverview);
    el.tabOverview.setAttribute("aria-selected", String(isOverview));
    el.tabIncidents.classList.toggle("is-active", !isOverview);
    el.tabIncidents.setAttribute("aria-selected", String(!isOverview));
  }

  function renderHeaderAndMeta() {
    const { site, repo } = state.data;
    if (site?.name) el.siteTitle.textContent = site.name;
    if (site?.cname) el.siteDomain.textContent = site.cname;
    if (site?.introTitle) el.introTitle.textContent = site.introTitle;
    if (site?.introMessage) el.introMessage.textContent = site.introMessage;
    if (repo?.url) {
      el.repoLink.href = repo.url;
      el.footerRepoLink.href = repo.url;
    }
    if (repo?.issuesUrl) {
      el.issuesExternalLink.href = repo.issuesUrl;
    }
    try {
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (tz) el.timezoneBadge.textContent = tz;
    } catch {}
  }

  function renderBanner() {
    const services = state.data.services || [];
    const total = services.length;
    const upCount = services.filter((s) => s.status === "up").length;
    const downCount = services.filter((s) => s.status === "down").length;
    const degradedCount = services.filter((s) => s.status === "degraded").length;

    el.statusBanner.classList.remove("is-operational", "is-degraded", "is-down");
    if (downCount > 0) {
      el.statusBanner.classList.add("is-down");
      el.bannerHeadline.textContent = `${downCount} 项服务出现中断`;
    } else if (degradedCount > 0) {
      el.statusBanner.classList.add("is-degraded");
      el.bannerHeadline.textContent = `${degradedCount} 项服务性能下降`;
    } else {
      el.statusBanner.classList.add("is-operational");
      el.bannerHeadline.textContent = "所有服务运行正常";
    }

    el.bannerCount.textContent = `${upCount} / ${total} 正常`;

    const avgUptime =
      total > 0
        ? (
            services.reduce((acc, s) => acc + parsePct(s.uptime[state.period]), 0) / total
          ).toFixed(2)
        : "100.00";
    const latencies = services
      .map((s) => Number(s.time[state.period]))
      .filter((v) => Number.isFinite(v) && v > 0);
    const avgLatency = latencies.length
      ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length)
      : 0;

    el.bannerUptime.textContent = `${PERIOD_LABELS[state.period]}可用率 ${avgUptime}%`;
    el.bannerLatency.textContent = `平均延迟 ${avgLatency} ms`;
    el.bannerUpdated.textContent = `最近检测 ${formatDateTime(state.data.lastCheckAt)}`;

    // Open incidents badge & banner
    const openIncidents = (state.data.incidents || []).filter((i) => i.state === "open");
    if (openIncidents.length > 0) {
      el.incidentBadge.hidden = false;
      el.incidentBadge.textContent = String(openIncidents.length);
      el.activeIncidentBar.hidden = false;
      const latest = openIncidents[0];
      el.activeIncidentBar.innerHTML = `
        <div>
          <strong>当前进行中的事件（${openIncidents.length}）</strong>：
          <span>#${latest.number} ${escapeHtml(latest.title)}</span>
        </div>
        <button type="button" class="btn-secondary" id="btnJumpIncidents">查看事件详情 →</button>
      `;
      const jumpBtn = document.getElementById("btnJumpIncidents");
      if (jumpBtn) jumpBtn.addEventListener("click", () => setView("incidents"));
    } else {
      el.incidentBadge.hidden = true;
      el.activeIncidentBar.hidden = true;
    }
  }

  function renderGroupPills() {
    const services = state.data.services || [];
    const counts = new Map();
    const labels = new Map();
    for (const s of services) {
      counts.set(s.groupId, (counts.get(s.groupId) || 0) + 1);
      labels.set(s.groupId, s.groupLabel);
    }

    const groups = [{ id: "all", label: "全部", count: services.length }];
    for (const [id, count] of counts.entries()) {
      groups.push({ id, label: labels.get(id), count });
    }

    el.groupPills.innerHTML = groups
      .map(
        (g) => `
        <button type="button" class="group-pill ${state.group === g.id ? "is-active" : ""}" data-group="${escapeHtml(g.id)}">
          <span>${escapeHtml(g.label)}</span>
          <span class="pill-num">${g.count}</span>
        </button>
      `
      )
      .join("");
  }

  function getFilteredServices() {
    const q = state.query.trim().toLowerCase();
    let list = [...(state.data.services || [])];

    if (state.group !== "all") {
      list = list.filter((s) => s.groupId === state.group);
    }
    if (state.statusFilter === "up") {
      list = list.filter((s) => s.status === "up");
    } else if (state.statusFilter === "issue") {
      list = list.filter((s) => s.status !== "up");
    }
    if (q) {
      list = list.filter((s) =>
        `${s.name} ${s.hostname} ${s.groupLabel} ${s.description} ${s.slug}`
          .toLowerCase()
          .includes(q)
      );
    }

    if (state.sort === "latency-asc") {
      list.sort((a, b) => (a.time[state.period] || 0) - (b.time[state.period] || 0));
    } else if (state.sort === "latency-desc") {
      list.sort((a, b) => (b.time[state.period] || 0) - (a.time[state.period] || 0));
    } else if (state.sort === "uptime-asc") {
      list.sort((a, b) => parsePct(a.uptime[state.period]) - parsePct(b.uptime[state.period]));
    } else if (state.sort === "name") {
      list.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
    }

    return list;
  }

  function renderCards() {
    const list = getFilteredServices();
    el.filterEmptyState.hidden = list.length > 0;
    if (!list.length) {
      el.cardsGrid.innerHTML = "";
      return;
    }

    el.cardsGrid.innerHTML = list
      .map((s) => {
        const uptimeVal = s.uptime[state.period] || s.uptime.all;
        const avgMs = Number(s.time[state.period] ?? s.time.all ?? 0);
        const latencyText = state.showMinMax
          ? `${s.time.min}–${s.time.max} ms`
          : `~${avgMs} ms`;
        const speedClass = avgMs > 0 && avgMs <= 200 ? "is-fast" : avgMs >= 600 ? "is-slow" : "";
        const codeChip = s.lastCode ? `<span class="mono-chip">HTTP ${s.lastCode}</span>` : "";

        const barsHtml = (s.days || [])
          .map((d, idx) => {
            const cls =
              d.status === "down"
                ? "is-down"
                : d.status === "degraded"
                ? "is-degraded"
                : d.status === "nodata"
                ? "is-nodata"
                : "";
            return `<span class="bar-cell ${cls}" data-slug="${escapeHtml(s.slug)}" data-day-idx="${idx}" aria-label="${escapeHtml(d.date)} ${statusLabel(d.status)}"></span>`;
          })
          .join("");

        const firstDay = s.days?.length ? s.days[0].date.slice(5) : "30 天前";
        const startHint = s.startTime ? `始于 ${s.startTime.slice(5, 10)}` : "";
        const monitoredDays = (s.days || []).filter((d) => d.status !== "nodata").length;

        return `
          <article class="service-card ${statusClass(s.status)}" tabindex="0" role="button" data-slug="${escapeHtml(s.slug)}" aria-label="查看 ${escapeHtml(s.name)} 详情">
            <div class="card-head">
              <div class="card-title-wrap">
                <span class="service-icon ${getServiceIconBoxClass(s)}" aria-hidden="true">${getServiceIconHtml(s)}</span>
                <div class="card-names">
                  <div class="card-name-row">
                    <h2 class="card-name">${escapeHtml(s.name)}</h2>
                    <a
                      class="card-ext-link"
                      href="${escapeHtml(s.visitUrl)}"
                      target="_blank"
                      rel="noopener noreferrer"
                      title="打开 ${escapeHtml(s.hostname)}"
                      aria-label="打开 ${escapeHtml(s.name)}"
                      data-stop-card="1"
                    >
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>
                    </a>
                  </div>
                  <div class="card-meta">
                    <span>${escapeHtml(s.groupLabel)}</span>
                    <span> · </span>
                    <span class="meta-host">${escapeHtml(s.hostname)}</span>
                  </div>
                </div>
              </div>
              <span class="status-pill ${statusClass(s.status)}">${statusLabel(s.status)}</span>
            </div>

            <div class="card-metrics">
              <div class="uptime-readout">
                <span class="uptime-value">${escapeHtml(uptimeVal)}</span>
                <span class="uptime-label">${PERIOD_LABELS[state.period]}可用率</span>
              </div>
              <div class="latency-badges">
                ${codeChip}
                <span class="mono-chip ${speedClass}">${escapeHtml(latencyText)}</span>
              </div>
            </div>

            <div class="bars-track" role="img" aria-label="${escapeHtml(s.name)} 近 30 天运行状态">
              ${barsHtml}
            </div>

            <div class="card-foot mono">
              <span>${monitoredDays < 30 && startHint ? escapeHtml(startHint) : escapeHtml(firstDay)}</span>
              <span class="card-foot-hint">点击查看详情 →</span>
              <span>今天</span>
            </div>
          </article>
        `;
      })
      .join("");
  }

  function renderIncidents() {
    const list = state.data.incidents || [];
    if (!list.length) {
      el.incidentsList.innerHTML = `
        <div class="empty-state">
          <div class="empty-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
              <polyline points="20 6 9 17 4 12"></polyline>
            </svg>
          </div>
          <p class="empty-title">近期无故障或维护记录</p>
          <p class="empty-sub">全部监测服务运行稳定，如出现服务异常将自动在此同步故障单与恢复时长。</p>
          <a class="btn-secondary" href="${escapeHtml(state.data.repo.issuesUrl)}" target="_blank" rel="noopener noreferrer">
            前往 GitHub Issues 订阅通知 ↗
          </a>
        </div>
      `;
      return;
    }

    el.incidentsList.innerHTML = list
      .map((item) => {
        const isOpen = item.state === "open";
        const pillCls = isOpen ? "is-down" : "is-up";
        const pillText = isOpen ? "处理中" : "已恢复";
        const duration = formatDurationMinutes(item.createdAt, item.closedAt);
        return `
          <article class="incident-card">
            <div class="incident-card-head">
              <h3 class="incident-title">#${item.number} ${escapeHtml(item.title)}</h3>
              <span class="status-pill ${pillCls}">${pillText}</span>
            </div>
            <div class="incident-meta">
              开始：${escapeHtml(formatFullDateTime(item.createdAt))}
              ${item.closedAt ? ` · 结束：${escapeHtml(formatFullDateTime(item.closedAt))}` : ""}
              · 持续 ${escapeHtml(duration)} · ${item.comments} 条更新
            </div>
            ${item.bodyPreview ? `<p class="incident-body">${escapeHtml(item.bodyPreview)}</p>` : ""}
            <a class="btn-secondary" href="${escapeHtml(item.htmlUrl)}" target="_blank" rel="noopener noreferrer">
              在 GitHub 查看完整记录 ↗
            </a>
          </article>
        `;
      })
      .join("");
  }

  function showTooltip(barEl, clientX, clientY) {
    const slug = barEl.getAttribute("data-slug");
    const idx = Number(barEl.getAttribute("data-day-idx"));
    const service = findService(slug);
    const day = service?.days?.[idx];
    if (!day) return;

    const statusCls =
      day.status === "down"
        ? "tt-status-down"
        : day.status === "degraded"
        ? "tt-status-degraded"
        : day.status === "nodata"
        ? "tt-status-nodata"
        : "tt-status-up";

    let detailLine = "尚未启用监控";
    if (day.status !== "nodata") {
      const parts = [`可用率 ${day.uptimePct.toFixed(2)}%`];
      if (day.avgResponseTime !== null) parts.push(`${day.avgResponseTime} ms`);
      if (day.lastCode !== null) parts.push(`HTTP ${day.lastCode}`);
      if (day.downMinutes > 0) parts.push(`中断 ${day.downMinutes}m`);
      detailLine = parts.join(" · ");
    }

    el.barTooltip.innerHTML = `
      <div class="tt-head">
        <span class="mono">${escapeHtml(day.date)}</span>
        <span class="${statusCls}">${statusLabel(day.status)}</span>
      </div>
      <div class="tt-meta">${escapeHtml(detailLine)}</div>
    `;
    el.barTooltip.hidden = false;

    const rect = barEl.getBoundingClientRect();
    const ttRect = el.barTooltip.getBoundingClientRect();
    let left = rect.left + rect.width / 2 - ttRect.width / 2;
    let top = rect.top - ttRect.height - 10;
    if (left < 10) left = 10;
    if (left + ttRect.width > window.innerWidth - 10) {
      left = window.innerWidth - ttRect.width - 10;
    }
    if (top < 10) top = rect.bottom + 10;
    el.barTooltip.style.left = `${Math.round(left)}px`;
    el.barTooltip.style.top = `${Math.round(top)}px`;
  }

  function hideTooltip() {
    el.barTooltip.hidden = true;
  }

  function renderModalChart(service) {
    if (!service) return;
    const points = [...(service.checks || [])]
      .filter((c) => typeof c.responseTime === "number" && c.responseTime >= 0)
      .reverse();

    if (points.length === 0) {
      el.modalChartMeta.textContent = "暂无足够采样点";
      el.modalChart.innerHTML = '<div style="padding:36px 0;text-align:center;color:var(--text-muted);font-size:13px;">暂无响应耗时采样数据</div>';
      return;
    }

    const rts = points.map((p) => p.responseTime);
    const maxVal = Math.max(...rts, 100);
    const minVal = Math.min(...rts);
    const avgVal = Math.round(rts.reduce((a, b) => a + b, 0) / rts.length);
    const yMax = Math.ceil((maxVal * 1.18) / 50) * 50;

    el.modalChartMeta.textContent = `最小 ${minVal}ms · 平均 ${avgVal}ms · P75 ${service.time.p75}ms · 最大 ${maxVal}ms`;

    const W = 680;
    const H = 175;
    const padL = 44;
    const padR = 14;
    const padT = 14;
    const padB = 26;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    const coords = points.map((p, i) => {
      const x = points.length === 1 ? padL + plotW / 2 : padL + (i / (points.length - 1)) * plotW;
      const y = padT + plotH - (p.responseTime / yMax) * plotH;
      return { x, y, p };
    });

    const linePath = coords
      .map((c, idx) => `${idx === 0 ? "M" : "L"}${c.x.toFixed(1)},${c.y.toFixed(1)}`)
      .join(" ");
    const areaPath = `${linePath} L${coords[coords.length - 1].x.toFixed(1)},${(padT + plotH).toFixed(1)} L${coords[0].x.toFixed(1)},${(padT + plotH).toFixed(1)} Z`;

    const gridSteps = [0, 0.25, 0.5, 0.75, 1];
    const gridHtml = gridSteps
      .map((ratio) => {
        const y = padT + plotH - ratio * plotH;
        const val = Math.round(yMax * ratio);
        return `
          <line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="var(--border)" stroke-dasharray="3 3" stroke-width="1"/>
          <text x="${padL - 8}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" fill="var(--text-muted)" font-size="10.5" font-family="var(--font-mono)">${val}</text>
        `;
      })
      .join("");

    const labelStep = Math.max(1, Math.ceil(points.length / 6));
    const minTailGap = Math.max(2, Math.ceil(labelStep * 0.65));
    const xLabels = coords
      .filter(
        (_, idx) =>
          idx === 0 ||
          idx === coords.length - 1 ||
          (idx % labelStep === 0 && coords.length - 1 - idx >= minTailGap)
      )
      .map(
        (c) => `
        <text x="${c.x.toFixed(1)}" y="${H - 6}" text-anchor="middle" fill="var(--text-muted)" font-size="10.5" font-family="var(--font-mono)">${escapeHtml(c.p.date.slice(5))}</text>
      `
      )
      .join("");

    const dots = coords
      .map(
        (c) => `
        <circle cx="${c.x.toFixed(1)}" cy="${c.y.toFixed(1)}" r="3.4" fill="var(--surface)" stroke="var(--green)" stroke-width="2">
          <title>${escapeHtml(formatFullDateTime(c.p.timestamp))} · ${c.p.responseTime} ms (HTTP ${c.p.code ?? "-"})</title>
        </circle>
      `
      )
      .join("");

    el.modalChart.innerHTML = `
      <svg class="chart-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="${escapeHtml(service.name)} 响应耗时折线图">
        <defs>
          <linearGradient id="rtGrad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="var(--green-bar)" stop-opacity="0.24"/>
            <stop offset="100%" stop-color="var(--green-bar)" stop-opacity="0.01"/>
          </linearGradient>
        </defs>
        ${gridHtml}
        <path d="${areaPath}" fill="url(#rtGrad)"/>
        <path d="${linePath}" fill="none" stroke="var(--green)" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>
        ${dots}
        ${xLabels}
      </svg>
    `;
  }

  function openServiceModal(slug) {
    const s = findService(slug);
    if (!s) return;
    state.activeModalSlug = slug;

    el.modalIcon.className = `service-icon modal-icon ${getServiceIconBoxClass(s)}`;
    el.modalIcon.innerHTML = getServiceIconHtml(s);
    el.modalServiceName.textContent = s.name;
    el.modalStatusPill.className = `status-pill ${statusClass(s.status)}`;
    el.modalStatusPill.textContent = statusLabel(s.status);
    el.modalSubtitle.textContent = `${s.groupLabel} · ${s.description}`;

    const periods = ["day", "week", "month", "year", "all"];
    el.modalStatsGrid.innerHTML = periods
      .map(
        (p) => `
        <div class="stat-tile">
          <div class="stat-tile-label">${PERIOD_LABELS[p]}</div>
          <div class="stat-tile-uptime">${escapeHtml(s.uptime[p])}</div>
          <div class="stat-tile-rt">均 ${s.time[p]} ms</div>
        </div>
      `
      )
      .join("");

    renderModalChart(s);

    const recentChecks = (s.checks || []).slice(0, 15);
    el.modalChecksMeta.textContent = `最近 ${recentChecks.length} 次记录`;
    if (recentChecks.length === 0) {
      el.modalChecksBody.innerHTML = `<tr><td colspan="5" style="text-align:center;color:var(--text-muted);">暂无历史检测记录</td></tr>`;
    } else {
      el.modalChecksBody.innerHTML = recentChecks
        .map(
          (c) => `
          <tr>
            <td class="mono">${escapeHtml(formatFullDateTime(c.timestamp))}</td>
            <td><span class="status-pill ${statusClass(c.status)}">${statusLabel(c.status)}</span></td>
            <td class="mono">${c.code !== null ? `HTTP ${c.code}` : "—"}</td>
            <td class="mono">${c.responseTime !== null ? `${c.responseTime} ms` : "—"}</td>
            <td class="mono"><a href="${escapeHtml(state.data.repo.url)}/commit/${escapeHtml(c.hash)}" target="_blank" rel="noopener noreferrer">${escapeHtml(c.hash)}</a></td>
          </tr>
        `
        )
        .join("");
    }

    el.modalEndpoint.textContent = `监测目标：${s.monitorUrl}`;
    el.modalHistoryLink.href = `${state.data.repo.url}/commits/master/history/${encodeURIComponent(s.slug)}.yml`;
    el.modalVisitLink.href = s.visitUrl;

    el.serviceModal.hidden = false;
    document.body.style.overflow = "hidden";
    el.modalPanel.focus({ preventScroll: true });
  }

  function closeServiceModal() {
    state.activeModalSlug = null;
    el.serviceModal.hidden = true;
    document.body.style.overflow = "";
  }

  function renderAll() {
    if (!state.data) return;
    renderHeaderAndMeta();
    renderBanner();
    renderGroupPills();
    renderCards();
    renderIncidents();
    if (state.activeModalSlug) {
      openServiceModal(state.activeModalSlug);
    }
  }

  async function refreshLiveFromGitHub(isManual = false) {
    if (!state.data?.repo) return;
    if (isManual) el.btnRefreshTop.classList.add("is-spinning");
    try {
      const bust = `?_=${Date.now()}`;
      const [summaryRes, issuesRes] = await Promise.allSettled([
        fetch(`${state.data.repo.rawSummaryUrl}${bust}`, { cache: "no-store" }),
        fetch(state.data.repo.apiIssuesUrl, {
          headers: { Accept: "application/vnd.github+json" },
          cache: "no-store",
        }),
      ]);

      let updatedAny = false;
      if (summaryRes.status === "fulfilled" && summaryRes.value.ok) {
        const liveSummary = await summaryRes.value.json();
        if (Array.isArray(liveSummary)) {
          const liveBySlug = new Map(liveSummary.map((item) => [item.slug, item]));
          for (const svc of state.data.services) {
            const live = liveBySlug.get(svc.slug);
            if (!live) continue;
            svc.status = live.status || svc.status;
            svc.uptime = {
              day: live.uptimeDay || live.uptime || svc.uptime.day,
              week: live.uptimeWeek || live.uptime || svc.uptime.week,
              month: live.uptimeMonth || live.uptime || svc.uptime.month,
              year: live.uptimeYear || live.uptime || svc.uptime.year,
              all: live.uptime || svc.uptime.all,
            };
            svc.time = {
              ...svc.time,
              day: Number(live.timeDay ?? live.time ?? svc.time.day),
              week: Number(live.timeWeek ?? live.time ?? svc.time.week),
              month: Number(live.timeMonth ?? live.time ?? svc.time.month),
              year: Number(live.timeYear ?? live.time ?? svc.time.year),
              all: Number(live.time ?? svc.time.all),
            };
            svc.dailyMinutesDown = live.dailyMinutesDown || svc.dailyMinutesDown;
          }
          updatedAny = true;
        }
      }

      if (issuesRes.status === "fulfilled" && issuesRes.value.ok) {
        const rawIssues = await issuesRes.value.json();
        if (Array.isArray(rawIssues)) {
          state.data.incidents = rawIssues
            .filter((item) => !item.pull_request)
            .map((item) => ({
              number: item.number,
              title: item.title,
              state: item.state,
              createdAt: item.created_at,
              updatedAt: item.updated_at,
              closedAt: item.closed_at,
              comments: item.comments || 0,
              htmlUrl: item.html_url,
              labels: (item.labels || [])
                .map((l) => (typeof l === "string" ? l : l.name))
                .filter(Boolean),
              bodyPreview: (item.body || "").slice(0, 360),
            }));
          updatedAny = true;
        }
      }

      if (updatedAny) {
        el.liveSyncStatus.textContent = `已同步实时数据 · ${formatDateTime(new Date().toISOString())}`;
        renderAll();
      }
    } catch {
      // Keep static snapshot gracefully
    } finally {
      if (isManual) {
        setTimeout(() => el.btnRefreshTop.classList.remove("is-spinning"), 350);
      }
    }
  }

  function configureAutoRefresh(seconds) {
    if (state.refreshTimerId) {
      clearInterval(state.refreshTimerId);
      state.refreshTimerId = null;
    }
    const sec = Number(seconds);
    if (sec > 0) {
      state.refreshTimerId = setInterval(() => refreshLiveFromGitHub(false), sec * 1000);
    }
  }

  function handleInitialRoute() {
    const pathname = window.location.pathname || "/";
    const histMatch = pathname.match(/^\/history\/([a-zA-Z0-9_-]+)/);
    if (histMatch && findService(histMatch[1])) {
      openServiceModal(histMatch[1]);
      return;
    }
    if (pathname.startsWith("/incident") || window.location.hash === "#incidents") {
      setView("incidents");
    }
  }

  function bindEvents() {
    el.tabOverview.addEventListener("click", () => setView("overview"));
    el.tabIncidents.addEventListener("click", () => setView("incidents"));

    el.periodSegmented.addEventListener("click", (e) => {
      const btn = e.target.closest(".seg-btn");
      if (!btn) return;
      state.period = btn.getAttribute("data-period") || "week";
      el.periodSegmented.querySelectorAll(".seg-btn").forEach((b) => {
        b.classList.toggle("is-active", b === btn);
      });
      renderBanner();
      renderCards();
    });

    el.btnMinMax.addEventListener("click", () => {
      state.showMinMax = !state.showMinMax;
      el.btnMinMax.setAttribute("aria-pressed", String(state.showMinMax));
      renderCards();
    });

    el.btnThemeTop.addEventListener("click", toggleTheme);
    el.btnThemeDock.addEventListener("click", toggleTheme);
    el.btnRefreshTop.addEventListener("click", () => refreshLiveFromGitHub(true));

    el.refreshInterval.addEventListener("change", (e) => {
      configureAutoRefresh(e.target.value);
    });

    el.searchInput.addEventListener("input", (e) => {
      state.query = e.target.value;
      el.searchKbd.hidden = Boolean(state.query);
      renderCards();
    });

    el.groupPills.addEventListener("click", (e) => {
      const pill = e.target.closest(".group-pill");
      if (!pill) return;
      state.group = pill.getAttribute("data-group") || "all";
      renderGroupPills();
      renderCards();
    });

    el.statusFilter.addEventListener("change", (e) => {
      state.statusFilter = e.target.value;
      renderCards();
    });

    el.sortSelect.addEventListener("change", (e) => {
      state.sort = e.target.value;
      renderCards();
    });

    el.btnResetFilters.addEventListener("click", () => {
      state.query = "";
      state.group = "all";
      state.statusFilter = "all";
      state.sort = "default";
      el.searchInput.value = "";
      el.searchKbd.hidden = false;
      el.statusFilter.value = "all";
      el.sortSelect.value = "default";
      renderGroupPills();
      renderCards();
    });

    // Card click / keyboard + Bar hover tooltip delegation
    el.cardsGrid.addEventListener("click", (e) => {
      if (e.target.closest('[data-stop-card="1"]')) return;
      const card = e.target.closest(".service-card");
      if (card) {
        hideTooltip();
        openServiceModal(card.getAttribute("data-slug"));
      }
    });

    el.cardsGrid.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        const card = e.target.closest(".service-card");
        if (card) {
          e.preventDefault();
          openServiceModal(card.getAttribute("data-slug"));
        }
      }
    });

    el.cardsGrid.addEventListener("mouseover", (e) => {
      const bar = e.target.closest(".bar-cell");
      if (bar) showTooltip(bar, e.clientX, e.clientY);
    });

    el.cardsGrid.addEventListener("mouseout", (e) => {
      if (e.target.closest(".bar-cell")) hideTooltip();
    });

    el.btnCloseModal.addEventListener("click", closeServiceModal);
    el.serviceModal.addEventListener("click", (e) => {
      if (e.target === el.serviceModal) closeServiceModal();
    });

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        if (!el.serviceModal.hidden) {
          closeServiceModal();
        } else if (document.activeElement === el.searchInput && el.searchInput.value) {
          el.searchInput.value = "";
          state.query = "";
          el.searchKbd.hidden = false;
          renderCards();
        }
      } else if (
        e.key === "/" &&
        el.serviceModal.hidden &&
        document.activeElement !== el.searchInput &&
        !/INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName || "")
      ) {
        e.preventDefault();
        setView("overview");
        el.searchInput.focus();
      }
    });
  }

  async function init() {
    bindEvents();
    try {
      const res = await fetch("/data/status.json", { cache: "no-cache" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      state.data = await res.json();
      renderAll();
      handleInitialRoute();
      configureAutoRefresh(el.refreshInterval.value);
      // Background refresh from raw.githubusercontent.com for real-time freshness
      refreshLiveFromGitHub(false);
    } catch (err) {
      el.bannerHeadline.textContent = "无法加载服务状态数据";
      el.statusBanner.classList.remove("is-operational");
      el.statusBanner.classList.add("is-down");
      el.cardsGrid.innerHTML = `<div class="empty-state" style="grid-column:1/-1;"><p class="empty-title">数据加载失败</p><p class="empty-sub mono">${escapeHtml(err.message)}</p></div>`;
    }
  }

  init();
})();
