#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..");
const PUBLIC_DIR = path.join(__dirname, "public");
const DIST_DIR = path.join(ROOT_DIR, "dist");

const SERVICE_META = {
  "home-lab": { groupId: "core", groupLabel: "核心服务", description: "个人数字中枢与全站导航入口", iconFit: "contain" },
  paperless: { groupId: "core", groupLabel: "核心服务", description: "学术文献归档、检索与分享系统", iconFit: "contain" },
  "ai-leader": { groupId: "core", groupLabel: "核心服务", description: "个人技术博客与文章归档站点", iconFit: "cover" },
  "cloud-mail": { groupId: "apps", groupLabel: "应用与媒体", description: "自建域名邮箱收发与路由服务", iconFit: "contain" },
  emby: { groupId: "apps", groupLabel: "应用与媒体", description: "个人媒体库与在线影音门户", iconFit: "contain" },
  "github-radar": { groupId: "apps", groupLabel: "应用与媒体", description: "AI 开源项目趋势雷达与每日摘要", iconFit: "contain" },
  "it-tools": { groupId: "tools", groupLabel: "开发工具", description: "常用开发者编码与格式转换工具集", iconFit: "contain" },
  "omni-tools": { groupId: "tools", groupLabel: "开发工具", description: "轻量级纯前端多合一效率工具箱", iconFit: "contain" },
  "json-crack": { groupId: "tools", groupLabel: "开发工具", description: "JSON 结构可视化图谱与解析工具", iconFit: "cover" },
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

export function parseExpectedCodes(raw) {
  if (!raw) return [200];
  const m = raw.match(/\[([^\]]+)\]/);
  if (!m) return [200];
  const nums = m[1]
    .split(",")
    .map((x) => Number(x.trim()))
    .filter((n) => Number.isFinite(n));
  return nums.length ? nums : [200];
}

export function parseSimpleUpptimeRc(ymlText) {
  const cfg = {
    owner: "chenran71ran-oss",
    repo: "upptime-status",
    cname: "status.chenran71ran.cc",
    siteName: "Cloudflare Status",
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
    if (m) out[m[1]] = unquote(m[2]);
  }
  const code = Number(out.code);
  const rt = Number(out.responseTime);
  const status = ["up", "degraded", "down"].includes(out.status) ? out.status : "unknown";
  return {
    url: out.url || "",
    status,
    code: Number.isFinite(code) && code > 0 ? code : null,
    responseTime: Number.isFinite(rt) && rt >= 0 ? rt : null,
    lastUpdated: out.lastUpdated || null,
    startTime: out.startTime || null,
  };
}

function parseCheckCommitMessage(msg) {
  const m = msg.match(/\bis\s+(up|down|degraded)\s*\((\d+)\s+in\s+(\d+)\s*ms\)/i);
  if (m) {
    const code = Number(m[2]);
    const rt = Number(m[3]);
    return {
      status: m[1].toLowerCase(),
      code: Number.isFinite(code) && code > 0 ? code : null,
      latencyMs: Number.isFinite(rt) && rt >= 0 ? rt : null,
    };
  }
  const simple = msg.match(/\bis\s+(up|down|degraded)\b/i);
  if (simple) {
    return {
      status: simple[1].toLowerCase(),
      code: null,
      latencyMs: null,
    };
  }
  return null;
}

function getGitCheckHistory(slug, limit = 180) {
  const relPath = `history/${slug}.yml`;
  try {
    const raw = execFileSync(
      "git",
      ["log", "-n", String(limit), "--format=%H|%aI|%s", "--", relPath],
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
        id: `${slug}-${hash.slice(0, 8)}`,
        checkedAt: new Date(timestamp).toISOString(),
        status: parsed.status,
        code: parsed.code,
        latencyMs: parsed.latencyMs,
        colo: null,
        hash: hash.slice(0, 8),
      });
    }
    return checks;
  } catch {
    return [];
  }
}

function parsePercentOrNull(raw) {
  if (raw === null || raw === undefined || raw === "") return null;
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
  const n = parseFloat(String(raw).replace("%", "").trim());
  return Number.isFinite(n) ? Number(n.toFixed(2)) : null;
}

function parseMsOrNull(raw) {
  if (raw === null || raw === undefined || raw === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}

function calcPercentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx]);
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

function formatUtcDay(ms) {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

function sumDownMinutesInRange(dailyMinutesDown, startMs, endMs) {
  if (!dailyMinutesDown) return 0;
  let total = 0;
  for (const [dateStr, mins] of Object.entries(dailyMinutesDown)) {
    const dayStart = Date.parse(`${dateStr}T00:00:00.000Z`);
    const dayEnd = dayStart + 86400_000;
    if (dayEnd > startMs && dayStart < endMs) {
      const overlap = Math.min(endMs, dayEnd) - Math.max(startMs, dayStart);
      const ratio = Math.min(1, Math.max(0, overlap / 86400_000));
      total += Number(mins || 0) * ratio;
    }
  }
  return Math.round(total);
}

/**
 * Builds honest timeline buckets for scheduled intervals (strictly UTC ISO startAt/endAt;
 * never hardcodes browser-local ":00" ranges — frontend formats from startAt/endAt in local TZ).
 *
 * - unmonitored: bucket ends before service startTime and has 0 samples
 * - gap: scheduled monitoring bucket inside active period with 0 samples & 0 downMinutes
 * - up / degraded / down: calculated strictly from real checks & dailyMinutesDown
 */
function buildScheduledBuckets({
  slug,
  periodKey,
  bucketCount,
  windowStartMs,
  windowEndMs,
  startMs,
  checks,
  dailyMinutesDown,
  expectedPerBucket,
}) {
  const spanMs = Math.max(1, windowEndMs - windowStartMs);
  const stepMs = spanMs / bucketCount;
  const buckets = [];

  for (let i = 0; i < bucketCount; i++) {
    const bStart = Math.round(windowStartMs + i * stepMs);
    const bEnd = Math.round(windowStartMs + (i + 1) * stepMs);

    const inBucket = checks.filter((c) => {
      const t = Date.parse(c.checkedAt);
      return t >= bStart && (i === bucketCount - 1 ? t <= bEnd : t < bEnd);
    });

    const downMinutes = sumDownMinutesInRange(dailyMinutesDown, bStart, bEnd);
    const isBeforeStart = startMs !== null && bEnd <= startMs && inBucket.length === 0 && downMinutes === 0;
    const startIso = new Date(bStart).toISOString();
    const endIso = new Date(bEnd).toISOString();
    const fallbackLabel = formatUtcDay(bStart);

    if (isBeforeStart) {
      buckets.push({
        id: `${slug}-${periodKey}-${i}`,
        label: fallbackLabel,
        rangeLabel: fallbackLabel,
        startAt: startIso,
        endAt: endIso,
        status: "unmonitored",
        uptimePct: null,
        coveragePct: null,
        avgMs: null,
        maxMs: null,
        lastCode: null,
        sampleCount: 0,
        expectedSamples: 0,
        downMinutes: 0,
      });
      continue;
    }

    if (inBucket.length === 0 && downMinutes === 0) {
      buckets.push({
        id: `${slug}-${periodKey}-${i}`,
        label: fallbackLabel,
        rangeLabel: fallbackLabel,
        startAt: startIso,
        endAt: endIso,
        status: "gap",
        uptimePct: null,
        coveragePct: 0,
        avgMs: null,
        maxMs: null,
        lastCode: null,
        sampleCount: 0,
        expectedSamples: expectedPerBucket,
        downMinutes: 0,
      });
      continue;
    }

    const rts = inBucket.map((c) => c.latencyMs).filter((v) => typeof v === "number" && v >= 0);
    const avgMs = rts.length ? Math.round(rts.reduce((a, b) => a + b, 0) / rts.length) : null;
    const maxMs = rts.length ? Math.max(...rts) : null;
    const lastCode = inBucket.length ? inBucket[0].code : null;
    const downChecks = inBucket.filter((c) => c.status === "down").length;
    const degradedChecks = inBucket.filter((c) => c.status === "degraded").length;
    const bucketTotalMinutes = Math.max(1, stepMs / 60_000);
    const clampedDownMinutes = Math.min(bucketTotalMinutes, Math.max(0, downMinutes));

    let status = "up";
    if (
      clampedDownMinutes >= bucketTotalMinutes ||
      (downMinutes === 0 && downChecks > 0 && downChecks === inBucket.length)
    ) {
      status = "down";
    } else if (clampedDownMinutes > 0 || downChecks > 0 || degradedChecks > 0) {
      status = "degraded";
    }

    let uptimePct = null;
    if (clampedDownMinutes > 0) {
      uptimePct = Number(
        Math.max(0, ((bucketTotalMinutes - clampedDownMinutes) / bucketTotalMinutes) * 100).toFixed(2)
      );
    } else if (inBucket.length > 0) {
      uptimePct = Number((((inBucket.length - downChecks) / inBucket.length) * 100).toFixed(2));
    }

    const expected = Math.max(1, expectedPerBucket);
    const coveragePct = Number(Math.min(100, (inBucket.length / expected) * 100).toFixed(2));

    buckets.push({
      id: `${slug}-${periodKey}-${i}`,
      label: fallbackLabel,
      rangeLabel: fallbackLabel,
      startAt: startIso,
      endAt: endIso,
      status,
      uptimePct,
      coveragePct,
      avgMs,
      maxMs,
      lastCode,
      sampleCount: inBucket.length,
      expectedSamples: expected,
      downMinutes,
    });
  }

  return buckets;
}

/**
 * For 24h in daily static-snapshot mode, represent actual recorded samples directly
 * instead of fabricating 23 fake hourly "gap" bars when no hourly schedule exists.
 */
function buildActualSampleBuckets(slug, periodKey, checks, windowStartMs, windowEndMs) {
  const inWindow = checks
    .filter((c) => {
      const t = Date.parse(c.checkedAt);
      return t >= windowStartMs && t <= windowEndMs;
    })
    .reverse();

  if (inWindow.length === 0) {
    const startIso = new Date(windowStartMs).toISOString();
    const endIso = new Date(windowEndMs).toISOString();
    return [
      {
        id: `${slug}-${periodKey}-gap-0`,
        label: formatUtcDay(windowEndMs),
        rangeLabel: formatUtcDay(windowEndMs),
        startAt: startIso,
        endAt: endIso,
        status: "gap",
        uptimePct: null,
        coveragePct: 0,
        avgMs: null,
        maxMs: null,
        lastCode: null,
        sampleCount: 0,
        expectedSamples: 1,
        downMinutes: 0,
      },
    ];
  }

  return inWindow.map((c, idx) => ({
    id: `${slug}-${periodKey}-s-${idx}`,
    label: formatUtcDay(Date.parse(c.checkedAt)),
    rangeLabel: c.checkedAt,
    startAt: c.checkedAt,
    endAt: c.checkedAt,
    status: c.status === "unknown" ? "gap" : c.status,
    uptimePct:
      c.status === "down" ? 0 : c.status === "up" || c.status === "degraded" ? 100 : null,
    coveragePct: 100,
    avgMs: c.latencyMs,
    maxMs: c.latencyMs,
    lastCode: c.code,
    sampleCount: 1,
    expectedSamples: 1,
    downMinutes: c.status === "down" ? 1 : 0,
  }));
}

function buildPeriodMetric(checks, windowStartMs, windowEndMs, expectedSamples, summaryUptimeRaw, summaryTimeRaw) {
  const inWindow = checks.filter((c) => {
    const t = Date.parse(c.checkedAt);
    return t >= windowStartMs && t <= windowEndMs;
  });
  const rts = inWindow.map((c) => c.latencyMs).filter((v) => typeof v === "number" && v >= 0);
  const uptimeFromSummary = parsePercentOrNull(summaryUptimeRaw);
  const timeFromSummary = parseMsOrNull(summaryTimeRaw);

  let uptimePct = uptimeFromSummary;
  if (uptimePct === null && inWindow.length > 0) {
    const upCount = inWindow.filter((c) => c.status !== "down").length;
    uptimePct = Number(((upCount / inWindow.length) * 100).toFixed(2));
  }

  const avgMs =
    timeFromSummary ??
    (rts.length ? Math.round(rts.reduce((a, b) => a + b, 0) / rts.length) : null);
  const minMs = rts.length ? Math.min(...rts) : null;
  const maxMs = rts.length ? Math.max(...rts) : null;
  const p75Ms = calcPercentile(rts, 75);
  const p95Ms = calcPercentile(rts, 95);
  const coveragePct =
    expectedSamples > 0
      ? Number(Math.min(100, (inWindow.length / expectedSamples) * 100).toFixed(2))
      : null;

  return {
    uptimePct,
    coveragePct,
    avgMs,
    minMs,
    maxMs,
    p75Ms,
    p95Ms,
    sampleCount: inWindow.length,
    expectedSamples,
  };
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

function resolveLocalIcon(slug) {
  const iconsDir = path.join(PUBLIC_DIR, "icons");
  const meta = SERVICE_META[slug];
  for (const ext of ["svg", "png", "jpg", "jpeg", "webp"]) {
    const candidate = path.join(iconsDir, `${slug}.${ext}`);
    if (fs.existsSync(candidate)) {
      return {
        iconUrl: `/icons/${slug}.${ext}`,
        iconFit: meta?.iconFit || "contain",
      };
    }
  }
  return { iconUrl: null, iconFit: "contain" };
}

async function fetchIncidentsSnapshot(owner, repo) {
  const url = `https://api.github.com/repos/${owner}/${repo}/issues?state=all&per_page=30`;
  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": "upptime-status-v2-builder",
  };
  const token = process.env.GH_PAT || process.env.GITHUB_TOKEN || "";
  if (token) headers.Authorization = `Bearer ${token}`;

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    const res = await fetch(url, { headers, signal: controller.signal });
    clearTimeout(timer);
    if (!res.ok) {
      console.warn(`[status-v2] Warning: GitHub issues fetch failed (HTTP ${res.status}); incident list may be incomplete.`);
      return [];
    }
    const data = await res.json();
    if (!Array.isArray(data)) {
      console.warn("[status-v2] Warning: GitHub issues API returned non-array payload; incident list may be incomplete.");
      return [];
    }
    return data
      .filter((item) => !item.pull_request)
      .map((item) => ({
        number: item.number,
        title: item.title,
        state: item.state === "open" ? "open" : "closed",
        createdAt: item.created_at,
        updatedAt: item.updated_at,
        closedAt: item.closed_at || null,
        comments: item.comments || 0,
        htmlUrl: item.html_url,
        labels: (item.labels || []).map((l) => (typeof l === "string" ? l : l.name)).filter(Boolean),
        bodyPreview: (item.body || "").slice(0, 360),
      }));
  } catch (err) {
    console.warn(
      `[status-v2] Warning: GitHub issues fetch errored (${err instanceof Error ? err.message : String(err)}); incident list may be incomplete.`
    );
    return [];
  }
}

async function generateStatusData() {
  const rcText = readTextIfExists(path.join(ROOT_DIR, ".upptimerc.yml"));
  const rc = parseSimpleUpptimeRc(rcText);
  const summaryRaw = readTextIfExists(path.join(ROOT_DIR, "history", "summary.json"));
  const summary = summaryRaw ? JSON.parse(summaryRaw) : [];

  const rcBySlug = new Map(rc.sites.map((s) => [s.slug, s]));
  let latestTimestamp = null;

  const parsedEntries = summary.map((item) => {
    const slug = item.slug;
    const histMeta = parseHistoryYaml(readTextIfExists(path.join(ROOT_DIR, "history", `${slug}.yml`)));
    const checks = getGitCheckHistory(slug, 180);
    const lastUpdated = histMeta.lastUpdated || checks[0]?.checkedAt || null;
    if (lastUpdated && (!latestTimestamp || lastUpdated > latestTimestamp)) {
      latestTimestamp = lastUpdated;
    }
    return { item, slug, histMeta, checks, lastUpdated };
  });

  const nowMs = latestTimestamp ? Date.parse(latestTimestamp) : Date.now();
  const refDate = new Date(nowMs);
  const utcDayEndMs =
    Date.UTC(refDate.getUTCFullYear(), refDate.getUTCMonth(), refDate.getUTCDate()) + 86400_000;

  const services = parsedEntries.map(({ item, slug, histMeta, checks, lastUpdated }) => {
    const rcSite = rcBySlug.get(slug) || {};
    const meta = SERVICE_META[slug] || {
      groupId: "other",
      groupLabel: "其他服务",
      description: safeHostname(item.url || histMeta.url || ""),
      iconFit: "contain",
    };

    const monitorUrl = item.url || histMeta.url || rcSite.url || "";
    const visitUrl = safeOrigin(monitorUrl);
    const hostname = safeHostname(monitorUrl);
    const localIcon = resolveLocalIcon(slug);

    const startTimeIso = histMeta.startTime || (checks.length ? checks[checks.length - 1].checkedAt : null);
    const earliestCheckMs = checks.length ? Date.parse(checks[checks.length - 1].checkedAt) : null;
    const rawStartMs = startTimeIso ? Date.parse(startTimeIso) : null;
    const startMs =
      rawStartMs !== null && earliestCheckMs !== null
        ? Math.min(rawStartMs, earliestCheckMs) - 1000
        : rawStartMs !== null
        ? rawStartMs - 1000
        : earliestCheckMs !== null
        ? earliestCheckMs - 1000
        : null;
    const dailyMinutesDown = item.dailyMinutesDown || {};

    // Clean UTC day boundaries for daily static-snapshot schedules
    const dayStartMs = nowMs - 24 * 3600_000;
    const weekStartMs = utcDayEndMs - 7 * 86400_000;
    const monthStartMs = utcDayEndMs - 30 * 86400_000;
    const startUtcDayMs =
      startMs !== null
        ? Date.UTC(
            new Date(startMs).getUTCFullYear(),
            new Date(startMs).getUTCMonth(),
            new Date(startMs).getUTCDate()
          )
        : monthStartMs;

    const monitoredDaysCount = Math.max(1, Math.round((utcDayEndMs - startUtcDayMs) / 86400_000));
    const yearWindowDays = Math.min(365, monitoredDaysCount);
    const yearStartMs = utcDayEndMs - yearWindowDays * 86400_000;

    // For daily static snapshot mode (1 scheduled check/day):
    // - day (24h): actual recorded check(s), NO fake 23 hourly gap bars
    // - week (7d): 7 daily bars (1/day)
    // - month (30d): 30 daily bars (pre-start unmonitored, monitored days 1/day)
    // - year (1y): aggregate by actual monitored span (daily up to 30d; weekly up to 52w once >30d)
    // - all: aggregate by actual monitored history (daily up to 30d; 30 equal buckets beyond 30d)
    const yearBuckets =
      monitoredDaysCount <= 30
        ? buildScheduledBuckets({
            slug,
            periodKey: "year",
            bucketCount: monitoredDaysCount,
            windowStartMs: startUtcDayMs,
            windowEndMs: utcDayEndMs,
            startMs,
            checks,
            dailyMinutesDown,
            expectedPerBucket: 1,
          })
        : buildScheduledBuckets({
            slug,
            periodKey: "year",
            bucketCount: Math.min(52, Math.ceil(yearWindowDays / 7)),
            windowStartMs: yearStartMs,
            windowEndMs: utcDayEndMs,
            startMs,
            checks,
            dailyMinutesDown,
            expectedPerBucket: 7,
          });

    const allBucketCount = monitoredDaysCount <= 30 ? monitoredDaysCount : 30;
    const allExpectedPerBucket = Math.max(1, Math.round(monitoredDaysCount / allBucketCount));

    const metrics = {
      day: buildPeriodMetric(checks, dayStartMs, nowMs, 1, item.uptimeDay, item.timeDay),
      week: buildPeriodMetric(checks, weekStartMs, utcDayEndMs, Math.min(7, monitoredDaysCount), item.uptimeWeek, item.timeWeek),
      month: buildPeriodMetric(checks, monthStartMs, utcDayEndMs, Math.min(30, monitoredDaysCount), item.uptimeMonth, item.timeMonth),
      year: buildPeriodMetric(checks, yearStartMs, utcDayEndMs, Math.min(365, monitoredDaysCount), item.uptimeYear, item.timeYear),
      all: buildPeriodMetric(checks, startUtcDayMs, utcDayEndMs, monitoredDaysCount, item.uptime, item.time),
    };

    const timelines = {
      day: buildActualSampleBuckets(slug, "day", checks, dayStartMs, nowMs),
      week: buildScheduledBuckets({
        slug,
        periodKey: "week",
        bucketCount: 7,
        windowStartMs: weekStartMs,
        windowEndMs: utcDayEndMs,
        startMs,
        checks,
        dailyMinutesDown,
        expectedPerBucket: 1,
      }),
      month: buildScheduledBuckets({
        slug,
        periodKey: "month",
        bucketCount: 30,
        windowStartMs: monthStartMs,
        windowEndMs: utcDayEndMs,
        startMs,
        checks,
        dailyMinutesDown,
        expectedPerBucket: 1,
      }),
      year: yearBuckets,
      all: buildScheduledBuckets({
        slug,
        periodKey: "all",
        bucketCount: allBucketCount,
        windowStartMs: startUtcDayMs,
        windowEndMs: utcDayEndMs,
        startMs,
        checks,
        dailyMinutesDown,
        expectedPerBucket: allExpectedPerBucket,
      }),
    };

    const rawStatus = item.status || histMeta.status;
    const status = ["up", "degraded", "down"].includes(rawStatus)
      ? rawStatus
      : checks.length > 0
      ? checks[0].status
      : "unknown";

    return {
      slug,
      name: rcSite.name || item.name,
      groupId: meta.groupId,
      groupLabel: meta.groupLabel,
      description: meta.description,
      iconUrl: localIcon.iconUrl,
      iconFit: localIcon.iconFit,
      hostname,
      visitUrl,
      monitorUrl,
      expectedStatusCodes: parseExpectedCodes(rcSite.expectedStatusCodes),
      status,
      lastCheck: {
        code: histMeta.code ?? checks[0]?.code ?? null,
        latencyMs: histMeta.responseTime ?? checks[0]?.latencyMs ?? null,
        checkedAt: lastUpdated,
        colo: null,
      },
      startTime: startTimeIso,
      metrics,
      timelines,
      heartbeats: checks.slice(0, 36),
    };
  });

  const incidents = await fetchIncidentsSnapshot(rc.owner, rc.repo);

  const payload = {
    schemaVersion: 2,
    source: "static-snapshot",
    probeLabel: "GitHub Actions 每日响应快照",
    generatedAt: new Date().toISOString(),
    lastCheckAt: latestTimestamp,
    intervalSeconds: 86400,
    repo: {
      owner: rc.owner,
      name: rc.repo,
      url: `https://github.com/${rc.owner}/${rc.repo}`,
      issuesUrl: `https://github.com/${rc.owner}/${rc.repo}/issues`,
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

  const publicDataDir = path.join(PUBLIC_DIR, "data");
  fs.mkdirSync(publicDataDir, { recursive: true });
  fs.writeFileSync(path.join(publicDataDir, "status.json"), JSON.stringify(payload), "utf8");
  console.log(
    `[status-v2] Generated V2 snapshot (${services.length} services, ${incidents.length} incidents, lastCheck=${formatUtcDay(nowMs)})`
  );
  return rc;
}

function finalizeDist(rc) {
  if (!fs.existsSync(DIST_DIR)) {
    throw new Error(`dist directory not found: ${DIST_DIR}`);
  }
  if (rc?.cname) {
    fs.writeFileSync(path.join(DIST_DIR, "CNAME"), `${rc.cname}\n`, "utf8");
  }
  fs.writeFileSync(path.join(DIST_DIR, ".nojekyll"), "", "utf8");

  const redirectsContent = [
    "/history/:slug / 200",
    "/services/:slug / 200",
    "/incident/:number / 200",
    "",
  ].join("\n");
  fs.writeFileSync(path.join(DIST_DIR, "_redirects"), redirectsContent, "utf8");

  const legacyIconSrc = path.join(ROOT_DIR, "assets", "upptime-icon.svg");
  if (fs.existsSync(legacyIconSrc)) {
    fs.copyFileSync(legacyIconSrc, path.join(DIST_DIR, "upptime-icon.svg"));
  }

  const indexHtml = path.join(DIST_DIR, "index.html");
  if (fs.existsSync(indexHtml)) {
    fs.copyFileSync(indexHtml, path.join(DIST_DIR, "404.html"));
  }

  console.log(`[status-v2] Finalized Pages metadata in ${DIST_DIR}`);
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const rc = parseSimpleUpptimeRc(readTextIfExists(path.join(ROOT_DIR, ".upptimerc.yml")));

  if (args.has("--post-build")) {
    finalizeDist(rc);
    return;
  }

  await generateStatusData();
  if (!args.has("--data-only") && fs.existsSync(DIST_DIR)) {
    finalizeDist(rc);
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main().catch((err) => {
    console.error("[status-v2] Build error:", err);
    process.exit(1);
  });
}
