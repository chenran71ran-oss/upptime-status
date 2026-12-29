import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..", "..");
const SHARED_DIR = path.join(ROOT_DIR, "shared");
const CUSTOM_SITE_LIB = path.join(ROOT_DIR, "custom-site", "src", "lib");
const { QueryClient } = createRequire(path.join(ROOT_DIR, "custom-site", "package.json"))(
  "@tanstack/react-query",
);

async function loadTsModule(entryFile) {
  const res = await build({
    entryPoints: [entryFile],
    bundle: true,
    format: "esm",
    write: false,
    platform: "neutral",
    mainFields: ["module", "main"],
    alias: {
      "@shared": SHARED_DIR,
    },
  });
  const b64 = Buffer.from(res.outputFiles[0].text, "utf8").toString("base64");
  return import(`data:text/javascript;base64,${b64}`);
}

const [{ computeFreshness }, apiMod] = await Promise.all([
  loadTsModule(path.join(CUSTOM_SITE_LIB, "metrics.ts")),
  loadTsModule(path.join(CUSTOM_SITE_LIB, "api.ts")),
]);

const {
  fetchOverview,
  fetchOverviewResult,
  fetchServiceDetail,
  fetchServiceDetailResult,
  fetchHeartbeats,
  fetchHeartbeatsResult,
  fetchIncidents,
  fetchIncidentsResult,
  compareVersion,
  sameVersion,
  resetApiStateForTests,
} = apiMod;

// Install global localStorage trap to prove api.ts NEVER touches localStorage
let localStorageAccessed = 0;
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  get() {
    localStorageAccessed++;
    throw new Error("localStorage must never be accessed by frontend api.ts");
  },
});

const SLOT_BASE = Date.UTC(2026, 11, 29, 10, 0, 0);

function makeMetric(overrides = {}) {
  return {
    uptimePct: 100,
    coveragePct: 100,
    avgMs: 42,
    minMs: 20,
    maxMs: 80,
    p75Ms: null,
    p95Ms: null,
    sampleCount: 10,
    expectedSamples: 10,
    ...overrides,
  };
}

function makeV3Overview({
  range = "month",
  publishedSlot = SLOT_BASE,
  revision = 1,
  lastCheckAt = new Date(SLOT_BASE + 5_000).toISOString(),
  generatedAt = new Date(SLOT_BASE + 6_000).toISOString(),
  overrides = {},
} = {}) {
  const span0 = [SLOT_BASE - 86_400_000, SLOT_BASE];
  return {
    schemaVersion: 3,
    view: "overview",
    source: "cloudflare-worker",
    publishedSlot,
    revision,
    generatedAt,
    lastCheckAt,
    intervalSeconds: 300,
    range,
    site: {
      cname: "status.chenran71ran.cc",
      name: "Cloudflare Status",
      introTitle: "服务运行概览",
      introMessage: "test",
    },
    axes: [[span0]],
    services: [
      {
        slug: "emby",
        name: "emby",
        groupId: "media",
        groupLabel: "影音",
        description: "Emby",
        iconUrl: "/icons/emby.jpg",
        iconFit: "cover",
        hostname: "emby.chenran71ran.cc",
        visitUrl: "https://emby.chenran71ran.cc/",
        status: "up",
        lastCheck: { code: 200, latencyMs: 42, checkedAt: lastCheckAt },
        startTime: new Date(SLOT_BASE - 86_400_000).toISOString(),
        axisIndex: 0,
        metric: makeMetric(),
        buckets: [["up", 100, 100, 42, 80, 200, 10, 10, 0]],
      },
    ],
    openIncidentCount: 0,
    openIncidents: [],
    ...overrides,
  };
}

function makeV2Status({
  source = "cloudflare-worker",
  publishedSlot,
  lastCheckAt = new Date(SLOT_BASE + 5_000).toISOString(),
  generatedAt = new Date(SLOT_BASE + 6_000).toISOString(),
  intervalSeconds = source === "cloudflare-worker" ? 300 : 86_400,
} = {}) {
  const m = makeMetric();
  const bucket = {
    id: "emby-month-0",
    label: "",
    rangeLabel: "",
    startAt: new Date(SLOT_BASE - 86_400_000).toISOString(),
    endAt: new Date(SLOT_BASE).toISOString(),
    status: "up",
    uptimePct: 100,
    coveragePct: 100,
    avgMs: 42,
    maxMs: 80,
    lastCode: 200,
    sampleCount: 10,
    expectedSamples: 10,
    downMinutes: 0,
  };
  const payload = {
    schemaVersion: 2,
    source,
    probeLabel: source === "cloudflare-worker" ? "Cloudflare" : "静态快照",
    generatedAt,
    lastCheckAt,
    intervalSeconds,
    repo: { owner: "o", name: "r", url: "https://example.com", issuesUrl: "https://example.com/issues" },
    site: { cname: "status.example.com", name: "Status", introTitle: "Title", introMessage: "Msg" },
    services: [
      {
        slug: "emby",
        name: "emby",
        groupId: "media",
        groupLabel: "影音",
        description: "Emby",
        iconUrl: "/icons/emby.jpg",
        iconFit: "cover",
        hostname: "emby.chenran71ran.cc",
        visitUrl: "https://emby.chenran71ran.cc/",
        monitorUrl: "https://emby.chenran71ran.cc/",
        expectedStatusCodes: [200],
        status: "up",
        lastCheck: { code: 200, latencyMs: 42, checkedAt: lastCheckAt },
        startTime: new Date(SLOT_BASE - 86_400_000).toISOString(),
        metrics: { day: m, week: m, month: m, year: m, all: m },
        timelines: { day: [bucket], week: [bucket], month: [bucket], year: [bucket], all: [bucket] },
        heartbeats: [
          { id: "emby-1", checkedAt: lastCheckAt, status: "up", code: 200, latencyMs: 42, errorType: null },
        ],
      },
    ],
    incidents: [],
  };
  if (publishedSlot !== undefined) {
    payload.publishedSlot = publishedSlot;
    payload.revision = 1;
  }
  return payload;
}

function makeServiceDetail({
  slug = "emby",
  range = "day",
  lastCheckAt = new Date(SLOT_BASE + 5_000).toISOString(),
  overrides = {},
} = {}) {
  const status = makeV2Status({ source: "cloudflare-worker", publishedSlot: SLOT_BASE, lastCheckAt });
  const svc = { ...status.services[0], slug };
  return {
    schemaVersion: 2,
    source: "cloudflare-worker",
    publishedSlot: SLOT_BASE,
    revision: 1,
    generatedAt: new Date(SLOT_BASE + 6_000).toISOString(),
    range,
    service: svc,
    series: [
      { id: `${slug}-${SLOT_BASE}`, checkedAt: lastCheckAt, status: "up", code: 200, latencyMs: 42, errorType: null },
    ],
    incidents: [],
    ...overrides,
  };
}

function jsonRes(body, status = 200) {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

function htmlRes(html = "<!doctype html><html><body>SPA</body></html>", status = 200) {
  return new Response(html, {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

function withMockFetch(t, handler) {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  t.after(() => {
    globalThis.fetch = original;
    resetApiStateForTests();
  });
}

// ============================================================================
// 1. Strict millisecond computeFreshness tests
// ============================================================================
test("computeFreshness: strict millisecond thresholds for Worker (12m) and Static (30h), immune to newer generatedAt/fetchedAt", () => {
  const nowMs = Date.UTC(2026, 11, 29, 12, 0, 0);

  const checkWorker = (elapsedSec, extra = {}) =>
    computeFreshness(
      makeV2Status({
        source: "cloudflare-worker",
        intervalSeconds: 300,
        lastCheckAt: new Date(nowMs - elapsedSec * 1000).toISOString(),
        generatedAt: extra.generatedAt ?? new Date(nowMs - elapsedSec * 1000).toISOString(),
      }),
      extra.fetchedAtMs ?? nowMs,
      extra.isError ?? false,
      nowMs,
    );

  // Worker exact boundaries: 12m00s fresh; 12m01s / 12m20s / 12m29s all stale!
  const w1200 = checkWorker(12 * 60);
  assert.equal(w1200.level, "fresh");
  assert.equal(w1200.ageMinutes, 12);

  for (const sec of [12 * 60 + 1, 12 * 60 + 20, 12 * 60 + 29]) {
    const f = checkWorker(sec);
    assert.equal(f.level, "stale", `Worker at ${sec}s must be stale`);
    assert.equal(f.ageMinutes, 12);
  }

  // Static exact boundaries: 30h00m00s fresh; 30h00m01s stale!
  const checkStatic = (elapsedSec) =>
    computeFreshness(
      makeV2Status({
        source: "static-snapshot",
        intervalSeconds: 86_400,
        lastCheckAt: new Date(nowMs - elapsedSec * 1000).toISOString(),
        generatedAt: new Date(nowMs - elapsedSec * 1000).toISOString(),
      }),
      nowMs,
      false,
      nowMs,
    );

  assert.equal(checkStatic(30 * 3600).level, "fresh");
  assert.equal(checkStatic(30 * 3600 + 1).level, "stale");

  // Newer generatedAt & fetchedAt MUST NOT make an old lastCheckAt fresh
  const spoofed = checkWorker(15 * 60, {
    generatedAt: new Date(nowMs).toISOString(),
    fetchedAtMs: nowMs,
  });
  assert.equal(spoofed.level, "stale");
  assert.equal(spoofed.generatedAt, new Date(nowMs).toISOString());
  assert.equal(spoofed.fetchedAt, new Date(nowMs).toISOString());

  // Error or missing data
  assert.equal(computeFreshness(undefined, nowMs, false, nowMs).level, "unavailable");
  assert.equal(checkWorker(60, { isError: true }).level, "stale");
});

// ============================================================================
// 2. UI2: 200 text/html (cold start -> static fallback; after Worker -> error, no downgrade)
// ============================================================================
test("UI2: 200 text/html falls back to static on cold start, refuses downgrade after Worker succeeded", async (t) => {
  resetApiStateForTests();
  const olderStatic = makeV2Status({
    source: "static-snapshot",
    lastCheckAt: new Date(SLOT_BASE - 3_600_000).toISOString(),
  });

  // Cold start: both /api/overview and /api/status return SPA HTML 200 -> falls back to static
  withMockFetch(t, async (url) => {
    if (String(url).startsWith("/api/overview")) return htmlRes();
    if (url === "/api/status") return htmlRes();
    if (url === "/data/status.json") return jsonRes(olderStatic);
    throw new Error("unexpected url: " + url);
  });

  const cold = await fetchOverview("month");
  assert.equal(cold.source, "static-snapshot");
  assert.equal(cold.services[0].iconUrl, "/icons/emby.png", "Emby icon normalized");

  // Now simulate Worker succeeded first, THEN /api/overview & /api/status return 200 text/html
  resetApiStateForTests();
  let phase = "worker-ok";
  globalThis.fetch = async (url) => {
    if (phase === "worker-ok" && String(url).startsWith("/api/overview")) {
      return jsonRes(makeV3Overview());
    }
    if (String(url).startsWith("/api/overview")) return htmlRes();
    if (url === "/api/status") return htmlRes();
    if (url === "/data/status.json") return jsonRes(olderStatic);
    throw new Error("unexpected url: " + url);
  };

  const live = await fetchOverviewResult("month");
  assert.equal(live.data.source, "cloudflare-worker");
  assert.equal(live.representation, "v3");

  phase = "html-outage";
  await assert.rejects(() => fetchOverview("month"), /状态接口|无法|不可用/);
});

// ============================================================================
// 3. UI2: Corrupted JSON & invalid field types (services, metric.uptimePct, axisIndex)
// ============================================================================
test("UI2: corrupted JSON and invalid field types rejected cleanly without marking V3 unsupported", async (t) => {
  const olderStatic = makeV2Status({
    source: "static-snapshot",
    lastCheckAt: new Date(SLOT_BASE - 3_600_000).toISOString(),
  });

  const badPayloads = [
    { name: "corrupted JSON", body: "{bad" },
    { name: "services is string", body: makeV3Overview({ overrides: { services: "bad" } }) },
    {
      name: "metric.uptimePct is string",
      body: (() => {
        const p = makeV3Overview();
        p.services[0].metric.uptimePct = "100%";
        return p;
      })(),
    },
    {
      name: "out-of-bounds axisIndex",
      body: (() => {
        const p = makeV3Overview();
        p.services[0].axisIndex = 99;
        return p;
      })(),
    },
    {
      name: "bucket length mismatch",
      body: (() => {
        const p = makeV3Overview();
        p.services[0].buckets = [];
        return p;
      })(),
    },
  ];

  for (const tc of badPayloads) {
    resetApiStateForTests();
    const calls = [];
    let serveGood = false;
    withMockFetch(t, async (url) => {
      calls.push(String(url));
      if (String(url).startsWith("/api/overview")) {
        return serveGood ? jsonRes(makeV3Overview()) : jsonRes(tc.body);
      }
      if (url === "/data/status.json") return jsonRes(olderStatic);
      throw new Error("unexpected url: " + url);
    });

    // Cold start falls back to static without hitting /api/status
    const cold = await fetchOverview("month");
    assert.equal(cold.source, "static-snapshot", `${tc.name}: cold start fallback`);
    assert.ok(!calls.includes("/api/status"), `${tc.name}: must not mark V3 unsupported / hit /api/status`);

    // Next call STILL tries /api/overview (V3 not marked unsupported)
    serveGood = true;
    const recovered = await fetchOverview("month");
    assert.equal(recovered.source, "cloudflare-worker", `${tc.name}: V3 recovered on next call`);

    // After Worker succeeded, same bad payload throws (no silent static downgrade)
    serveGood = false;
    await assert.rejects(() => fetchOverview("month"), undefined, `${tc.name}: must reject after Worker`);
  }
});

// ============================================================================
// 4. UI2: 503 does NOT mark V3 unsupported; Timeout (> 3s) handled cleanly
// ============================================================================
test("UI2: 503 never marks V3 unsupported; >3s timeout aborts and recovers cleanly", async (t) => {
  resetApiStateForTests();
  const calls = [];
  let mode = "503";
  const olderStatic = makeV2Status({
    source: "static-snapshot",
    lastCheckAt: new Date(SLOT_BASE - 3_600_000).toISOString(),
  });

  withMockFetch(t, async (url, init) => {
    calls.push(String(url));
    if (String(url).startsWith("/api/overview")) {
      if (mode === "503") return jsonRes({ status: 503 }, 503);
      if (mode === "hang") {
        return new Promise((_, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal.reason || new Error("aborted")));
        });
      }
      return jsonRes(makeV3Overview());
    }
    if (url === "/data/status.json") return jsonRes(olderStatic);
    throw new Error("unexpected url: " + url);
  });

  // 503 on cold start -> static fallback, NO /api/status call
  const r1 = await fetchOverview("month");
  assert.equal(r1.source, "static-snapshot");
  assert.deepEqual(calls, ["/api/overview?range=month", "/data/status.json"]);

  // Next call WITHOUT forceProbeV3 STILL calls /api/overview first (503 did NOT mark V3 unsupported!)
  calls.length = 0;
  mode = "ok";
  const r2 = await fetchOverview("month");
  assert.equal(r2.source, "cloudflare-worker");
  assert.deepEqual(calls, ["/api/overview?range=month"]);

  // Timeout (> 3s) using Node mock timers (deterministic, 0 wall-clock sleep!)
  t.mock.timers.enable({ apis: ["setTimeout"] });
  calls.length = 0;
  mode = "hang";
  const timedOutPromise = fetchOverview("month");
  // Let microtask start fetch(), then advance fake clock past 3000ms timeout
  await Promise.resolve();
  t.mock.timers.tick(3050);
  // After Worker succeeded, static fallback is older so timeout rejects without downgrade
  await assert.rejects(() => timedOutPromise);
  t.mock.timers.reset();

  // Confirm V3 was NOT marked unsupported by timeout
  calls.length = 0;
  mode = "ok";
  const r3 = await fetchOverview("month");
  assert.equal(r3.source, "cloudflare-worker");
  assert.deepEqual(calls, ["/api/overview?range=month"]);
});

// ============================================================================
// 5. UI2: AbortSignal cancel NEVER fires fallback /api/status or /data/status.json
// ============================================================================
test("UI2: AbortSignal cancel never fires /api/status or /data/status.json fallback", async (t) => {
  resetApiStateForTests();
  const calls = [];
  withMockFetch(t, async (url, init) => {
    calls.push(String(url));
    return new Promise((_, reject) => {
      init?.signal?.addEventListener("abort", () => {
        reject(init.signal.reason || new DOMException("Aborted", "AbortError"));
      });
    });
  });

  // Pre-aborted signal -> 0 fetch calls
  const preAborted = new AbortController();
  preAborted.abort(new DOMException("Cancelled", "AbortError"));
  await assert.rejects(() => fetchOverview("month", preAborted.signal));
  assert.equal(calls.length, 0);

  // Mid-flight abort -> ONLY /api/overview called, NEVER /api/status or /data/status.json
  const ac = new AbortController();
  const p = fetchOverview("month", ac.signal);
  await Promise.resolve();
  ac.abort(new DOMException("User switched range", "AbortError"));
  await assert.rejects(() => p);
  assert.deepEqual(calls, ["/api/overview?range=month"]);
});

// ============================================================================
// 6. UI2: Monotonic anti-downgrade (older slot, older lastCheckAt, equal/older static)
// ============================================================================
test("UI2: monotonic anti-downgrade rejects older Worker slot/lastCheckAt and equal-or-older static snapshot", async (t) => {
  resetApiStateForTests();
  const t2 = SLOT_BASE + 300_000;
  const t2Iso = new Date(t2 + 5_000).toISOString();
  const t1Iso = new Date(SLOT_BASE + 5_000).toISOString();

  let overviewResp = makeV3Overview({ publishedSlot: t2, lastCheckAt: t2Iso });
  let staticResp = makeV2Status({ source: "static-snapshot", lastCheckAt: t2Iso }); // equal timestamp!

  withMockFetch(t, async (url) => {
    if (String(url).startsWith("/api/overview")) return jsonRes(overviewResp);
    if (url === "/data/status.json") return jsonRes(staticResp);
    throw new Error("unexpected url: " + url);
  });

  // Establish Worker high-water mark at slot=t2, lastCheckAt=t2Iso
  const first = await fetchOverview("month");
  assert.equal(first.publishedSlot, t2);

  // 1) Older Worker publishedSlot (< t2) rejected, AND equal static snapshot rejected
  overviewResp = makeV3Overview({ publishedSlot: SLOT_BASE, lastCheckAt: t2Iso });
  await assert.rejects(() => fetchOverview("month"), /落后版本|不可用/);

  // 2) Older Worker lastCheckAt (< t2Iso) rejected even with same slot, AND older static snapshot rejected
  overviewResp = makeV3Overview({ publishedSlot: t2, lastCheckAt: t1Iso });
  staticResp = makeV2Status({ source: "static-snapshot", lastCheckAt: t1Iso });
  await assert.rejects(() => fetchOverview("month"), /落后时间|不可用/);
});

// ============================================================================
// 7. UI2: Old Worker V2 compat (404 -> /api/status, reuse without spamming, forceProbeV3, zero localStorage)
// ============================================================================
test("UI2: Old Worker 404 falls back to /api/status, reuses V2 across range switches, forceProbeV3 re-probes V3", async (t) => {
  resetApiStateForTests();
  const calls = [];
  let v3Available = false;

  withMockFetch(t, async (url) => {
    calls.push(String(url));
    if (String(url).startsWith("/api/overview")) {
      if (!v3Available) return jsonRes({ status: 404 }, 404);
      const u = new URL("http://localhost" + url);
      return jsonRes(makeV3Overview({ range: u.searchParams.get("range") || "month" }));
    }
    if (url === "/api/status") {
      return jsonRes(makeV2Status({ source: "cloudflare-worker", publishedSlot: SLOT_BASE, revision: 1 }));
    }
    throw new Error("unexpected url: " + url);
  });

  // Initial load hits /api/overview -> 404 -> falls back to /api/status
  const r1 = await fetchOverviewResult("month");
  assert.equal(r1.data.source, "cloudflare-worker");
  assert.equal(r1.representation, "v2");
  assert.deepEqual(r1.version, { publishedSlot: SLOT_BASE, revision: 1 });
  assert.deepEqual(calls, ["/api/overview?range=month", "/api/status"]);

  // Subsequent range switch reuses cached V2 WITHOUT calling /api/overview or re-fetching /api/status!
  calls.length = 0;
  const r2 = await fetchOverviewResult("week");
  assert.equal(r2.data.source, "cloudflare-worker");
  assert.equal(r2.representation, "v2");
  assert.deepEqual(calls, [], "range switch on Old Worker must not spam /api/overview or /api/status");

  // Manual refresh with forceProbeV3: true immediately re-probes V3!
  v3Available = true;
  const r3 = await fetchOverviewResult("day", undefined, { forceProbeV3: true });
  assert.equal(r3.data.source, "cloudflare-worker");
  assert.equal(r3.representation, "v3");
  assert.deepEqual(calls, ["/api/overview?range=day"]);

  assert.equal(localStorageAccessed, 0, "localStorage must NEVER be touched");
});

// ============================================================================
// 8. UI2: fetchServiceDetail in Worker mode throws on 503/HTML/bad JSON/wrong slug/timeout
//    (never returns fake 36-heartbeat fallback) + heartbeats/incidents contract checks
// ============================================================================
test("UI2: fetchServiceDetail in Worker mode strictly validates and throws on all error modes", async (t) => {
  resetApiStateForTests();
  const embyService = makeV2Status().services[0];

  const failureCases = [
    { name: "503", respond: () => jsonRes({ status: 503 }, 503) },
    { name: "200 text/html", respond: () => htmlRes() },
    { name: "corrupted JSON", respond: () => jsonRes("{bad") },
    { name: "wrong slug", respond: () => jsonRes(makeServiceDetail({ slug: "paperless", range: "day" })) },
    { name: "wrong range", respond: () => jsonRes(makeServiceDetail({ slug: "emby", range: "week" })) },
    {
      name: "invalid metric type",
      respond: () => {
        const d = makeServiceDetail({ slug: "emby", range: "day" });
        d.service.metrics.day.uptimePct = "100%";
        return jsonRes(d);
      },
    },
  ];

  for (const fc of failureCases) {
    withMockFetch(t, async () => fc.respond());
    await assert.rejects(
      () => fetchServiceDetail(embyService, "day", "cloudflare-worker"),
      undefined,
      `fetchServiceDetail must throw on ${fc.name} instead of falling back to 36 heartbeats`,
    );
  }

  // Timeout (> 3s) on fetchServiceDetail
  withMockFetch(t, async (_url, init) => {
    return new Promise((_, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal.reason || new Error("timeout")));
    });
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const detTimeout = fetchServiceDetail(embyService, "month", "cloudflare-worker");
  await Promise.resolve();
  t.mock.timers.tick(3050);
  await assert.rejects(() => detTimeout);
  t.mock.timers.reset();

  // Happy path in Worker mode + Emby icon normalization
  withMockFetch(t, async (url) => {
    if (url === "/api/services/emby?range=day") return jsonRes(makeServiceDetail({ slug: "emby", range: "day" }));
    if (url === "/api/heartbeats") {
      return jsonRes({
        schemaVersion: 3,
        view: "heartbeats",
        source: "cloudflare-worker",
        publishedSlot: SLOT_BASE,
        revision: 1,
        generatedAt: new Date(SLOT_BASE + 5_000).toISOString(),
        lastCheckAt: new Date(SLOT_BASE + 5_000).toISOString(),
        limit: 36,
        services: { emby: [[SLOT_BASE, SLOT_BASE + 50, "up", 200, 42]] },
      });
    }
    if (url === "/api/incidents") {
      return jsonRes({
        schemaVersion: 2,
        publishedSlot: SLOT_BASE,
        revision: 1,
        generatedAt: new Date(SLOT_BASE + 5_000).toISOString(),
        incidents: [],
      });
    }
    throw new Error("unexpected url: " + url);
  });

  const okDetail = await fetchServiceDetail(embyService, "day", "cloudflare-worker");
  assert.equal(okDetail.service.slug, "emby");
  assert.equal(okDetail.service.iconUrl, "/icons/emby.png");
  assert.equal(okDetail.series.length, 1);

  const hb = await fetchHeartbeats();
  assert.equal(hb.emby.length, 1);
  assert.equal(hb.emby[0].latencyMs, 42);

  const incs = await fetchIncidents();
  assert.deepEqual(incs, []);

  assert.equal(localStorageAccessed, 0, "localStorage must NEVER be touched across entire suite");
});

// ============================================================================
// 9. R1: TanStack Query default structural sharing preserves serializable V3 identity
//    across 3 consecutive versions, repeat writes, JSON round-trip, and V3 -> V2 -> static -> V3
// ============================================================================
test("R1: QueryClient structural sharing preserves V3 identity on same key across 3 versions, repeat write, JSON round-trip, and mode transitions", async (t) => {
  resetApiStateForTests();
  const versions = [
    makeV3Overview({
      publishedSlot: SLOT_BASE,
      revision: 1,
      lastCheckAt: new Date(SLOT_BASE + 5_000).toISOString(),
      generatedAt: new Date(SLOT_BASE + 6_000).toISOString(),
    }),
    makeV3Overview({
      publishedSlot: SLOT_BASE + 300_000,
      revision: 1,
      lastCheckAt: new Date(SLOT_BASE + 305_000).toISOString(),
      generatedAt: new Date(SLOT_BASE + 306_000).toISOString(),
    }),
    makeV3Overview({
      publishedSlot: SLOT_BASE + 600_000,
      revision: 1,
      lastCheckAt: new Date(SLOT_BASE + 605_000).toISOString(),
      generatedAt: new Date(SLOT_BASE + 606_000).toISOString(),
    }),
  ];
  versions[1].services[0].metric.avgMs = 55;
  versions[2].services[0].metric.avgMs = 68;

  let step = 0;
  withMockFetch(t, async (url) => {
    if (String(url).startsWith("/api/overview")) {
      return jsonRes(versions[step]);
    }
    throw new Error("unexpected url: " + url);
  });

  // Exact Codex inspectCache probe: 3 consecutive versions written to the SAME key!
  const client = new QueryClient();
  const key = ["status-overview", "month"];
  const raw = [];
  const stored = [];
  try {
    for (let i = 0; i < 3; i++) {
      step = i;
      const next = await fetchOverviewResult("month");
      raw.push(next.representation === "v3");
      client.setQueryData(key, next);
      const cached = client.getQueryData(key);
      stored.push(cached?.representation === "v3");
      assert.deepEqual(cached.version, { publishedSlot: versions[i].publishedSlot, revision: 1 });
    }
    assert.deepEqual(raw, [true, true, true]);
    assert.deepEqual(stored, [true, true, true]);

    // Same-version repeat write preserves identity
    const repeat = await fetchOverviewResult("month");
    client.setQueryData(key, repeat);
    assert.equal(client.getQueryData(key)?.representation, "v3");

    // Plain JSON serialization round-trip preserves representation & version
    const roundTripped = JSON.parse(JSON.stringify(client.getQueryData(key)));
    assert.equal(roundTripped.representation, "v3");
    assert.deepEqual(roundTripped.version, { publishedSlot: versions[2].publishedSlot, revision: 1 });
  } finally {
    client.clear();
  }

  // Verify clean mode transitions: V3 -> V2 (404) -> static (cold reset) -> V3
  resetApiStateForTests();
  let mode = "v3";
  withMockFetch(t, async (url) => {
    if (String(url).startsWith("/api/overview")) {
      if (mode === "v3") return jsonRes(versions[0]);
      if (mode === "v2") return jsonRes({ status: 404 }, 404);
      return jsonRes({ status: 503 }, 503);
    }
    if (url === "/api/status") {
      if (mode === "v2") {
        // Legacy unversioned 95581bb Worker
        return jsonRes(makeV2Status({ source: "cloudflare-worker", lastCheckAt: versions[1].lastCheckAt }));
      }
      return jsonRes({ status: 503 }, 503);
    }
    if (url === "/data/status.json") {
      return jsonRes(makeV2Status({ source: "static-snapshot", lastCheckAt: new Date(SLOT_BASE - 3_600_000).toISOString() }));
    }
    throw new Error("unexpected url: " + url);
  });

  const m1 = await fetchOverviewResult("month");
  assert.equal(m1.representation, "v3");

  mode = "v2";
  const m2 = await fetchOverviewResult("month", undefined, { forceProbeV3: true });
  assert.equal(m2.representation, "v2");
  assert.equal(m2.version, null);

  resetApiStateForTests();
  mode = "static";
  const m3 = await fetchOverviewResult("month");
  assert.equal(m3.representation, "static");
  assert.equal(m3.version, null);

  mode = "v3";
  const m4 = await fetchOverviewResult("month", undefined, { forceProbeV3: true });
  assert.equal(m4.representation, "v3");
  assert.deepEqual(m4.version, { publishedSlot: versions[0].publishedSlot, revision: 1 });
});

// ============================================================================
// 10. R8 + R5 Frontend: Strict version comparison, subview version preservation,
//     V3 detail -> V2 detail fallback, Old Worker skipping V3 detail, rejecting unversioned into versioned
// ============================================================================
test("R8 + R5 frontend: strict version preservation, V3 detail route, intermediate Worker fallback, and anti-mixing", async (t) => {
  const vA = { publishedSlot: SLOT_BASE, revision: 1 };
  const vB = { publishedSlot: SLOT_BASE, revision: 2 };
  const vC = { publishedSlot: SLOT_BASE + 300_000, revision: 1 };

  assert.ok(compareVersion(vA, vB) < 0);
  assert.ok(compareVersion(vB, vC) < 0);
  assert.equal(sameVersion(vB, { publishedSlot: SLOT_BASE, revision: 2 }), true);
  assert.equal(sameVersion(vA, vB), false);
  assert.equal(sameVersion(vA, null), false);

  // Heartbeats & Incidents preserve version and REJECT half/missing version
  withMockFetch(t, async (url) => {
    if (url === "/api/heartbeats") {
      return jsonRes({
        schemaVersion: 3,
        view: "heartbeats",
        source: "cloudflare-worker",
        publishedSlot: vB.publishedSlot,
        revision: vB.revision,
        generatedAt: new Date(SLOT_BASE + 8_000).toISOString(),
        lastCheckAt: new Date(SLOT_BASE + 7_000).toISOString(),
        limit: 36,
        services: { emby: [[SLOT_BASE, SLOT_BASE + 50, "up", 200, 42]] },
      });
    }
    if (url === "/api/incidents") {
      return jsonRes({
        schemaVersion: 2,
        publishedSlot: vB.publishedSlot,
        revision: vB.revision,
        generatedAt: new Date(SLOT_BASE + 8_000).toISOString(),
        incidents: [],
      });
    }
    throw new Error("unexpected: " + url);
  });
  const hbRes = await fetchHeartbeatsResult();
  assert.deepEqual(hbRes.version, vB);
  const incRes = await fetchIncidentsResult();
  assert.deepEqual(incRes.version, vB);

  // Missing revision on /api/incidents MUST be rejected!
  withMockFetch(t, async () =>
    jsonRes({ schemaVersion: 2, publishedSlot: vB.publishedSlot, generatedAt: new Date().toISOString(), incidents: [] }),
  );
  await assert.rejects(() => fetchIncidentsResult(), /结构异常/);

  // V3 detail happy path -> uses /api/v3/services/:slug
  resetApiStateForTests();
  const embySvc = makeV2Status().services[0];
  const calls = [];
  withMockFetch(t, async (url) => {
    calls.push(String(url));
    if (String(url).startsWith("/api/v3/services/emby")) {
      const { metrics, timelines, heartbeats, ...metaSvc } = embySvc;
      return jsonRes({
        schemaVersion: 3,
        view: "service-detail",
        source: "cloudflare-worker",
        publishedSlot: vB.publishedSlot,
        revision: vB.revision,
        generatedAt: new Date(SLOT_BASE + 8_000).toISOString(),
        range: "day",
        service: metaSvc,
        metric: metrics.day,
        timeline: timelines.day,
        series: heartbeats,
        incidents: [],
      });
    }
    throw new Error("unexpected: " + url);
  });
  const dV3 = await fetchServiceDetailResult(embySvc, "day", "v3", vB);
  assert.equal(dV3.representation, "v3");
  assert.deepEqual(dV3.version, vB);
  assert.deepEqual(calls, ["/api/v3/services/emby?range=day"]);

  // Intermediate Worker (V3 overview + NO /api/v3/services/:slug -> 404 -> falls back to V2 /api/services/:slug)
  resetApiStateForTests();
  calls.length = 0;
  withMockFetch(t, async (url) => {
    calls.push(String(url));
    if (String(url).startsWith("/api/v3/services/")) return jsonRes({ status: 404 }, 404);
    if (String(url).startsWith("/api/services/emby")) {
      return jsonRes({
        ...makeServiceDetail({ slug: "emby", range: "month" }),
        publishedSlot: vB.publishedSlot,
        revision: vB.revision,
      });
    }
    throw new Error("unexpected: " + url);
  });
  const dInterm = await fetchServiceDetailResult(embySvc, "month", "v3", vB);
  assert.equal(dInterm.representation, "v2");
  assert.deepEqual(dInterm.version, vB);
  assert.deepEqual(calls, ["/api/v3/services/emby?range=month", "/api/services/emby?range=month"]);

  // Next range skips /api/v3/services/* during 10m cooldown (no repeated 404 spam!)
  calls.length = 0;
  withMockFetch(t, async (url) => {
    calls.push(String(url));
    if (String(url).startsWith("/api/services/emby")) {
      return jsonRes({
        ...makeServiceDetail({ slug: "emby", range: "week" }),
        publishedSlot: vB.publishedSlot,
        revision: vB.revision,
      });
    }
    throw new Error("unexpected: " + url);
  });
  const dInterm2 = await fetchServiceDetailResult(embySvc, "week", "v3", vB);
  assert.equal(dInterm2.representation, "v2");
  assert.deepEqual(calls, ["/api/services/emby?range=week"]);

  // Old Worker (representation="v2", overviewVersion=null) skips V3 detail completely & accepts unversioned V2 detail!
  resetApiStateForTests();
  calls.length = 0;
  withMockFetch(t, async (url) => {
    calls.push(String(url));
    if (String(url).startsWith("/api/services/emby")) {
      const legacyUnversioned = makeServiceDetail({ slug: "emby", range: "day" });
      delete legacyUnversioned.publishedSlot;
      delete legacyUnversioned.revision;
      return jsonRes(legacyUnversioned);
    }
    throw new Error("unexpected: " + url);
  });
  const dOld = await fetchServiceDetailResult(embySvc, "day", "v2", null);
  assert.equal(dOld.representation, "v2");
  assert.equal(dOld.version, null);
  assert.deepEqual(calls, ["/api/services/emby?range=day"]);

  // Versioned main view MUST reject an unversioned detail response (R8 anti-mixing!)
  await assert.rejects(
    () => fetchServiceDetailResult(embySvc, "day", "v2", vB),
    /拒绝未版本化/,
  );

  assert.equal(localStorageAccessed, 0);
});
