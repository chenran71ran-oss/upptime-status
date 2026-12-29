import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { seedHistoricalRollups, startWorker } from "../local.mjs";
import { applyHistoricalBackfill } from "../src/backfill.ts";
import { collect } from "../src/collector.ts";
import { prepareRollbackSnapshot } from "../src/rollback.ts";
import { DAY, SLOT } from "../../shared/periods.ts";
import config from "../src/targets.json" with { type: "json" };

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FAULT_WORKER_ENTRY = path.join(__dirname, "helpers", "fault-worker.mjs");
const INDEX_TS_PATH = path.resolve(__dirname, "..", "src", "index.ts").replace(/\\/g, "/");
const ALLOWED_TARGET_HOSTS = new Set(config.targets.map((t) => new URL(t.monitorUrl).hostname));

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createStrictOutbound(options = {}) {
  const unexpectedHosts = [];
  const handler = async (req) => {
    const url = new URL(req.url);
    if (url.hostname === "barrier.test" && options.onBarrier) {
      return options.onBarrier(req);
    }
    if (!ALLOWED_TARGET_HOSTS.has(url.hostname)) {
      unexpectedHosts.push(req.url);
      throw new Error(`Blocked unexpected outbound fetch: ${req.url}`);
    }
    if (options.onProbe) {
      return options.onProbe(req, url);
    }
    const prefix = url.hostname.split(".")[0];
    const status = prefix === "radar" ? 401 : prefix === "home" ? 302 : 200;
    return new Response(null, { status });
  };
  return { handler, unexpectedHosts };
}

function makeDayRow(slug, at, ms) {
  return {
    slug,
    at,
    n: 1,
    down: 0,
    degraded: 0,
    timed: 1,
    sum: ms,
    min: ms,
    max: ms,
    code: 200,
    downMinutes: 0,
  };
}

async function seedDirectRollups(db, today, { fromDaysAgo = 60, toDaysAgo = 1, skipDaysAgo = new Set(), ms = 120 } = {}) {
  const stmts = [];
  for (const target of config.targets) {
    for (let d = fromDaysAgo; d >= toDaysAgo; d--) {
      if (skipDaysAgo.has(d)) continue;
      stmts.push(
        db
          .prepare("INSERT INTO rollups VALUES (?, 'day', ?, 1, 0, 0, 1, ?, ?, ?, 200, 0)")
          .bind(target.slug, today - d * DAY, ms, ms, ms),
      );
    }
  }
  for (let i = 0; i < stmts.length; i += 200) {
    await db.batch(stmts.slice(i, i + 200));
  }
}

/**
 * Lightweight D1 proxy that safely unwraps native D1PreparedStatement objects before calling rawDb.batch().
 */
function wrapD1(rawDb, hooks = {}) {
  const stmtToRaw = new WeakMap();
  const stmtToSql = new WeakMap();

  function wrapStatement(rawStmt, sql) {
    const wrapped = {
      bind(...values) {
        return wrapStatement(rawStmt.bind(...values), sql);
      },
      async first(colName) {
        if (hooks.onFirst) return hooks.onFirst(sql, () => (colName !== undefined ? rawStmt.first(colName) : rawStmt.first()));
        return colName !== undefined ? rawStmt.first(colName) : rawStmt.first();
      },
      async all() {
        if (hooks.onAll) return hooks.onAll(sql, () => rawStmt.all());
        return rawStmt.all();
      },
      async run() {
        if (hooks.onRun) return hooks.onRun(sql, () => rawStmt.run());
        return rawStmt.run();
      },
      raw(options) {
        return options !== undefined ? rawStmt.raw(options) : rawStmt.raw();
      },
    };
    stmtToRaw.set(wrapped, rawStmt);
    stmtToSql.set(wrapped, sql);
    return wrapped;
  }

  return {
    prepare(sql) {
      return wrapStatement(rawDb.prepare(sql), sql);
    },
    dump() {
      return rawDb.dump();
    },
    exec(sql) {
      return rawDb.exec(sql);
    },
    async batch(stmts) {
      const rawStmts = stmts.map((s) => stmtToRaw.get(s) ?? s);
      const sqls = stmts.map((s) => stmtToSql.get(s) ?? "");
      if (hooks.onBatch) {
        return hooks.onBatch(sqls, () => rawDb.batch(rawStmts));
      }
      return rawDb.batch(rawStmts);
    },
  };
}

function writeStalledSealWorker(tempDir) {
  const entryPath = path.join(tempDir, "f2-stalled-seal-worker.mjs");
  const source = `
import { createWorkerHandler } from ${JSON.stringify(INDEX_TS_PATH)};

let fixedClockBaseMs = null;
let fixedClockWallStart = 0;
const testClock = {
  now() {
    if (fixedClockBaseMs === null) return Date.now();
    return fixedClockBaseMs + Math.max(0, Date.now() - fixedClockWallStart);
  },
};
const prodWorker = createWorkerHandler({ clock: testClock });
const sealCommitLog = [];

function wrapDb(rawDb, request) {
  const pauseAfterScan = request.headers.get("x-test-pause-after-seal-scan") === "1";
  const trackSeals = pauseAfterScan || request.headers.get("x-test-track-seals") === "1";
  if (!trackSeals) return rawDb;

  const stmtToRaw = new WeakMap();
  const stmtToSql = new WeakMap();
  let pausedOnce = false;

  function wrapStmt(rawStmt, sql) {
    const wrapped = {
      bind(...values) {
        return wrapStmt(rawStmt.bind(...values), sql);
      },
      first(col) {
        return col !== undefined ? rawStmt.first(col) : rawStmt.first();
      },
      async all() {
        const res = await rawStmt.all();
        if (pauseAfterScan && !pausedOnce && sql.includes("FROM rollups") && sql.includes("at<?")) {
          pausedOnce = true;
          const bRes = await fetch("https://barrier.test/pause?kind=after-seal-scan");
          await bRes.body?.cancel().catch(() => {});
        }
        return res;
      },
      async run() {
        const out = await rawStmt.run();
        if (/INSERT\\s+(?:OR\\s+REPLACE\\s+)?INTO\\s+sealed_periods/i.test(sql)) {
          sealCommitLog.push({ sql, changes: out?.meta?.changes ?? 0 });
        }
        return out;
      },
      raw(opts) {
        return opts !== undefined ? rawStmt.raw(opts) : rawStmt.raw();
      },
    };
    stmtToRaw.set(wrapped, rawStmt);
    stmtToSql.set(wrapped, sql);
    return wrapped;
  }

  return {
    prepare(sql) {
      return wrapStmt(rawDb.prepare(sql), sql);
    },
    dump() {
      return rawDb.dump();
    },
    exec(sql) {
      return rawDb.exec(sql);
    },
    async batch(stmts) {
      const rawStmts = stmts.map((s) => stmtToRaw.get(s) ?? s);
      const sqls = stmts.map((s) => stmtToSql.get(s) ?? "");
      const res = await rawDb.batch(rawStmts);
      for (let i = 0; i < sqls.length; i++) {
        if (/INSERT\\s+(?:OR\\s+REPLACE\\s+)?INTO\\s+sealed_periods/i.test(sqls[i])) {
          sealCommitLog.push({ sql: sqls[i], changes: res[i]?.meta?.changes ?? 0 });
        }
      }
      if (pauseAfterScan && !pausedOnce && sqls.some((s) => s.includes("FROM rollups") && s.includes("at<?"))) {
        pausedOnce = true;
        const bRes = await fetch("https://barrier.test/pause?kind=after-seal-scan");
        await bRes.body?.cancel().catch(() => {});
      }
      return res;
    },
  };
}

export default {
  async scheduled(controller, env, ctx) {
    return prodWorker.scheduled(controller, env, ctx);
  },
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/__test/set-clock") {
      const raw = url.searchParams.get("now");
      if (!raw || raw === "real") {
        fixedClockBaseMs = null;
      } else {
        const parsed = Number(raw);
        if (Number.isFinite(parsed)) {
          fixedClockBaseMs = parsed;
          fixedClockWallStart = Date.now();
        }
      }
      return Response.json({ ok: true, now: testClock.now() });
    }
    if (url.pathname === "/__test/seal-commit-log") {
      return Response.json({ log: [...sealCommitLog] });
    }
    if (url.pathname === "/__test/seal-commit-reset") {
      sealCommitLog.length = 0;
      return Response.json({ ok: true });
    }
    const db = wrapDb(env.DB, request);
    const wrappedEnv = db === env.DB ? env : { ...env, DB: db };
    return prodWorker.fetch(request, wrappedEnv, ctx);
  },
};
`;
  fs.writeFileSync(entryPath, source, "utf8");
  return entryPath;
}

// ============================================================================
// F2.1a: Main path (conditional-first on primary + cross-isolate secondary warm)
// ============================================================================
test("F2.1a: backfill outside 30d (today-35d) converges warm cache, If-None-Match 200->304, cross-isolate old ETag, and month revision without mutating live checks", async (t) => {
  const outbound = createStrictOutbound();
  const { mf, db, worker, secondaryWorker } = await startWorker({
    entryPoint: FAULT_WORKER_ENTRY,
    secondaryIsolate: true,
    seedHistory: false,
    outboundService: outbound.handler,
  });
  t.after(async () => {
    await mf.dispose();
    assert.deepEqual(outbound.unexpectedHosts, []);
  });

  const today = Date.UTC(2026, 11, 29);
  const slot = today + 12 * 3600_000;
  await seedDirectRollups(db, today, { fromDaysAgo: 60, toDaysAgo: 1, skipDaysAgo: new Set([35]), ms: 120 });

  await worker.fetch(`http://localhost/__test/set-clock?now=${slot + 10_000}`);
  await secondaryWorker.fetch(`http://localhost/__test/set-clock?now=${slot + 10_000}`);
  assert.equal((await worker.scheduled({ scheduledTime: slot, cron: "*/5 * * * *" })).outcome, "ok");

  const allUrl = "http://localhost/api/overview?range=all";
  const monthUrl = "http://localhost/api/overview?range=month";

  // Warm BOTH primary and secondary isolates before backfill
  const before = await worker.fetch(allUrl);
  assert.equal(before.status, 200);
  const oldTag = before.headers.get("etag");
  assert.ok(oldTag);
  const a = await before.json();
  assert.equal(a.publishedSlot, slot);
  assert.equal(a.revision, 1);
  assert.equal(a.services[0].metric.avgMs, 120);

  const secWarmBefore = await secondaryWorker.fetch(allUrl);
  assert.equal(secWarmBefore.status, 200);
  assert.equal(secWarmBefore.headers.get("etag"), oldTag);
  assert.equal((await secWarmBefore.json()).services[0].metric.avgMs, 120);

  const monthBeforeRes = await worker.fetch(monthUrl);
  const oldMonthTag = monthBeforeRes.headers.get("etag");
  const monthBefore = await monthBeforeRes.json();
  assert.equal(monthBefore.revision, 1);
  assert.equal(monthBefore.services[0].metric.avgMs, 120);

  const checksCountBefore = await db.prepare("SELECT count(*) FROM checks").first("count(*)");
  const incidentsCountBefore = await db.prepare("SELECT count(*) FROM incidents").first("count(*)");
  const pubBefore = await db.prepare("SELECT cutoff_ms, last_check_at FROM published_state WHERE id=1").first();

  // Execute real historical backfill (NO manual revision bump, NO slot change, NO cache-evict, NO restart!)
  const inserted = await seedHistoricalRollups(db, {
    cutoverDayMs: today,
    history: [makeDayRow(config.targets[0].slug, today - 35 * DAY, 900)],
  });
  assert.equal(inserted, 1);

  // Test A (conditional-first on primary): If-None-Match: oldTag -> 200, newTag !== oldTag, rev+1, 133ms
  const changed = await worker.fetch(allUrl, { headers: { "If-None-Match": oldTag } });
  assert.equal(changed.status, 200);
  const newTag = changed.headers.get("etag");
  assert.ok(newTag && newTag !== oldTag);
  const b = await changed.json();
  assert.equal(b.publishedSlot, a.publishedSlot);
  assert.equal(b.revision, a.revision + 1);
  assert.equal(b.services[0].metric.avgMs, 133);

  const warm = await worker.fetch(allUrl);
  assert.equal(warm.status, 200);
  assert.equal(warm.headers.get("etag"), newTag);
  assert.deepEqual(await warm.json(), b);

  const hit = await worker.fetch(allUrl, { headers: { "If-None-Match": newTag } });
  assert.equal(hit.status, 304);
  assert.equal((await hit.arrayBuffer()).byteLength, 0);

  // Cross-isolate secondary isolate (still holding old (S,1) headCache & Edge Cache):
  // unconditional warm immediately returns 200, newTag, 133ms; cross-isolate oldTag also returns 200 & newTag!
  const secUncond = await secondaryWorker.fetch(allUrl);
  assert.equal(secUncond.status, 200);
  assert.equal(secUncond.headers.get("etag"), newTag);
  const secBody = await secUncond.json();
  assert.equal(secBody.publishedSlot, a.publishedSlot);
  assert.equal(secBody.revision, a.revision + 1);
  assert.equal(secBody.services[0].metric.avgMs, 133);

  const secOldTag = await secondaryWorker.fetch(allUrl, { headers: { "If-None-Match": oldTag } });
  assert.equal(secOldTag.status, 200);
  assert.equal(secOldTag.headers.get("etag"), newTag);
  assert.equal((await secOldTag.json()).services[0].metric.avgMs, 133);

  const sec304 = await secondaryWorker.fetch(allUrl, { headers: { "If-None-Match": newTag } });
  assert.equal(sec304.status, 304);
  assert.equal((await sec304.arrayBuffer()).byteLength, 0);

  // Month overview also publishes revision = a.revision + 1, with unchanged 30d metrics (today-35d is outside 30d)
  // AND unchanged lastCheckAt, cutoff_ms, checks count, and incidents!
  const monthAfterRes = await secondaryWorker.fetch(monthUrl, { headers: { "If-None-Match": oldMonthTag } });
  assert.equal(monthAfterRes.status, 200);
  const newMonthTag = monthAfterRes.headers.get("etag");
  assert.ok(newMonthTag && newMonthTag !== oldMonthTag);
  const monthAfter = await monthAfterRes.json();
  assert.equal(monthAfter.publishedSlot, a.publishedSlot);
  assert.equal(monthAfter.revision, a.revision + 1);
  assert.equal(monthAfter.lastCheckAt, monthBefore.lastCheckAt);
  assert.equal(monthAfter.services[0].metric.avgMs, 120);
  assert.deepEqual(monthAfter.services[0].metric, monthBefore.services[0].metric);
  assert.deepEqual(monthAfter.openIncidents, monthBefore.openIncidents);

  const pubAfter = await db.prepare("SELECT cutoff_ms, last_check_at FROM published_state WHERE id=1").first();
  assert.equal(pubAfter.cutoff_ms, pubBefore.cutoff_ms);
  assert.equal(pubAfter.last_check_at, pubBefore.last_check_at);
  assert.equal(await db.prepare("SELECT count(*) FROM checks").first("count(*)"), checksCountBefore);
  assert.equal(await db.prepare("SELECT count(*) FROM incidents").first("count(*)"), incidentsCountBefore);
});

// ============================================================================
// F2.1b: Independent isolate unconditional-warm-first order (no prior conditional request!)
// ============================================================================
test("F2.1b: unconditional warm read FIRST on secondary isolate immediately observes 133ms & newTag without prior conditional request", async (t) => {
  const outbound = createStrictOutbound();
  const { mf, db, worker, secondaryWorker } = await startWorker({
    entryPoint: FAULT_WORKER_ENTRY,
    secondaryIsolate: true,
    seedHistory: false,
    outboundService: outbound.handler,
  });
  t.after(async () => {
    await mf.dispose();
    assert.deepEqual(outbound.unexpectedHosts, []);
  });

  const today = Date.UTC(2026, 11, 29);
  const slot = today + 12 * 3600_000;
  await seedDirectRollups(db, today, { fromDaysAgo: 60, toDaysAgo: 1, skipDaysAgo: new Set([35]), ms: 120 });

  await worker.fetch(`http://localhost/__test/set-clock?now=${slot + 10_000}`);
  await secondaryWorker.fetch(`http://localhost/__test/set-clock?now=${slot + 10_000}`);
  assert.equal((await worker.scheduled({ scheduledTime: slot, cron: "*/5 * * * *" })).outcome, "ok");

  const allUrl = "http://localhost/api/overview?range=all";
  const monthUrl = "http://localhost/api/overview?range=month";

  // Warm both isolates on all & month
  const warmPrimary = await worker.fetch(allUrl);
  const oldTag = warmPrimary.headers.get("etag");
  const a = await warmPrimary.json();
  assert.equal(a.services[0].metric.avgMs, 120);

  const warmSecondary = await secondaryWorker.fetch(allUrl);
  assert.equal(warmSecondary.headers.get("etag"), oldTag);
  assert.equal((await warmSecondary.json()).services[0].metric.avgMs, 120);
  await secondaryWorker.fetch(monthUrl);

  const inserted = await seedHistoricalRollups(db, {
    cutoverDayMs: today,
    history: [makeDayRow(config.targets[0].slug, today - 35 * DAY, 900)],
  });
  assert.equal(inserted, 1);

  // VERY FIRST request after backfill is UNCONDITIONAL on secondary isolate!
  const firstUncond = await secondaryWorker.fetch(allUrl);
  assert.equal(firstUncond.status, 200);
  const newTag = firstUncond.headers.get("etag");
  assert.ok(newTag && newTag !== oldTag);
  const b = await firstUncond.json();
  assert.equal(b.publishedSlot, a.publishedSlot);
  assert.equal(b.revision, a.revision + 1);
  assert.equal(b.services[0].metric.avgMs, 133);

  // Unconditional month read on secondary isolate also sees rev+1 & unchanged 30d metrics
  const monthUncond = await secondaryWorker.fetch(monthUrl);
  assert.equal(monthUncond.status, 200);
  const mBody = await monthUncond.json();
  assert.equal(mBody.revision, a.revision + 1);
  assert.equal(mBody.services[0].metric.avgMs, 120);

  // Cross-isolate conditional request with oldTag on primary -> 200 + newTag + 133ms, then 304
  const primaryCond = await worker.fetch(allUrl, { headers: { "If-None-Match": oldTag } });
  assert.equal(primaryCond.status, 200);
  assert.equal(primaryCond.headers.get("etag"), newTag);
  assert.deepEqual(await primaryCond.json(), b);

  const primary304 = await worker.fetch(allUrl, { headers: { "If-None-Match": newTag } });
  assert.equal(primary304.status, 304);
  assert.equal((await primary304.arrayBuffer()).byteLength, 0);
});

// ============================================================================
// F2.2: Backfill inside 30d (today - 5d) recomputes month overview, V2 status, V3/V2 detail
// ============================================================================
test("F2.2: backfill inside 30d (today-5d) updates overview:month row & JSON, /api/status, V3 detail, and V2 detail consistently at R+1", async (t) => {
  const outbound = createStrictOutbound();
  const { mf, db, worker } = await startWorker({
    entryPoint: FAULT_WORKER_ENTRY,
    seedHistory: false,
    outboundService: outbound.handler,
  });
  t.after(async () => {
    await mf.dispose();
    assert.deepEqual(outbound.unexpectedHosts, []);
  });

  const today = Date.UTC(2026, 11, 29);
  const slot = today + 12 * 3600_000;
  const slug = config.targets[0].slug;
  const gapDay = today - 5 * DAY;
  await seedDirectRollups(db, today, { fromDaysAgo: 60, toDaysAgo: 1, skipDaysAgo: new Set([5]), ms: 120 });

  await worker.fetch(`http://localhost/__test/set-clock?now=${slot + 10_000}`);
  assert.equal((await worker.scheduled({ scheduledTime: slot, cron: "*/5 * * * *" })).outcome, "ok");

  // Warm all 4 routes before backfill
  const [ovPreRes, stPreRes, v3PreRes, v2PreRes] = await Promise.all([
    worker.fetch("http://localhost/api/overview?range=month"),
    worker.fetch("http://localhost/api/status"),
    worker.fetch(`http://localhost/api/v3/services/${slug}?range=month`),
    worker.fetch(`http://localhost/api/services/${slug}?range=month`),
  ]);
  const oldOvTag = ovPreRes.headers.get("etag");
  const ovPre = await ovPreRes.json();
  assert.equal(ovPre.revision, 1);
  assert.equal(ovPre.services[0].metric.avgMs, 120);
  // Month bucket index 24 corresponds to today - 5d (start = today - 29d)
  assert.equal(ovPre.axes[ovPre.services[0].axisIndex][24][0], gapDay);
  assert.equal(ovPre.services[0].buckets[24][0], "gap");
  assert.equal(ovPre.services[0].buckets[24][3], null);
  assert.equal((await stPreRes.json()).revision, 1);
  assert.equal((await v3PreRes.json()).revision, 1);
  assert.equal((await v2PreRes.json()).revision, 1);

  // Backfill today - 5d @ 900ms
  const bf = await applyHistoricalBackfill(db, {
    cutoverDayMs: today,
    history: [makeDayRow(slug, gapDay, 900)],
  });
  assert.equal(bf.mode, "atomic-revision-publish");
  assert.equal(bf.inserted, 1);
  assert.equal(bf.publishedSlot, slot);
  assert.equal(bf.publishedRevision, 2);

  // Reconcile DB published_views['overview:month'] row column AND JSON payload
  const pvRow = await db
    .prepare("SELECT slot, revision, payload FROM published_views WHERE view_key='overview:month'")
    .first();
  assert.equal(pvRow.slot, slot);
  assert.equal(pvRow.revision, 2);
  const pvJson = JSON.parse(pvRow.payload);
  assert.equal(pvJson.publishedSlot, slot);
  assert.equal(pvJson.revision, 2);
  // 28 days @ 120ms + 1 day @ 900ms -> round((28*120 + 900)/29) = 147ms
  assert.equal(pvJson.services[0].metric.avgMs, 147);
  assert.equal(pvJson.services[0].buckets[24][0], "up");
  assert.equal(pvJson.services[0].buckets[24][3], 900);
  assert.equal(pvJson.services[0].buckets[24][6], 1);

  // All HTTP views converge to revision 2 & updated 147ms / 900ms bucket without cache-evict!
  const [ovPostRes, stPostRes, v3PostRes, v2PostRes] = await Promise.all([
    worker.fetch("http://localhost/api/overview?range=month", { headers: { "If-None-Match": oldOvTag } }),
    worker.fetch("http://localhost/api/status"),
    worker.fetch(`http://localhost/api/v3/services/${slug}?range=month`),
    worker.fetch(`http://localhost/api/services/${slug}?range=month`),
  ]);
  assert.equal(ovPostRes.status, 200);
  assert.notEqual(ovPostRes.headers.get("etag"), oldOvTag);
  const [ovPost, stPost, v3Post, v2Post] = await Promise.all([
    ovPostRes.json(),
    stPostRes.json(),
    v3PostRes.json(),
    v2PostRes.json(),
  ]);

  assert.equal(ovPost.publishedSlot, slot);
  assert.equal(ovPost.revision, 2);
  assert.equal(ovPost.services[0].metric.avgMs, 147);
  assert.equal(ovPost.services[0].buckets[24][0], "up");
  assert.equal(ovPost.services[0].buckets[24][3], 900);

  assert.equal(stPost.publishedSlot, slot);
  assert.equal(stPost.revision, 2);
  assert.equal(stPost.services[0].metrics.month.avgMs, 147);
  assert.equal(stPost.services[0].metrics.all.avgMs, 133);
  assert.equal(stPost.services[0].timelines.month[24].status, "up");
  assert.equal(stPost.services[0].timelines.month[24].avgMs, 900);

  assert.equal(v3Post.publishedSlot, slot);
  assert.equal(v3Post.revision, 2);
  assert.equal(v3Post.metric.avgMs, 147);
  assert.equal(v3Post.timeline[24].status, "up");
  assert.equal(v3Post.timeline[24].avgMs, 900);
  assert.equal(v3Post.timeline[24].startAt, new Date(gapDay).toISOString());

  assert.equal(v2Post.publishedSlot, slot);
  assert.equal(v2Post.revision, 2);
  assert.equal(v2Post.service.metrics.month.avgMs, 147);
  assert.equal(v2Post.service.metrics.all.avgMs, 133);
  assert.equal(v2Post.service.timelines.month[24].status, "up");
  assert.equal(v2Post.service.timelines.month[24].avgMs, 900);
});

// ============================================================================
// F2.3: Backfill earlier than firstDay updates meta.firstDay, startTime, and all bucket span
// ============================================================================
test("F2.3: backfill earlier than firstDay (today-120d vs today-60d) updates meta.firstDay, startTime, and all bucket span", async (t) => {
  const outbound = createStrictOutbound();
  const { mf, db, worker } = await startWorker({
    entryPoint: FAULT_WORKER_ENTRY,
    seedHistory: false,
    outboundService: outbound.handler,
  });
  t.after(async () => {
    await mf.dispose();
    assert.deepEqual(outbound.unexpectedHosts, []);
  });

  const today = Date.UTC(2026, 11, 29);
  const slot = today + 12 * 3600_000;
  const slug = config.targets[0].slug;
  const oldFirstDay = today - 60 * DAY;
  const earlierDay = today - 120 * DAY;

  await seedDirectRollups(db, today, { fromDaysAgo: 60, toDaysAgo: 1, ms: 120 });
  await worker.fetch(`http://localhost/__test/set-clock?now=${slot + 10_000}`);
  assert.equal((await worker.scheduled({ scheduledTime: slot, cron: "*/5 * * * *" })).outcome, "ok");

  // Warm overview(all) & overview(month) before backfill (also seeds sealed_periods for all)
  const preAll = await (await worker.fetch("http://localhost/api/overview?range=all")).json();
  assert.equal(preAll.services[0].startTime, new Date(oldFirstDay).toISOString());
  assert.equal(preAll.axes[preAll.services[0].axisIndex][0][0], oldFirstDay);
  assert.equal(preAll.services[0].metric.avgMs, 120);

  const bf = await applyHistoricalBackfill(db, {
    cutoverDayMs: today,
    history: [makeDayRow(slug, earlierDay, 900)],
  });
  assert.equal(bf.mode, "atomic-revision-publish");
  assert.equal(bf.publishedRevision, 2);

  // Verify meta_json.services[slug].firstDay updated cleanly
  const meta = JSON.parse(await db.prepare("SELECT meta_json FROM published_state WHERE id=1").first("meta_json"));
  assert.equal(meta.services[slug].firstDay, earlierDay);

  const [postMonth, postAll] = await Promise.all([
    worker.fetch("http://localhost/api/overview?range=month").then((r) => r.json()),
    worker.fetch("http://localhost/api/overview?range=all").then((r) => r.json()),
  ]);
  assert.equal(postMonth.revision, 2);
  assert.equal(postMonth.services[0].startTime, new Date(earlierDay).toISOString());

  assert.equal(postAll.revision, 2);
  assert.equal(postAll.services[0].startTime, new Date(earlierDay).toISOString());
  const svcAllAxis = postAll.axes[postAll.services[0].axisIndex];
  assert.equal(svcAllAxis[0][0], earlierDay, "all-range axis must start at newly backfilled earlier firstDay");
  // spanDays = 121 -> stepDays = ceil(121/30) = 5 -> count = ceil(121/5) = 25 buckets
  assert.equal(svcAllAxis[0][1] - svcAllAxis[0][0], 5 * DAY);
  assert.equal(postAll.services[0].buckets.length, 25);
  // 60 days @ 120ms + 1 day @ 900ms -> round((60*120 + 900)/61) = 133ms
  assert.equal(postAll.services[0].metric.avgMs, 133);
  assert.equal(postAll.services[0].metric.maxMs, 900);
});

// ============================================================================
// F2.4: Duplicate / no-op backfill does NOT bump revision, epoch, or invalidate warm ETag
// ============================================================================
test("F2.4: duplicate/no-op backfill returns inserted=0 and preserves revision, history_epoch, and warm ETag 304", async (t) => {
  const outbound = createStrictOutbound();
  const { mf, db, worker } = await startWorker({
    entryPoint: FAULT_WORKER_ENTRY,
    seedHistory: false,
    outboundService: outbound.handler,
  });
  t.after(async () => {
    await mf.dispose();
    assert.deepEqual(outbound.unexpectedHosts, []);
  });

  const today = Date.UTC(2026, 11, 29);
  const slot = today + 12 * 3600_000;
  const dupRow = makeDayRow(config.targets[0].slug, today - 35 * DAY, 900);
  await seedDirectRollups(db, today, { fromDaysAgo: 60, toDaysAgo: 1, skipDaysAgo: new Set([35]), ms: 120 });

  await worker.fetch(`http://localhost/__test/set-clock?now=${slot + 10_000}`);
  assert.equal((await worker.scheduled({ scheduledTime: slot, cron: "*/5 * * * *" })).outcome, "ok");

  // First backfill inserts 1 row -> rev=2, epoch=1
  const first = await applyHistoricalBackfill(db, { cutoverDayMs: today, history: [dupRow] });
  assert.equal(first.inserted, 1);
  assert.equal(first.publishedRevision, 2);

  // Capture warm ETags and DB state at rev=2
  const allWarm = await worker.fetch("http://localhost/api/overview?range=all");
  const allTag = allWarm.headers.get("etag");
  const monthWarm = await worker.fetch("http://localhost/api/overview?range=month");
  const monthTag = monthWarm.headers.get("etag");
  const pubPre = await db.prepare("SELECT revision, generated_at FROM published_state WHERE id=1").first();
  const epochPre = await db.prepare("SELECT value_int FROM maintenance_state WHERE key='history_epoch'").first("value_int");

  // Duplicate backfill with identical row -> must be strict no-op!
  const dupRes = await applyHistoricalBackfill(db, { cutoverDayMs: today, history: [dupRow] });
  assert.equal(dupRes.mode, "noop");
  assert.equal(dupRes.inserted, 0);
  assert.equal(dupRes.segmentsCommitted, 0);
  assert.equal(dupRes.publishedRevision, pubPre.revision);
  assert.equal(dupRes.historyEpoch, epochPre);

  const dupSeedCount = await seedHistoricalRollups(db, { cutoverDayMs: today, history: [dupRow] });
  assert.equal(dupSeedCount, 0);

  const pubPost = await db.prepare("SELECT revision, generated_at FROM published_state WHERE id=1").first();
  const epochPost = await db.prepare("SELECT value_int FROM maintenance_state WHERE key='history_epoch'").first("value_int");
  assert.equal(pubPost.revision, pubPre.revision);
  assert.equal(pubPost.generated_at, pubPre.generated_at);
  assert.equal(epochPost, epochPre);

  // Warm ETags MUST still return 304 (not invalidated!)
  const all304 = await worker.fetch("http://localhost/api/overview?range=all", {
    headers: { "If-None-Match": allTag },
  });
  assert.equal(all304.status, 304);
  assert.equal((await all304.arrayBuffer()).byteLength, 0);

  const month304 = await worker.fetch("http://localhost/api/overview?range=month", {
    headers: { "If-None-Match": monthTag },
  });
  assert.equal(month304.status, 304);
  assert.equal((await month304.arrayBuffer()).byteLength, 0);
});

// ============================================================================
// F2.5: >400-row chunk boundary (450 rows across batchSize=400) + mid-segment fault & clean resume
// ============================================================================
test("F2.5: 450-row backfill with fault on segment 2 leaves segment 1 consistent at (S,R+1) and resumes remaining 50 rows at (S,R+2) with zero double counting", async (t) => {
  const outbound = createStrictOutbound();
  const { mf, db, worker } = await startWorker({
    entryPoint: FAULT_WORKER_ENTRY,
    seedHistory: false,
    outboundService: outbound.handler,
  });
  t.after(async () => {
    await mf.dispose();
    assert.deepEqual(outbound.unexpectedHosts, []);
  });

  const today = Date.UTC(2026, 11, 29);
  const slot = today + 12 * 3600_000;
  // Seed 10 existing days (d=10..1 @ 120ms) + publish today's live slot (S, rev=1)
  await seedDirectRollups(db, today, { fromDaysAgo: 10, toDaysAgo: 1, ms: 120 });
  await worker.fetch(`http://localhost/__test/set-clock?now=${slot + 10_000}`);
  assert.equal((await worker.scheduled({ scheduledTime: slot, cron: "*/5 * * * *" })).outcome, "ok");

  const baseDayRollups = await db.prepare("SELECT count(*) FROM rollups WHERE unit='day'").first("count(*)");
  assert.equal(baseDayRollups, 10 * 9 + 9);

  // Build 450 new rows: 50 historic days (d=60..11) x 9 services @ 240ms
  const rows450 = [];
  for (let d = 60; d >= 11; d--) {
    for (const target of config.targets) {
      rows450.push(makeDayRow(target.slug, today - d * DAY, 240));
    }
  }
  assert.equal(rows450.length, 450);

  // Inject hard fault on segment 2 commit batch
  let commitBatchCalls = 0;
  const faultyDb = wrapD1(db, {
    async onBatch(sqls, proceed) {
      const isBackfillCommit =
        sqls[0]?.includes("INSERT INTO published_state") && sqls[1]?.includes("INSERT INTO rollups");
      if (isBackfillCommit) {
        commitBatchCalls++;
        if (commitBatchCalls === 2) {
          throw new Error("Simulated segment-2 commit fault");
        }
      }
      return proceed();
    },
  });

  await assert.rejects(
    () => applyHistoricalBackfill(faultyDb, { cutoverDayMs: today, batchSize: 400, history: rows450 }),
    /Simulated segment-2 commit fault/,
  );

  // Segment 1 (400 rows) MUST be cleanly committed at self-consistent (S, rev=2, epoch=1)
  assert.equal(await db.prepare("SELECT count(*) FROM rollups WHERE unit='day'").first("count(*)"), baseDayRollups + 400);
  const pubSeg1 = await db.prepare("SELECT slot, revision, meta_json FROM published_state WHERE id=1").first();
  assert.equal(pubSeg1.slot, slot);
  assert.equal(pubSeg1.revision, 2);
  const metaSeg1 = JSON.parse(pubSeg1.meta_json);
  for (const target of config.targets) {
    assert.equal(metaSeg1.services[target.slug].firstDay, today - 60 * DAY);
  }
  const pvSeg1 = await db
    .prepare("SELECT slot, revision, payload FROM published_views WHERE view_key='overview:month'")
    .first();
  assert.equal(pvSeg1.slot, slot);
  assert.equal(pvSeg1.revision, 2);
  assert.equal(JSON.parse(pvSeg1.payload).revision, 2);
  assert.equal(
    await db.prepare("SELECT value_int FROM maintenance_state WHERE key='history_epoch'").first("value_int"),
    1,
  );

  // HTTP views serve consistent segment-1 revision 2
  const [ovMonthSeg1, ovAllSeg1] = await Promise.all([
    worker.fetch("http://localhost/api/overview?range=month").then((r) => r.json()),
    worker.fetch("http://localhost/api/overview?range=all").then((r) => r.json()),
  ]);
  assert.equal(ovMonthSeg1.publishedSlot, slot);
  assert.equal(ovMonthSeg1.revision, 2);
  assert.equal(ovAllSeg1.publishedSlot, slot);
  assert.equal(ovAllSeg1.revision, 2);

  // Re-run FULL 450 rows -> resumes inserting ONLY remaining 50 rows at (S, rev=3, epoch=2) with zero double counting!
  const resumed = await applyHistoricalBackfill(db, {
    cutoverDayMs: today,
    batchSize: 400,
    history: rows450,
  });
  assert.equal(resumed.mode, "atomic-revision-publish");
  assert.equal(resumed.inserted, 50);
  assert.equal(resumed.segmentsCommitted, 1);
  assert.equal(resumed.totalSegments, 1);
  assert.equal(resumed.publishedSlot, slot);
  assert.equal(resumed.publishedRevision, 3);
  assert.equal(resumed.historyEpoch, 2);

  assert.equal(await db.prepare("SELECT count(*) FROM rollups WHERE unit='day'").first("count(*)"), baseDayRollups + 450);
  const agg = await db
    .prepare("SELECT count(*) AS cnt, sum(n) AS sumN, max(n) AS maxN FROM rollups WHERE unit='day' AND at>=? AND at<=?")
    .bind(today - 60 * DAY, today - 11 * DAY)
    .first();
  assert.equal(agg.cnt, 450);
  assert.equal(agg.sumN, 450);
  assert.equal(agg.maxN, 1);

  const [ovMonthFinal, ovAllFinal] = await Promise.all([
    worker.fetch("http://localhost/api/overview?range=month").then((r) => r.json()),
    worker.fetch("http://localhost/api/overview?range=all").then((r) => r.json()),
  ]);
  assert.equal(ovMonthFinal.revision, 3);
  assert.equal(ovAllFinal.revision, 3);
  // Month: 19 days @ 240 + 10 days @ 120 -> round(5760/29) = 199ms
  assert.equal(ovMonthFinal.services[0].metric.avgMs, 199);
  // All: 50 days @ 240 + 10 days @ 120 -> round(13200/60) = 220ms
  assert.equal(ovAllFinal.services[0].metric.avgMs, 220);

  // Third run of the exact 450 rows -> pure noop
  const third = await applyHistoricalBackfill(db, { cutoverDayMs: today, batchSize: 400, history: rows450 });
  assert.equal(third.mode, "noop");
  assert.equal(third.inserted, 0);
  assert.equal(third.publishedRevision, 3);
});

// ============================================================================
// F2.6a: Concurrent Backfill commits right before Cron Phase 4
// ============================================================================
test("F2.6a: backfill committing right before Cron Phase 4 forces Cron OCC retry without double-probing and preserves backfilled firstDay & 30d rollups", async (t) => {
  const outbound = createStrictOutbound();
  const { mf, db, worker } = await startWorker({
    entryPoint: FAULT_WORKER_ENTRY,
    seedHistory: false,
    outboundService: outbound.handler,
  });
  t.after(async () => {
    await mf.dispose();
    assert.deepEqual(outbound.unexpectedHosts, []);
  });

  const today = Date.UTC(2026, 11, 29);
  const slot0 = today + 12 * 3600_000;
  const slot1 = slot0 + SLOT;
  const earlierDay = today - 120 * DAY;
  const gapInMonth = today - 5 * DAY;

  await seedDirectRollups(db, today, { fromDaysAgo: 60, toDaysAgo: 1, skipDaysAgo: new Set([5]), ms: 120 });
  await worker.fetch(`http://localhost/__test/set-clock?now=${slot0 + 10_000}`);
  assert.equal((await worker.scheduled({ scheduledTime: slot0, cron: "*/5 * * * *" })).outcome, "ok");

  // Intercept globalThis.fetch strictly for direct in-process collect() so ZERO external requests can happen
  let probeCalls = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    if (!ALLOWED_TARGET_HOSTS.has(url.hostname)) {
      throw new Error(`Blocked unexpected direct fetch: ${url.href}`);
    }
    probeCalls++;
    const prefix = url.hostname.split(".")[0];
    const status = prefix === "radar" ? 401 : prefix === "home" ? 302 : 200;
    return new Response(null, { status });
  };

  let cronCommitAttempts = 0;
  let injectedBackfill = false;
  const racingDb = wrapD1(db, {
    async onBatch(sqls, proceed) {
      if (sqls[0]?.includes("INSERT INTO published_state")) {
        cronCommitAttempts++;
        if (!injectedBackfill) {
          injectedBackfill = true;
          const bf = await applyHistoricalBackfill(db, {
            cutoverDayMs: today,
            history: [
              makeDayRow("emby", earlierDay, 120),
              makeDayRow("emby", gapInMonth, 900),
            ],
          });
          assert.equal(bf.mode, "atomic-revision-publish");
          assert.equal(bf.publishedSlot, slot0);
          assert.equal(bf.publishedRevision, 2);
        }
      }
      return proceed();
    },
  });

  try {
    await collect(racingDb, slot1, undefined, { now: () => slot1 + 10_000 });
  } finally {
    globalThis.fetch = origFetch;
  }

  assert.equal(cronCommitAttempts, 2, "Cron must detect backfill revision/epoch bump and retry Phase 4");
  assert.equal(probeCalls, 9, "Cron OCC retry MUST NOT double-probe targets");
  assert.equal(await db.prepare("SELECT count(*) FROM checks").first("count(*)"), 18);

  const pubAfter = await db.prepare("SELECT slot, revision, meta_json FROM published_state WHERE id=1").first();
  assert.equal(pubAfter.slot, slot1);
  assert.equal(pubAfter.revision, 1);
  const metaAfter = JSON.parse(pubAfter.meta_json);
  assert.equal(metaAfter.services.emby.firstDay, earlierDay, "Cron next slot must preserve backfilled earlier firstDay");

  const ovMonth = await worker.fetch("http://localhost/api/overview?range=month").then((r) => r.json());
  assert.equal(ovMonth.publishedSlot, slot1);
  const emby = ovMonth.services.find((s) => s.slug === "emby");
  assert.equal(emby.startTime, new Date(earlierDay).toISOString());
  assert.equal(emby.metric.avgMs, 147, "Cron next slot must preserve backfilled 30d rollup");
  assert.equal(emby.buckets[24][0], "up");
  assert.equal(emby.buckets[24][3], 900);
});

// ============================================================================
// F2.6b: Concurrent Cron commits right before Backfill commits -> Backfill retries on new slot
// ============================================================================
test("F2.6b: Cron committing next slot before backfill commit makes backfill retry cleanly onto new slot (S2, rev=2)", async (t) => {
  const outbound = createStrictOutbound();
  const { mf, db, worker } = await startWorker({
    entryPoint: FAULT_WORKER_ENTRY,
    seedHistory: false,
    outboundService: outbound.handler,
  });
  t.after(async () => {
    await mf.dispose();
    assert.deepEqual(outbound.unexpectedHosts, []);
  });

  const today = Date.UTC(2026, 11, 29);
  const slot0 = today + 12 * 3600_000;
  const slot1 = slot0 + SLOT;
  const gapInMonth = today - 5 * DAY;

  await seedDirectRollups(db, today, { fromDaysAgo: 60, toDaysAgo: 1, skipDaysAgo: new Set([5]), ms: 120 });
  await worker.fetch(`http://localhost/__test/set-clock?now=${slot0 + 10_000}`);
  assert.equal((await worker.scheduled({ scheduledTime: slot0, cron: "*/5 * * * *" })).outcome, "ok");

  let backfillCommitAttempts = 0;
  let injectedCron = false;
  const racingBackfillDb = wrapD1(db, {
    async onBatch(sqls, proceed) {
      if (sqls[0]?.includes("INSERT INTO published_state") && sqls[1]?.includes("INSERT INTO rollups")) {
        backfillCommitAttempts++;
        if (!injectedCron) {
          injectedCron = true;
          await worker.fetch(`http://localhost/__test/set-clock?now=${slot1 + 10_000}`);
          assert.equal((await worker.scheduled({ scheduledTime: slot1, cron: "*/5 * * * *" })).outcome, "ok");
        }
      }
      return proceed();
    },
  });

  const bf = await applyHistoricalBackfill(racingBackfillDb, {
    cutoverDayMs: today,
    history: [makeDayRow("emby", gapInMonth, 900)],
  });

  assert.equal(backfillCommitAttempts, 2, "backfill must hit OCC guard once and retry on slot1");
  assert.equal(bf.mode, "atomic-revision-publish");
  assert.equal(bf.inserted, 1);
  assert.equal(bf.publishedSlot, slot1);
  assert.equal(bf.publishedRevision, 2);

  const ovMonth = await worker.fetch("http://localhost/api/overview?range=month").then((r) => r.json());
  assert.equal(ovMonth.publishedSlot, slot1);
  assert.equal(ovMonth.revision, 2);
  const emby = ovMonth.services.find((s) => s.slug === "emby");
  assert.equal(emby.metric.avgMs, 147);
  assert.equal(emby.buckets[24][0], "up");
  assert.equal(emby.buckets[24][3], 900);
});

// ============================================================================
// F2.6c: Stalled seal builder vs backfill -> stale epoch=0 commit gets changes=0, never poisons sealed_periods
// ============================================================================
test("F2.6c: stalled seal builder scanning rollups at epoch=0 gets changes=0 after backfill commits epoch=1; sealed_periods never poisoned", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "status-f2-seal-"));
  t.after(() => {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // ignore Windows handle release lag
    }
  });
  const entryPoint = writeStalledSealWorker(tempDir);

  const scanEntered = deferred();
  const scanRelease = deferred();
  const safetyTimer = setTimeout(() => {
    scanEntered.reject(new Error("Timed out waiting for seal scan barrier"));
    scanRelease.resolve();
  }, 5_000);
  t.after(() => clearTimeout(safetyTimer));

  const outbound = createStrictOutbound({
    async onBarrier(req) {
      const url = new URL(req.url);
      if (url.searchParams.get("kind") === "after-seal-scan") {
        scanEntered.resolve();
        await scanRelease.promise;
        return new Response("go", { status: 200 });
      }
      return new Response("ok", { status: 200 });
    },
  });

  const { mf, db, worker } = await startWorker({
    entryPoint,
    seedHistory: false,
    outboundService: outbound.handler,
  });
  t.after(async () => {
    await mf.dispose();
    assert.deepEqual(outbound.unexpectedHosts, []);
  });

  const today = Date.UTC(2026, 11, 29);
  const slot = today + 12 * 3600_000;
  await seedDirectRollups(db, today, { fromDaysAgo: 60, toDaysAgo: 1, skipDaysAgo: new Set([35]), ms: 120 });
  await worker.fetch(`http://localhost/__test/set-clock?now=${slot + 10_000}`);
  assert.equal((await worker.scheduled({ scheduledTime: slot, cron: "*/5 * * * *" })).outcome, "ok");
  assert.equal(await db.prepare("SELECT count(*) FROM sealed_periods").first("count(*)"), 0);

  // Start cold overview?range=all which scans rollups at epoch=0 and pauses BEFORE committing sealed_periods
  await worker.fetch("http://localhost/__test/seal-commit-reset");
  const stalledReq = worker.fetch("http://localhost/api/overview?range=all", {
    headers: { "x-test-pause-after-seal-scan": "1" },
  });

  await scanEntered.promise;

  // While seal builder is paused with epoch=0 scan data, backfill commits (S, rev=2, epoch=1)!
  const bf = await applyHistoricalBackfill(db, {
    cutoverDayMs: today,
    history: [makeDayRow(config.targets[0].slug, today - 35 * DAY, 900)],
  });
  assert.equal(bf.mode, "atomic-revision-publish");
  assert.equal(bf.publishedSlot, slot);
  assert.equal(bf.publishedRevision, 2);
  assert.equal(bf.historyEpoch, 1);

  // Release stalled builder
  scanRelease.resolve();
  const stalledRes = await stalledReq;

  const commitLog = (await worker.fetch("http://localhost/__test/seal-commit-log").then((r) => r.json())).log;
  assert.ok(commitLog.length >= 1, "expected stalled builder to attempt conditional sealed_periods commit");
  assert.equal(
    commitLog[0].changes,
    0,
    "stale epoch=0 sealed_periods commit MUST be rejected with changes=0 after backfill bumped epoch to 1",
  );

  // Verify stalled response NEVER mixed rev=1 with 133ms or rev=2 with 120ms
  if (stalledRes.status === 200) {
    const body = await stalledRes.json();
    if (body.revision === 1) {
      assert.equal(body.services[0].metric.avgMs, 120);
    } else {
      assert.equal(body.revision, 2);
      assert.equal(body.services[0].metric.avgMs, 133);
    }
  } else {
    assert.equal(stalledRes.status, 503);
    assert.equal(stalledRes.headers.get("cache-control"), "no-store");
  }

  // Verify sealed_periods was NEVER poisoned with epoch=0
  const sealedMid = await db
    .prepare("SELECT payload FROM sealed_periods WHERE period_key='all' AND utc_day=?")
    .bind(today)
    .first("payload");
  if (sealedMid) {
    assert.equal(JSON.parse(sealedMid).epoch, 1, "sealed_periods must never hold stale epoch=0 row");
  }

  // Subsequent clean read builds/serves clean epoch=1 seal with 133ms!
  const cleanRes = await worker.fetch("http://localhost/api/overview?range=all");
  assert.equal(cleanRes.status, 200);
  const cleanBody = await cleanRes.json();
  assert.equal(cleanBody.publishedSlot, slot);
  assert.equal(cleanBody.revision, 2);
  assert.equal(cleanBody.services[0].metric.avgMs, 133);

  const sealedFinal = JSON.parse(
    await db
      .prepare("SELECT payload FROM sealed_periods WHERE period_key='all' AND utc_day=?")
      .bind(today)
      .first("payload"),
  );
  assert.equal(sealedFinal.epoch, 1);
});

// ============================================================================
// F2.6d: Two concurrent importers submitting overlapping rows
// ============================================================================
test("F2.6d: two concurrent importers with identical and partially overlapping rows resolve cleanly with no corruption or empty revision bumps", async (t) => {
  const outbound = createStrictOutbound();
  const { mf, db, worker } = await startWorker({
    entryPoint: FAULT_WORKER_ENTRY,
    seedHistory: false,
    outboundService: outbound.handler,
  });
  t.after(async () => {
    await mf.dispose();
    assert.deepEqual(outbound.unexpectedHosts, []);
  });

  const today = Date.UTC(2026, 11, 29);
  const slot = today + 12 * 3600_000;
  const slug = config.targets[0].slug;
  await seedDirectRollups(db, today, {
    fromDaysAgo: 60,
    toDaysAgo: 1,
    skipDaysAgo: new Set([35, 40, 45, 50]),
    ms: 120,
  });
  await worker.fetch(`http://localhost/__test/set-clock?now=${slot + 10_000}`);
  assert.equal((await worker.scheduled({ scheduledTime: slot, cron: "*/5 * * * *" })).outcome, "ok");

  // Case 1: Two concurrent importers submit the EXACT same row (today - 35d @ 900ms), synchronized at Phase 3 commit!
  {
    let arrived = 0;
    const gate = deferred();
    const timer1 = setTimeout(() => gate.resolve(), 5_000);
    t.after(() => clearTimeout(timer1));
    const makeSyncedDb = () => {
      let waited = false;
      return wrapD1(db, {
        async onBatch(sqls, proceed) {
          if (!waited && sqls[0]?.includes("INSERT INTO published_state") && sqls[1]?.includes("INSERT INTO rollups")) {
            waited = true;
            arrived++;
            if (arrived >= 2) gate.resolve();
            await gate.promise;
          }
          return proceed();
        },
      });
    };

    const row35 = [makeDayRow(slug, today - 35 * DAY, 900)];
    const [r1, r2] = await Promise.all([
      applyHistoricalBackfill(makeSyncedDb(), { cutoverDayMs: today, history: row35 }),
      applyHistoricalBackfill(makeSyncedDb(), { cutoverDayMs: today, history: row35 }),
    ]);

    assert.equal(arrived, 2);
    assert.equal(r1.inserted + r2.inserted, 1, "only one importer inserts the duplicate row");
    const modes = [r1.mode, r2.mode].sort();
    assert.deepEqual(modes, ["atomic-revision-publish", "noop"], "loser must exit noop without empty revision bump");
    assert.equal(await db.prepare("SELECT revision FROM published_state WHERE id=1").first("revision"), 2);
    assert.equal(
      await db.prepare("SELECT value_int FROM maintenance_state WHERE key='history_epoch'").first("value_int"),
      1,
    );
  }

  // Case 2: Partially overlapping sets ([d=40, d=45] vs [d=45, d=50]), synchronized at Phase 3 commit!
  {
    let arrived = 0;
    const gate = deferred();
    const timer2 = setTimeout(() => gate.resolve(), 5_000);
    t.after(() => clearTimeout(timer2));
    const makeSyncedDb = () => {
      let waited = false;
      return wrapD1(db, {
        async onBatch(sqls, proceed) {
          if (!waited && sqls[0]?.includes("INSERT INTO published_state") && sqls[1]?.includes("INSERT INTO rollups")) {
            waited = true;
            arrived++;
            if (arrived >= 2) gate.resolve();
            await gate.promise;
          }
          return proceed();
        },
      });
    };

    const setA = [makeDayRow(slug, today - 40 * DAY, 300), makeDayRow(slug, today - 45 * DAY, 300)];
    const setB = [makeDayRow(slug, today - 45 * DAY, 300), makeDayRow(slug, today - 50 * DAY, 300)];
    const [rA, rB] = await Promise.all([
      applyHistoricalBackfill(makeSyncedDb(), { cutoverDayMs: today, history: setA }),
      applyHistoricalBackfill(makeSyncedDb(), { cutoverDayMs: today, history: setB }),
    ]);

    assert.equal(arrived, 2);
    assert.equal(rA.inserted + rB.inserted, 3, "exact 3 unique days inserted across partially overlapping importers");
    assert.equal(await db.prepare("SELECT revision FROM published_state WHERE id=1").first("revision"), 4);
    assert.equal(
      await db.prepare("SELECT value_int FROM maintenance_state WHERE key='history_epoch'").first("value_int"),
      3,
    );

    const checkRows = await db
      .prepare("SELECT at, n, sum FROM rollups WHERE slug=? AND unit='day' AND at IN (?,?,?,?) ORDER BY at")
      .bind(slug, today - 50 * DAY, today - 45 * DAY, today - 40 * DAY, today - 35 * DAY)
      .all();
    assert.equal(checkRows.results.length, 4);
    for (const r of checkRows.results) {
      assert.equal(r.n, 1, `day ${r.at} must not be double-counted`);
    }

    // 56 days @ 120 + 3 days @ 300 + 1 day @ 900 -> (6720 + 900 + 900) / 60 = 142ms!
    const ovAll = await worker.fetch("http://localhost/api/overview?range=all").then((r) => r.json());
    assert.equal(ovAll.revision, 4);
    assert.equal(ovAll.services[0].metric.avgMs, 142);
  }
});

// ============================================================================
// F2.7: F1 + F2 joint test: real applyHistoricalBackfill (S, rev=2) -> prepareRollbackSnapshot updates snapshots(id=1)
// ============================================================================
test("F2.7: F1 + F2 joint test: real backfill produces (S, rev=2) and prepareRollbackSnapshot updates snapshots(id=1) to verified rev=2 with avgMs=133", async (t) => {
  const outbound = createStrictOutbound();
  const { mf, db, worker } = await startWorker({
    entryPoint: FAULT_WORKER_ENTRY,
    seedHistory: false,
    outboundService: outbound.handler,
  });
  t.after(async () => {
    await mf.dispose();
    assert.deepEqual(outbound.unexpectedHosts, []);
  });

  const today = Date.UTC(2026, 11, 29);
  const slot = today + 12 * 3600_000;
  await seedDirectRollups(db, today, { fromDaysAgo: 60, toDaysAgo: 1, skipDaysAgo: new Set([35]), ms: 120 });
  await worker.fetch(`http://localhost/__test/set-clock?now=${slot + 10_000}`);
  assert.equal((await worker.scheduled({ scheduledTime: slot, cron: "*/5 * * * *" })).outcome, "ok");

  // Step 1: Sync snapshots(id=1) to (S, rev=1)
  const prep1 = await prepareRollbackSnapshot(db);
  assert.equal(prep1.status, "written");
  assert.equal(prep1.slot, slot);
  assert.equal(prep1.snapshotRevision, 1);
  assert.equal(
    await db.prepare("SELECT json_extract(payload, '$.services[0].metrics.all.avgMs') AS v FROM snapshots WHERE id=1").first("v"),
    120,
  );

  // Step 2: REAL applyHistoricalBackfill produces (S, rev=2)
  const bf = await applyHistoricalBackfill(db, {
    cutoverDayMs: today,
    history: [makeDayRow(config.targets[0].slug, today - 35 * DAY, 900)],
  });
  assert.equal(bf.mode, "atomic-revision-publish");
  assert.equal(bf.inserted, 1);
  assert.equal(bf.publishedSlot, slot);
  assert.equal(bf.publishedRevision, 2);

  // Step 3: prepareRollbackSnapshot detects rev=2 > saved rev=1 and writes verified (S, rev=2)
  const prep2 = await prepareRollbackSnapshot(db);
  assert.equal(prep2.status, "written");
  assert.equal(prep2.written, true);
  assert.equal(prep2.slot, slot);
  assert.equal(prep2.revision, 2);
  assert.equal(prep2.snapshotSlot, slot);
  assert.equal(prep2.snapshotRevision, 2);
  assert.equal(prep2.verifiedServices, 9);

  const saved = await db
    .prepare(
      `SELECT slot,
              json_extract(payload, '$.publishedSlot') AS ps,
              json_extract(payload, '$.revision') AS rev,
              json_extract(payload, '$.services[0].metrics.all.avgMs') AS avgMs
       FROM snapshots WHERE id=1`,
    )
    .first();
  assert.equal(saved.slot, slot);
  assert.equal(saved.ps, slot);
  assert.equal(saved.rev, 2);
  assert.equal(saved.avgMs, 133);

  // Step 4: Idempotent re-run reports already_synced at (S, rev=2)
  const prep3 = await prepareRollbackSnapshot(db);
  assert.equal(prep3.status, "already_synced");
  assert.equal(prep3.written, false);
  assert.equal(prep3.snapshotRevision, 2);
});

// ============================================================================
// F2.8: 0001-only DB returns mode="schema-0001"; 0002 SQL error on maintenance_state MUST throw
// ============================================================================
test("F2.8: 0001-only DB returns schema-0001 cleanly; 0002 SQL error on maintenance_state throws and is never swallowed", async (t) => {
  const today = Date.UTC(2026, 11, 29);
  const slug = config.targets[0].slug;

  // Part A: 0001-only DB (no published_state / maintenance_state)
  {
    const outbound = createStrictOutbound();
    const { mf, db } = await startWorker({
      entryPoint: FAULT_WORKER_ENTRY,
      migrations: { upTo: "0001" },
      seedHistory: false,
      outboundService: outbound.handler,
    });
    t.after(async () => {
      await mf.dispose();
      assert.deepEqual(outbound.unexpectedHosts, []);
    });

    const rows = [makeDayRow(slug, today - 10 * DAY, 120), makeDayRow(slug, today - 11 * DAY, 150)];
    const res1 = await applyHistoricalBackfill(db, { cutoverDayMs: today, history: rows });
    assert.equal(res1.mode, "schema-0001");
    assert.equal(res1.inserted, 2);
    assert.equal(res1.publishedSlot, null);
    assert.equal(res1.publishedRevision, null);
    assert.equal(res1.historyEpoch, null);
    assert.equal(await db.prepare("SELECT count(*) FROM rollups WHERE unit='day'").first("count(*)"), 2);

    // Re-running on 0001-only DB is a clean noop
    const res2 = await applyHistoricalBackfill(db, { cutoverDayMs: today, history: rows });
    assert.equal(res2.mode, "noop");
    assert.equal(res2.inserted, 0);
  }

  // Part B: 0002 DB with injected SQL error on maintenance_state MUST throw (both pre-publish & active published!)
  {
    const outbound = createStrictOutbound();
    const { mf, db, worker } = await startWorker({
      entryPoint: FAULT_WORKER_ENTRY,
      seedHistory: false,
      outboundService: outbound.handler,
    });
    t.after(async () => {
      await mf.dispose();
      assert.deepEqual(outbound.unexpectedHosts, []);
    });

    // B1: Pre-publish 0002 DB (no published_state yet) -> error on maintenance_state UPDATE must throw!
    const prePubFailDb = wrapD1(db, {
      async onRun(sql, proceed) {
        if (sql.includes("maintenance_state")) {
          throw new Error("SQLITE_ERROR: simulated maintenance_state failure (pre-publish)");
        }
        return proceed();
      },
    });
    await assert.rejects(
      () =>
        applyHistoricalBackfill(prePubFailDb, {
          cutoverDayMs: today,
          history: [makeDayRow(slug, today - 20 * DAY, 120)],
        }),
      /simulated maintenance_state failure \(pre-publish\)/,
    );
    await assert.rejects(
      () =>
        seedHistoricalRollups(prePubFailDb, {
          cutoverDayMs: today,
          history: [makeDayRow(slug, today - 21 * DAY, 120)],
        }),
      /simulated maintenance_state failure \(pre-publish\)/,
    );

    // B2: Active published 0002 DB -> error on maintenance_state commit batch must throw (and not advance rev)!
    const slot = today + 12 * 3600_000;
    await worker.fetch(`http://localhost/__test/set-clock?now=${slot + 10_000}`);
    assert.equal((await worker.scheduled({ scheduledTime: slot, cron: "*/5 * * * *" })).outcome, "ok");

    const activeFailDb = wrapD1(db, {
      async onBatch(sqls, proceed) {
        if (sqls.some((s) => s.includes("INSERT INTO maintenance_state"))) {
          throw new Error("SQLITE_ERROR: simulated maintenance_state failure (active)");
        }
        return proceed();
      },
    });
    await assert.rejects(
      () =>
        applyHistoricalBackfill(activeFailDb, {
          cutoverDayMs: today,
          history: [makeDayRow(slug, today - 25 * DAY, 500)],
        }),
      /simulated maintenance_state failure \(active\)/,
    );
    assert.equal(await db.prepare("SELECT revision FROM published_state WHERE id=1").first("revision"), 1);
    assert.equal(
      await db.prepare("SELECT count(*) FROM rollups WHERE slug=? AND unit='day' AND at=?").bind(slug, today - 25 * DAY).first("count(*)"),
      0,
    );
  }
});
