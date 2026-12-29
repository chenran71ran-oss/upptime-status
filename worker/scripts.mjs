// Derive lean Worker allowlist (src/targets.json) and separate offline history seed (seed-history.json).
// Decouples initial history seeding from custom-site/public/data/status.json's 36-item display slice
// and keeps historical rows out of every production Worker isolate bundle.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { dailyHistory } from "../shared/periods.ts";
import { parseSimpleUpptimeRc, parseExpectedCodes } from "../custom-site/build.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const ICONS_DIR = path.join(ROOT_DIR, "custom-site", "public", "icons");
const STATUS_JSON_PATH = path.join(ROOT_DIR, "custom-site", "public", "data", "status.json");

const read = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");

function resolveIconUrl(slug) {
  for (const ext of ["svg", "png", "jpg", "jpeg", "webp"]) {
    if (existsSync(path.join(ICONS_DIR, `${slug}.${ext}`))) {
      return `/icons/${slug}.${ext}`;
    }
  }
  return null;
}

function parseHistoryYaml(ymlText) {
  const out = {};
  for (const line of ymlText.split(/\r?\n/)) {
    const m = line.match(/^([a-zA-Z0-9_-]+):\s*(.+)$/);
    if (m) {
      const v = m[2].trim();
      out[m[1]] = (v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))
        ? v.slice(1, -1)
        : v;
    }
  }
  const code = Number(out.code);
  const rt = Number(out.responseTime);
  const status = ["up", "degraded", "down"].includes(out.status) ? out.status : "unknown";
  return {
    status,
    code: Number.isFinite(code) && code > 0 ? code : null,
    latencyMs: Number.isFinite(rt) && rt >= 0 ? Math.round(rt) : null,
    lastUpdated: out.lastUpdated || null,
  };
}

function getFullGitCheckHistory(slug) {
  const relPath = `history/${slug}.yml`;
  try {
    const raw = execFileSync(
      "git",
      ["log", "--format=__COMMIT__%H|%cI", "-p", "--", relPath],
      { cwd: ROOT_DIR, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
    );
    const blocks = raw.split("__COMMIT__").filter(Boolean);
    const records = [];
    for (const block of blocks) {
      const lines = block.split(/\r?\n/);
      const [hash, commitDate] = (lines[0] || "").split("|");
      let code = null;
      let latencyMs = null;
      let status = null;
      let lastUpdated = null;
      for (const line of lines.slice(1)) {
        if (!line.startsWith("+") || line.startsWith("+++")) continue;
        const m = line.slice(1).match(/^([a-zA-Z0-9_-]+):\s*(.+)$/);
        if (!m) continue;
        const key = m[1];
        const val = m[2].trim().replace(/^["']|["']$/g, "");
        if (key === "code") {
          const n = Number(val);
          if (Number.isFinite(n) && n > 0) code = n;
        } else if (key === "responseTime") {
          const n = Number(val);
          if (Number.isFinite(n) && n >= 0) latencyMs = Math.round(n);
        } else if (key === "status" && ["up", "degraded", "down"].includes(val)) {
          status = val;
        } else if (key === "lastUpdated") {
          lastUpdated = val;
        }
      }
      const checkedAt = lastUpdated || commitDate;
      if (checkedAt && (status || latencyMs !== null || code !== null)) {
        records.push({
          id: `${slug}-${hash.slice(0, 7)}`,
          checkedAt,
          status: status || "up",
          code,
          latencyMs,
          hash: hash.slice(0, 7),
        });
      }
    }
    return records;
  } catch (err) {
    console.warn(`[prepare:config] git log failed for ${relPath}:`, err instanceof Error ? err.message : String(err));
    return [];
  }
}

const rc = parseSimpleUpptimeRc(read("../.upptimerc.yml"));
const summary = JSON.parse(read("../history/summary.json"));
const existingSnapshot = existsSync(STATUS_JSON_PATH)
  ? JSON.parse(readFileSync(STATUS_JSON_PATH, "utf8"))
  : null;

const targets = rc.sites.map((site) => {
  const url = new URL(site.url);
  if (
    !site.name ||
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    site.maxRedirects !== "0" ||
    !/^[a-z0-9-]+$/.test(site.slug)
  ) {
    throw new Error("Invalid service monitor rule in .upptimerc.yml: " + site.slug);
  }
  const codes = parseExpectedCodes(site.expectedStatusCodes);
  if (!codes.length || codes.some((c) => !Number.isInteger(c) || c < 100 || c > 599)) {
    throw new Error("Invalid expectedStatusCodes: " + site.slug);
  }
  if (existingSnapshot) {
    const snapService = existingSnapshot.services?.find((s) => s.slug === site.slug);
    if (!snapService || snapService.monitorUrl !== site.url || snapService.name !== site.name) {
      throw new Error("Check service rules and rebuild the Pages snapshot: " + site.slug);
    }
  }
  const hostname = url.hostname;
  const visitUrl = `${url.protocol}//${url.host}/`;
  const iconUrl = resolveIconUrl(site.slug);
  return {
    name: site.name,
    slug: site.slug,
    hostname,
    monitorUrl: site.url,
    visitUrl,
    iconUrl,
    expectedStatusCodes: codes,
  };
});

if (!targets.length || new Set(targets.map((t) => t.slug)).size !== targets.length) {
  throw new Error("Empty or duplicate monitor list");
}

let isShallow = false;
try {
  isShallow = execFileSync("git", ["rev-parse", "--is-shallow-repository"], {
    cwd: ROOT_DIR,
    encoding: "utf8",
  }).trim() === "true";
} catch {
  // ignore
}

const history = targets.flatMap(({ slug }) => {
  const down = summary.find((row) => row.slug === slug)?.dailyMinutesDown ?? {};
  let checks = getFullGitCheckHistory(slug);
  if (!checks.length) {
    const ymlPath = path.join(ROOT_DIR, "history", `${slug}.yml`);
    if (existsSync(ymlPath)) {
      const latest = parseHistoryYaml(readFileSync(ymlPath, "utf8"));
      if (latest.lastUpdated) {
        checks = [{
          id: `${slug}-latest`,
          checkedAt: latest.lastUpdated,
          status: latest.status,
          code: latest.code,
          latencyMs: latest.latencyMs,
        }];
      }
    }
  }
  return dailyHistory(checks, down).map((row) => ({ slug, ...row }));
});

const repo = existingSnapshot?.repo ?? {
  owner: rc.owner,
  name: rc.repo,
  url: `https://github.com/${rc.owner}/${rc.repo}`,
  issuesUrl: `https://github.com/${rc.owner}/${rc.repo}/issues`,
};
const site = existingSnapshot?.site ?? {
  cname: rc.cname,
  name: rc.siteName,
  introTitle: rc.introTitle,
  introMessage: rc.introMessage,
};
const closedIncidents = Array.isArray(existingSnapshot?.incidents)
  ? existingSnapshot.incidents.filter((i) => i.state === "closed").slice(0, 50)
  : [];

// 1. Lean Worker bundle config (NO history array embedded in every isolate!)
writeFileSync(
  new URL("src/targets.json", import.meta.url),
  JSON.stringify({ targets, repo, site, incidents: closedIncidents }),
);

// 2. Separate offline history seed artifact (for fresh local DBs / explicit offline backfill)
const earliestAt = history.length ? Math.min(...history.map((h) => h.at)) : null;
writeFileSync(
  new URL("seed-history.json", import.meta.url),
  JSON.stringify({
    generatedAt: new Date().toISOString(),
    isShallowRepo: isShallow,
    earliestDayIso: earliestAt !== null ? new Date(earliestAt).toISOString() : null,
    rowCount: history.length,
    history,
  }),
);

if (isShallow) {
  console.warn(
    `[prepare:config] Shallow git clone detected; offline seed spans from ${earliestAt ? new Date(earliestAt).toISOString().slice(0, 10) : "none"} (${history.length} daily rows).`,
  );
}
console.log(
  "Configured",
  targets.length,
  "lean Worker targets and",
  history.length,
  "offline historical daily rows (seed-history.json)",
);
