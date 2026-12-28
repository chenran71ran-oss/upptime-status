#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..");
const PUBLIC_DIR = path.join(__dirname, "public");
const DIST_DIR = path.join(ROOT_DIR, "dist");

const DEFAULT_GROUPS = {
  "home-lab": { id: "core", label: "核心服务" },
  paperless: { id: "core", label: "核心服务" },
  "ai-leader": { id: "core", label: "核心服务" },
  "cloud-mail": { id: "apps", label: "应用与媒体" },
  emby: { id: "apps", label: "应用与媒体" },
  "github-radar": { id: "apps", label: "应用与媒体" },
  "it-tools": { id: "tools", label: "开发工具" },
  "omni-tools": { id: "tools", label: "开发工具" },
  "json-crack": { id: "tools", label: "开发工具" },
};

const DEFAULT_DESCRIPTIONS = {
  "home-lab": "个人数字中枢与全站导航入口",
  paperless: "学术文献归档、检索与分享系统",
  "ai-leader": "个人技术博客与文章归档站点",
  "cloud-mail": "自建域名邮箱收发与路由服务",
  emby: "个人媒体库与在线影音门户",
  "github-radar": "AI 开源项目趋势雷达与每日摘要",
  "it-tools": "常用开发者编码与格式转换工具集",
  "omni-tools": "轻量级纯前端多合一效率工具箱",
  "json-crack": "JSON 结构可视化图谱与解析工具",
};

function readTextIfExists(filePath) {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return "";
  }
}

function unquote(val) {
  const s = (val || "").trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  return s;
}

function parseSimpleUpptimeRc(ymlText) {
  const cfg = {
    owner: "chenran71ran-oss",
    repo: "upptime-status",
    cname: "status.chenran71ran.cc",
    siteName: "服务状态",
    introTitle: "服务运行概览",
    introMessage:
      "查看各项服务的可用率、响应时间和故障记录。检测以服务入口或健康检查接口的响应为准，不涵盖登录后的功能。",
    sites: [],
  };
  if (!ymlText) return cfg;

  const lines = ymlText.split(/\r?\n/);
  let section = "";
  let currentSite = null;

  for (const rawLine of lines) {
    const line = rawLine.replace(/\s+#.*$/, "");
    if (!line.trim() || line.trim().startsWith("#")) continue;

    const topMatch = rawLine.match(/^([a-zA-Z0-9_-]+):\s*(.*)$/);
    if (topMatch) {
      const [, key, val] = topMatch;
      section = key;
      currentSite = null;
      if (key === "owner" && val.trim()) cfg.owner = unquote(val);
      if (key === "repo" && val.trim()) cfg.repo = unquote(val);
      continue;
    }

    if (section === "status-website") {
      const sub = rawLine.match(/^\s{2}([a-zA-Z0-9_-]+):\s*(.+)$/);
      if (sub) {
        const [, k, v] = sub;
        if (k === "cname") cfg.cname = unquote(v);
        if (k === "name") cfg.siteName = unquote(v);
        if (k === "introTitle") cfg.introTitle = unquote(v);
        if (k === "introMessage") cfg.introMessage = unquote(v);
      }
    } else if (section === "sites") {
      const itemStart = rawLine.match(/^\s{2}-\s+([a-zA-Z0-9_-]+):\s*(.*)$/);
      if (itemStart) {
        currentSite = {};
        currentSite[itemStart[1]] = unquote(itemStart[2]);
        cfg.sites.push(currentSite);
      } else if (currentSite) {
        const prop = rawLine.match(/^\s{4}([a-zA-Z0-9_-]+):\s*(.*)$/);
        if (prop) {
          currentSite[prop[1]] = unquote(prop[2]);
        }
      }
    }
  }
  return cfg;
}

function parseHistoryYaml(ymlText) {
  const out = {};
  for (const line of ymlText.split(/\r?\n/)) {
    const m = line.match(/^([a-zA-Z0-9_-]+):\s*(.+)$/);
    if (m) {
      out[m[1]] = unquote(m[2]);
    }
  }
  return {
    url: out.url || "",
    status: out.status || "up",
    code: Number.isFinite(Number(out.code)) ? Number(out.code) : null,
    responseTime: Number.isFinite(Number(out.responseTime)) ? Number(out.responseTime) : null,
    lastUpdated: out.lastUpdated || null,
    startTime: out.startTime || null,
  };
}

function parseCheckCommitMessage(msg) {
  // Examples:
  // "🟩 Home Lab is up (302 in 94 ms) [skip ci] [upptime]"
  // "🟥 Foo is down (503 in 1200 ms) [skip ci] [upptime]"
  // "🟨 Foo is degraded (200 in 2400 ms) [skip ci] [upptime]"
  const m = msg.match(/\bis\s+(up|down|degraded)\s*\((\d+)\s+in\s+(\d+)\s*ms\)/i);
  if (m) {
    return {
      status: m[1].toLowerCase(),
      code: Number(m[2]),
      responseTime: Number(m[3]),
    };
  }
  const simple = msg.match(/\bis\s+(up|down|degraded)\b/i);
  if (simple) {
    return {
      status: simple[1].toLowerCase(),
      code: null,
      responseTime: null,
    };
  }
  return null;
}

function getGitCheckHistory(slug, limit = 180) {
  const relPath = `history/${slug}.yml`;
  try {
    const raw = execFileSync(
      "git",
      ["log", `-n`, String(limit), "--format=%H|%aI|%s", "--", relPath],
      { cwd: ROOT_DIR, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }
    );
    const checks = [];
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const [hash, timestamp, ...rest] = line.split("|");
      const subject = rest.join("|");
      const parsed = parseCheckCommitMessage(subject);
      if (!parsed) continue;
      checks.push({
        hash: hash.slice(0, 8),
        timestamp,
        date: timestamp.slice(0, 10),
        status: parsed.status,
        code: parsed.code,
        responseTime: parsed.responseTime,
      });
    }
    return checks;
  } catch {
    return [];
  }
}

function toUtcDateString(d) {
  return d.toISOString().slice(0, 10);
}

function buildDailySeries(checks, dailyMinutesDown, startTimeIso, referenceDateIso, totalDays = 30) {
  const refDate = referenceDateIso ? new Date(referenceDateIso) : new Date();
  const refUtcMidnight = new Date(
    Date.UTC(refDate.getUTCFullYear(), refDate.getUTCMonth(), refDate.getUTCDate())
  );

  let startUtcDateStr = null;
  if (startTimeIso) {
    startUtcDateStr = new Date(startTimeIso).toISOString().slice(0, 10);
  } else if (checks.length > 0) {
    startUtcDateStr = checks[checks.length - 1].date;
  }

  const byDate = new Map();
  for (const c of checks) {
    if (!byDate.has(c.date)) byDate.set(c.date, []);
    byDate.get(c.date).push(c);
  }

  const days = [];
  for (let i = totalDays - 1; i >= 0; i--) {
    const d = new Date(refUtcMidnight.getTime() - i * 86400_000);
    const dateStr = toUtcDateString(d);
    const dayChecks = byDate.get(dateStr) || [];
    const downMins = Number((dailyMinutesDown && dailyMinutesDown[dateStr]) || 0);

    const isBeforeStart = startUtcDateStr && dateStr < startUtcDateStr && dayChecks.length === 0 && downMins === 0;
    if (isBeforeStart) {
      days.push({
        date: dateStr,
        status: "nodata",
        uptimePct: null,
        downMinutes: 0,
        avgResponseTime: null,
        minResponseTime: null,
        maxResponseTime: null,
        lastCode: null,
        checksCount: 0,
      });
      continue;
    }

    const rts = dayChecks
      .map((x) => x.responseTime)
      .filter((v) => typeof v === "number" && Number.isFinite(v) && v >= 0);
    const avgRt = rts.length ? Math.round(rts.reduce((a, b) => a + b, 0) / rts.length) : null;
    const minRt = rts.length ? Math.min(...rts) : null;
    const maxRt = rts.length ? Math.max(...rts) : null;
    const lastCode = dayChecks.length ? dayChecks[0].code : null;
    const hasDownCheck = dayChecks.some((x) => x.status === "down");
    const hasDegradedCheck = dayChecks.some((x) => x.status === "degraded");

    let status = "up";
    if (downMins >= 60 || (hasDownCheck && downMins > 0)) {
      status = "down";
    } else if (downMins > 0 || hasDownCheck || hasDegradedCheck) {
      status = "degraded";
    }

    const uptimePct = Number(Math.max(0, ((1440 - downMins) / 1440) * 100).toFixed(2));

    days.push({
      date: dateStr,
      status,
      uptimePct,
      downMinutes: downMins,
      avgResponseTime: avgRt,
      minResponseTime: minRt,
      maxResponseTime: maxRt,
      lastCode,
      checksCount: dayChecks.length,
    });
  }
  return days;
}

function calcPercentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function safeHostname(rawUrl) {
  try {
    return new URL(rawUrl).hostname;
  } catch {
    return rawUrl || "";
  }
}

function safeOrigin(rawUrl) {
  try {
    const u = new URL(rawUrl);
    return `${u.protocol}//${u.host}/`;
  } catch {
    return rawUrl || "#";
  }
}

async function fetchIncidentsSnapshot(owner, repo) {
  const url = `https://api.github.com/repos/${owner}/${repo}/issues?state=all&per_page=30`;
  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": "upptime-custom-status-builder",
  };
  const token = process.env.GH_PAT || process.env.GITHUB_TOKEN || "";
  if (token) headers.Authorization = `Bearer ${token}`;

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    const res = await fetch(url, { headers, signal: controller.signal });
    clearTimeout(timer);
    if (!res.ok) return [];
    const data = await res.json();
    if (!Array.isArray(data)) return [];
    return data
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
        labels: (item.labels || []).map((l) => (typeof l === "string" ? l : l.name)).filter(Boolean),
        bodyPreview: (item.body || "").slice(0, 360),
      }));
  } catch {
    return [];
  }
}

const FULLBLEED_ICONS = new Set(["json-crack", "emby", "ai-leader"]);

function resolveLocalIcon(slug) {
  const iconsDir = path.join(PUBLIC_DIR, "icons");
  for (const ext of ["svg", "png", "jpg", "jpeg", "webp"]) {
    const candidate = path.join(iconsDir, `${slug}.${ext}`);
    if (fs.existsSync(candidate)) {
      return {
        iconUrl: `/icons/${slug}.${ext}`,
        iconFit: FULLBLEED_ICONS.has(slug) ? "cover" : "contain",
      };
    }
  }
  return { iconUrl: null, iconFit: "contain" };
}

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDir(s, d);
    else fs.copyFileSync(s, d);
  }
}

async function main() {
  const rcText = readTextIfExists(path.join(ROOT_DIR, ".upptimerc.yml"));
  const rc = parseSimpleUpptimeRc(rcText);

  const summaryPath = path.join(ROOT_DIR, "history", "summary.json");
  const summaryRaw = readTextIfExists(summaryPath);
  const summary = summaryRaw ? JSON.parse(summaryRaw) : [];

  const rcBySlug = new Map(rc.sites.map((s) => [s.slug, s]));
  let latestTimestamp = null;

  const services = summary.map((item) => {
    const slug = item.slug;
    const histYamlPath = path.join(ROOT_DIR, "history", `${slug}.yml`);
    const histMeta = parseHistoryYaml(readTextIfExists(histYamlPath));
    const checks = getGitCheckHistory(slug, 180);
    const rcSite = rcBySlug.get(slug) || {};

    const lastUpdated =
      histMeta.lastUpdated || (checks.length ? checks[0].timestamp : null);
    if (lastUpdated && (!latestTimestamp || lastUpdated > latestTimestamp)) {
      latestTimestamp = lastUpdated;
    }

    const rts = checks
      .map((c) => c.responseTime)
      .filter((v) => typeof v === "number" && Number.isFinite(v) && v > 0);

    const minTime = rts.length ? Math.min(...rts) : item.time || 0;
    const maxTime = rts.length ? Math.max(...rts) : item.time || 0;
    const p75Time = calcPercentile(rts, 75) ?? item.timeWeek ?? item.time ?? 0;

    const groupInfo = DEFAULT_GROUPS[slug] || { id: "other", label: "其他服务" };
    const monitorUrl = item.url || histMeta.url || rcSite.url || "";
    const visitUrl = safeOrigin(monitorUrl);
    const hostname = safeHostname(monitorUrl);
    const isHealthEndpoint =
      monitorUrl.includes("/api/health") || monitorUrl.includes("/api/setting/");

    const days = buildDailySeries(
      checks,
      item.dailyMinutesDown || {},
      histMeta.startTime,
      lastUpdated || new Date().toISOString(),
      30
    );
    const localIcon = resolveLocalIcon(slug);

    return {
      name: item.name,
      slug,
      iconUrl: localIcon.iconUrl,
      iconFit: localIcon.iconFit,
      groupId: groupInfo.id,
      groupLabel: groupInfo.label,
      description: DEFAULT_DESCRIPTIONS[slug] || hostname,
      hostname,
      visitUrl,
      monitorUrl,
      isHealthEndpoint,
      status: item.status || histMeta.status || "up",
      lastCode: histMeta.code ?? (checks[0]?.code ?? null),
      lastResponseTime: histMeta.responseTime ?? (checks[0]?.responseTime ?? item.time ?? null),
      lastUpdated,
      startTime: histMeta.startTime || (checks.length ? checks[checks.length - 1].timestamp : null),
      uptime: {
        day: item.uptimeDay || item.uptime || "100.00%",
        week: item.uptimeWeek || item.uptime || "100.00%",
        month: item.uptimeMonth || item.uptime || "100.00%",
        year: item.uptimeYear || item.uptime || "100.00%",
        all: item.uptime || "100.00%",
      },
      time: {
        day: Number(item.timeDay ?? item.time ?? 0),
        week: Number(item.timeWeek ?? item.time ?? 0),
        month: Number(item.timeMonth ?? item.time ?? 0),
        year: Number(item.timeYear ?? item.time ?? 0),
        all: Number(item.time ?? 0),
        min: minTime,
        max: maxTime,
        p75: p75Time,
      },
      dailyMinutesDown: item.dailyMinutesDown || {},
      days,
      checks: checks.slice(0, 60),
    };
  });

  const incidents = await fetchIncidentsSnapshot(rc.owner, rc.repo);

  const payload = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    lastCheckAt: latestTimestamp || new Date().toISOString(),
    repo: {
      owner: rc.owner,
      name: rc.repo,
      url: `https://github.com/${rc.owner}/${rc.repo}`,
      issuesUrl: `https://github.com/${rc.owner}/${rc.repo}/issues`,
      rawSummaryUrl: `https://raw.githubusercontent.com/${rc.owner}/${rc.repo}/master/history/summary.json`,
      apiIssuesUrl: `https://api.github.com/repos/${rc.owner}/${rc.repo}/issues?state=all&per_page=30`,
    },
    site: {
      cname: rc.cname,
      name: rc.siteName,
      introTitle: rc.introTitle,
      introMessage: rc.introMessage,
    },
    services,
    incidents,
  };

  // Build dist directory cleanly
  fs.rmSync(DIST_DIR, { recursive: true, force: true });
  copyDir(PUBLIC_DIR, DIST_DIR);

  const dataDir = path.join(DIST_DIR, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, "status.json"), JSON.stringify(payload, null, 2), "utf8");

  // Copy SPA & Pages metadata files
  if (rc.cname) {
    fs.writeFileSync(path.join(DIST_DIR, "CNAME"), `${rc.cname}\n`, "utf8");
  }
  fs.writeFileSync(path.join(DIST_DIR, ".nojekyll"), "", "utf8");

  const redirectsSrc = path.join(ROOT_DIR, "assets", "_redirects");
  if (fs.existsSync(redirectsSrc)) {
    fs.copyFileSync(redirectsSrc, path.join(DIST_DIR, "_redirects"));
  } else {
    fs.writeFileSync(
      path.join(DIST_DIR, "_redirects"),
      "/history/:slug / 200\n/incident/:number / 200\n",
      "utf8"
    );
  }

  // Preserve /upptime-icon.svg for Home Lab tile & legacy references
  const legacyIconSrc = path.join(ROOT_DIR, "assets", "upptime-icon.svg");
  if (fs.existsSync(legacyIconSrc)) {
    fs.copyFileSync(legacyIconSrc, path.join(DIST_DIR, "upptime-icon.svg"));
  }

  // SPA fallback 404.html (identical to index.html for GitHub Pages / static hosts)
  fs.copyFileSync(path.join(DIST_DIR, "index.html"), path.join(DIST_DIR, "404.html"));

  console.log(
    `[status-build] Built ${services.length} services, ${incidents.length} incidents -> ${DIST_DIR}`
  );
}

main().catch((err) => {
  console.error("[status-build] Failed:", err);
  process.exit(1);
});
