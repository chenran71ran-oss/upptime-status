import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { applyMigrations, startWorker } from "../local.mjs";
import { prepareRollbackSnapshot } from "../src/rollback.ts";
import { DAY, SLOT } from "../../shared/periods.ts";
import config from "../src/targets.json" with { type: "json" };

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");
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

/**
 * Extracts the exact unmodified 95581bb Worker source files into an isolated temp directory
 * so we can generate a REAL 95581bb snapshot A and rollback snapshot C on local D1.
 */
function extractOriginal95581bbWorker(tempDir) {
  const files = [
    "shared/contracts.ts",
    "shared/services.ts",
    "shared/periods.ts",
    "worker/src/collector.ts",
    "worker/src/index.ts",
  ];
  for (const rel of files) {
    const dest = path.join(tempDir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const content = execFileSync("git", ["show", `95581bb:${rel}`], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    fs.writeFileSync(dest, content, "utf8");
  }
  const legacyTargets = { ...config, history: [] };
  fs.writeFileSync(
    path.join(tempDir, "worker", "src", "targets.json"),
    JSON.stringify(legacyTargets),
    "utf8",
  );
  return path.join(tempDir, "worker", "src", "index.ts");
}

/**
 * Writes a lightweight test-only Worker entry in an isolated OS temp directory (never in the repo)
 * that wraps env.DB to record the exact UTF-8 byte length of snapshots.payload returned from D1
 * to the Worker on every HTTP request, without modifying production responses.
 */
function writeMeteredWorkerEntry(tempDir) {
  const entryPath = path.join(tempDir, "f3-metered-worker.mjs");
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
const encoder = new TextEncoder();
const trackedPutKeys = new Set();
let cachePatched = false;
const ledger = [];
let lastHeadSnapshotsSql = null;

function ensureCachePatched() {
  if (cachePatched) return;
  cachePatched = true;
  const cache = caches.default;
  const origPut = cache.put.bind(cache);
  const patched = async function (req, res) {
    const key = typeof req === "string" ? req : req.url;
    trackedPutKeys.add(key);
    return origPut(req, res);
  };
  try {
    Object.defineProperty(cache, "put", { value: patched, configurable: true, writable: true });
  } catch {
    const proto = Object.getPrototypeOf(cache);
    const protoOrig = proto.put;
    Object.defineProperty(proto, "put", {
      value: async function (req, res) {
        const key = typeof req === "string" ? req : req.url;
        trackedPutKeys.add(key);
        return protoOrig.call(this, req, res);
      },
      configurable: true,
      writable: true,
    });
  }
}

function measurePayloadBytes(row) {
  if (row && typeof row === "object" && typeof row.payload === "string") {
    return encoder.encode(row.payload).byteLength;
  }
  return 0;
}

function wrapDbForMetering(rawDb, entry) {
  const stmtToRaw = new WeakMap();
  const stmtToSql = new WeakMap();

  function wrapStmt(rawStmt, sql) {
    const touchesSnapshots = /\\bFROM\\s+snapshots\\b/i.test(sql);
    const wrapped = {
      bind(...values) {
        return wrapStmt(rawStmt.bind(...values), sql);
      },
      async first(colName) {
        const res = colName !== undefined ? await rawStmt.first(colName) : await rawStmt.first();
        if (touchesSnapshots) {
          entry.totalSnapshotQueries++;
          if (res !== null && res !== undefined) {
            entry.totalSnapshotRows += 1;
            if (colName === "payload" && typeof res === "string") {
              entry.totalSnapshotPayloadBytes += encoder.encode(res).byteLength;
            } else {
              entry.totalSnapshotPayloadBytes += measurePayloadBytes(res);
            }
          }
        }
        return res;
      },
      async all() {
        const res = await rawStmt.all();
        if (touchesSnapshots) {
          entry.totalSnapshotQueries++;
          const rows = res?.results ?? [];
          entry.totalSnapshotRows += rows.length;
          for (const row of rows) {
            entry.totalSnapshotPayloadBytes += measurePayloadBytes(row);
          }
        }
        return res;
      },
      run() {
        return rawStmt.run();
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
      const results = await rawDb.batch(rawStmts);

      const isHeadBatch =
        sqls.length === 2 &&
        /\\bFROM\\s+published_state\\b/i.test(sqls[0]) &&
        /\\bFROM\\s+snapshots\\b/i.test(sqls[1]);
      if (isHeadBatch) {
        entry.headBatchCount++;
        lastHeadSnapshotsSql = sqls[1];
        const snapRows = results[1]?.results ?? [];
        entry.headSnapshotRows += snapRows.length;
        for (const row of snapRows) {
          entry.headSnapshotPayloadBytes += measurePayloadBytes(row);
        }
      }

      for (let i = 0; i < sqls.length; i++) {
        if (/\\bFROM\\s+snapshots\\b/i.test(sqls[i])) {
          entry.totalSnapshotQueries++;
          const rows = results[i]?.results ?? [];
          entry.totalSnapshotRows += rows.length;
          for (const row of rows) {
            entry.totalSnapshotPayloadBytes += measurePayloadBytes(row);
          }
        }
      }
      return results;
    },
  };
}

export default {
  async scheduled(controller, env, ctx) {
    ensureCachePatched();
    return prodWorker.scheduled(controller, env, ctx);
  },
  async fetch(request, env, ctx) {
    ensureCachePatched();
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
    if (url.pathname === "/__test/cache-evict") {
      let deleted = 0;
      for (const key of [...trackedPutKeys]) {
        if (await caches.default.delete(key)) deleted++;
        trackedPutKeys.delete(key);
      }
      return Response.json({ deleted });
    }
    if (url.pathname === "/__test/d1-metrics") {
      return Response.json({ ledger: [...ledger], lastHeadSnapshotsSql });
    }
    if (url.pathname === "/__test/d1-metrics-reset") {
      ledger.length = 0;
      return Response.json({ ok: true });
    }

    const entry = {
      reqId: request.headers.get("x-test-req-id") || \`req-\${ledger.length + 1}\`,
      route: url.pathname + url.search,
      status: 0,
      headBatchCount: 0,
      headSnapshotRows: 0,
      headSnapshotPayloadBytes: 0,
      totalSnapshotQueries: 0,
      totalSnapshotRows: 0,
      totalSnapshotPayloadBytes: 0,
    };
    const meteredDb = wrapDbForMetering(env.DB, entry);
    const res = await prodWorker.fetch(request, { ...env, DB: meteredDb }, ctx);
    entry.status = res.status;
    ledger.push(entry);
    return res;
  },
};
`;
  fs.writeFileSync(entryPath, source, "utf8");
  return entryPath;
}

async function runZeroSnapshotMatrix(worker, expectedSlot, labelPrefix) {
  await worker.fetch("http://localhost/__test/d1-metrics-reset");

  // 1) overview?range=month (cold)
  const ovCold = await worker.fetch("http://localhost/api/overview?range=month", {
    headers: { "x-test-req-id": `${labelPrefix}-month-cold` },
  });
  assert.equal(ovCold.status, 200);
  const monthTag = ovCold.headers.get("etag");
  assert.ok(monthTag);
  assert.equal((await ovCold.json()).publishedSlot, expectedSlot);

  // 2) overview?range=month (warm)
  const ovWarm = await worker.fetch("http://localhost/api/overview?range=month", {
    headers: { "x-test-req-id": `${labelPrefix}-month-warm` },
  });
  assert.equal(ovWarm.status, 200);
  assert.equal(ovWarm.headers.get("etag"), monthTag);
  assert.equal((await ovWarm.json()).publishedSlot, expectedSlot);

  // 3) overview?range=month (304)
  const ov304 = await worker.fetch("http://localhost/api/overview?range=month", {
    headers: { "If-None-Match": monthTag, "x-test-req-id": `${labelPrefix}-month-304` },
  });
  assert.equal(ov304.status, 304);
  assert.equal((await ov304.arrayBuffer()).byteLength, 0);

  // 4) overview?range=all
  const ovAll = await worker.fetch("http://localhost/api/overview?range=all", {
    headers: { "x-test-req-id": `${labelPrefix}-all` },
  });
  assert.equal(ovAll.status, 200);
  assert.equal((await ovAll.json()).publishedSlot, expectedSlot);

  // 5) /api/status
  const statusRes = await worker.fetch("http://localhost/api/status", {
    headers: { "x-test-req-id": `${labelPrefix}-status` },
  });
  assert.equal(statusRes.status, 200);
  const statusBody = await statusRes.json();
  assert.equal(statusBody.publishedSlot, expectedSlot);
  assert.equal(statusBody.services.length, 9);

  // 6) /api/v3/services/emby?range=month
  const detV3 = await worker.fetch("http://localhost/api/v3/services/emby?range=month", {
    headers: { "x-test-req-id": `${labelPrefix}-detail-v3` },
  });
  assert.equal(detV3.status, 200);
  assert.equal((await detV3.json()).publishedSlot, expectedSlot);

  // 7) /api/heartbeats
  const hb = await worker.fetch("http://localhost/api/heartbeats", {
    headers: { "x-test-req-id": `${labelPrefix}-heartbeats` },
  });
  assert.equal(hb.status, 200);
  assert.equal((await hb.json()).publishedSlot, expectedSlot);

  // 8) /api/incidents
  const inc = await worker.fetch("http://localhost/api/incidents", {
    headers: { "x-test-req-id": `${labelPrefix}-incidents` },
  });
  assert.equal(inc.status, 200);
  assert.equal((await inc.json()).publishedSlot, expectedSlot);

  const metrics = await worker.fetch("http://localhost/__test/d1-metrics").then((r) => r.json());
  assert.equal(metrics.ledger.length, 8);
  for (const row of metrics.ledger) {
    assert.equal(row.headBatchCount, 1, `${row.reqId}: expected 1 readPublishedHead batch`);
    assert.equal(row.headSnapshotRows, 0, `${row.reqId}: readPublishedHead must return 0 snapshot rows`);
    assert.equal(row.headSnapshotPayloadBytes, 0, `${row.reqId}: readPublishedHead must return 0 B of snapshots.payload`);
    assert.equal(row.totalSnapshotRows, 0, `${row.reqId}: total snapshot rows returned must be 0`);
    assert.equal(row.totalSnapshotPayloadBytes, 0, `${row.reqId}: total snapshots.payload bytes returned must be 0 B`);
  }
  return metrics;
}

// ============================================================================
// F3.1 + F3.2 + F3.3 + F3.5: Real 95581bb A -> pre-first-Cron 0002 -> B > A (0 B) ->
//   A === B (0 B) -> rollback C > B (reads C) -> re-upgrade D > C (back to 0 B) + EXPLAIN QUERY PLAN
// ============================================================================
test("F3: real 95581bb A -> pre-first-Cron bridge -> V2.2 B>A & A===B (0 rows / 0 B) -> rollback C>B -> re-upgrade D>C (0 B) + PK-only EXPLAIN QUERY PLAN", async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "status-f3-zero-legacy-"));
  const persistPath = path.join(workDir, "d1-persist");
  const oldSrcDir = path.join(workDir, "old-95581bb");
  const oldEntry = extractOriginal95581bbWorker(oldSrcDir);
  const meteredEntry = writeMeteredWorkerEntry(workDir);
  t.after(() => {
    try {
      fs.rmSync(workDir, { recursive: true, force: true });
    } catch {
      // ignore Windows handle release lag
    }
  });

  const slotA = Date.UTC(2026, 11, 20, 12, 0, 0);
  const slotB = slotA + 2 * DAY;
  const slotC = slotB + SLOT;
  const slotD = slotC + SLOT;
  let snapABytes = 0;
  let snapCBytes = 0;

  // STAGE A: Real 95581bb Worker on 0001 DB produces genuine snapshot A
  {
    const outbound = createStrictOutbound();
    const { mf, db, worker } = await startWorker({
      entryPoint: oldEntry,
      persistPath,
      migrations: { upTo: "0001" },
      seedHistory: false,
      outboundService: outbound.handler,
    });
    try {
      // Seed 30 days of historic rollups so snapshot A is a realistic multi-kilobyte payload
      const dayBase = Date.UTC(2026, 11, 20);
      const stmts = [];
      for (const target of config.targets) {
        for (let d = 30; d >= 1; d--) {
          stmts.push(
            db
              .prepare("INSERT INTO rollups VALUES (?, 'day', ?, 1, 0, 0, 1, 120, 120, 120, 200, 0)")
              .bind(target.slug, dayBase - d * DAY),
          );
        }
      }
      await db.batch(stmts);
      assert.equal((await worker.scheduled({ scheduledTime: slotA - SLOT, cron: "*/5 * * * *" })).outcome, "ok");
      assert.equal((await worker.scheduled({ scheduledTime: slotA, cron: "*/5 * * * *" })).outcome, "ok");

      const snapRow = await db
        .prepare("SELECT slot, length(CAST(payload AS BLOB)) AS bytes FROM snapshots WHERE id=1")
        .first();
      assert.equal(snapRow.slot, slotA);
      assert.ok(snapRow.bytes > 10_000, `expected realistic 95581bb snapshot A (>10 KB), got ${snapRow.bytes} B`);
      snapABytes = snapRow.bytes;
    } finally {
      await mf.dispose();
      assert.deepEqual(outbound.unexpectedHosts, []);
    }
  }

  // STAGE 1 + STAGE 2 + STAGE 2b: Upgrade to 0002 + V2.2.1 metered worker
  {
    const outbound = createStrictOutbound();
    const { mf, db, worker } = await startWorker({
      entryPoint: meteredEntry,
      persistPath,
      seedHistory: false,
      outboundService: outbound.handler,
    });
    try {
      // 1) Pre-first-Cron 0002 DB: published_state is empty, snapshots(id=1) = A -> legacy bridge MUST serve A cleanly!
      assert.equal(await db.prepare("SELECT count(*) FROM published_state").first("count(*)"), 0);
      await worker.fetch("http://localhost/__test/d1-metrics-reset");

      const legOv = await worker.fetch("http://localhost/api/overview?range=month", {
        headers: { "x-test-req-id": "pre-cron-ov" },
      });
      assert.equal(legOv.status, 200);
      const legOvTag = legOv.headers.get("etag");
      assert.ok(legOvTag);
      const legOvBody = await legOv.json();
      assert.equal(legOvBody.publishedSlot, slotA);
      assert.equal(legOvBody.services.length, 9);

      const legOv304 = await worker.fetch("http://localhost/api/overview?range=month", {
        headers: { "If-None-Match": legOvTag, "x-test-req-id": "pre-cron-ov-304" },
      });
      assert.equal(legOv304.status, 304);
      assert.equal((await legOv304.arrayBuffer()).byteLength, 0);

      const legSt = await worker.fetch("http://localhost/api/status", {
        headers: { "x-test-req-id": "pre-cron-status" },
      });
      assert.equal(legSt.status, 200);
      assert.equal((await legSt.json()).services.length, 9);

      const legDet = await worker.fetch("http://localhost/api/v3/services/emby?range=month", {
        headers: { "x-test-req-id": "pre-cron-detail" },
      });
      assert.equal(legDet.status, 200);
      const legDetBody = await legDet.json();
      assert.equal(legDetBody.publishedSlot, slotA);
      assert.equal(legDetBody.service.slug, "emby");

      const legInc = await worker.fetch("http://localhost/api/incidents", {
        headers: { "x-test-req-id": "pre-cron-incidents" },
      });
      assert.equal(legInc.status, 200);
      assert.equal((await legInc.json()).publishedSlot, slotA);

      const preCronMetrics = await worker.fetch("http://localhost/__test/d1-metrics").then((r) => r.json());
      assert.equal(preCronMetrics.ledger.length, 5);
      for (const row of preCronMetrics.ledger) {
        assert.equal(row.headSnapshotRows, 1, `${row.reqId}: pre-first-Cron legacy bridge must read snapshots(id=1)`);
        assert.equal(row.headSnapshotPayloadBytes, snapABytes, `${row.reqId}: must receive exact snapshot A bytes`);
      }

      // 2) Publish V2.2 slot B > A while retaining full 95581bb snapshot A untouched in snapshots(id=1)
      await worker.fetch(`http://localhost/__test/set-clock?now=${slotB + 10_000}`);
      assert.equal((await worker.scheduled({ scheduledTime: slotB, cron: "*/5 * * * *" })).outcome, "ok");

      // Confirm snapshot A is STILL physically retained intact in D1!
      const retainedSnap = await db
        .prepare("SELECT slot, length(CAST(payload AS BLOB)) AS bytes FROM snapshots WHERE id=1")
        .first();
      assert.equal(retainedSnap.slot, slotA);
      assert.equal(retainedSnap.bytes, snapABytes);
      assert.equal(await db.prepare("SELECT slot FROM published_state WHERE id=1").first("slot"), slotB);

      // Verify ALL 6 routes (including month cold/warm/304) receive 0 rows and 0 B of snapshots.payload!
      const bMetrics = await runZeroSnapshotMatrix(worker, slotB, "retained-A-lt-B");

      // 5) EXPLAIN QUERY PLAN on BOTH canonical conditional query AND live captured head SQL confirms PK-only lookup
      const canonicalSql = `
        SELECT s.slot, s.payload
        FROM snapshots AS s
        WHERE s.id = 1
          AND s.slot > COALESCE((SELECT p.slot FROM published_state AS p WHERE p.id = 1), -1)
      `;
      const canonicalPlan = (await db.prepare(`EXPLAIN QUERY PLAN ${canonicalSql}`).all()).results
        .map((r) => r.detail)
        .join("\n");
      assert.match(canonicalPlan, /SEARCH s USING INTEGER PRIMARY KEY \(rowid=\?\)/i);
      assert.match(canonicalPlan, /SEARCH p USING INTEGER PRIMARY KEY \(rowid=\?\)/i);
      assert.doesNotMatch(canonicalPlan, /\bSCAN\b/i, `unexpected table scan in canonical plan:\n${canonicalPlan}`);

      assert.ok(bMetrics.lastHeadSnapshotsSql, "metered worker must capture live readPublishedHead snapshots SQL");
      const livePlanRows = (await db.prepare(`EXPLAIN QUERY PLAN ${bMetrics.lastHeadSnapshotsSql}`).all()).results;
      const livePlan = livePlanRows.map((r) => r.detail).join("\n");
      const pkSearchMatches = livePlan.match(/USING INTEGER PRIMARY KEY \(rowid=\?\)/gi) ?? [];
      assert.ok(
        pkSearchMatches.length >= 2,
        `live readPublishedHead snapshots SQL must use PK lookups for both snapshots & published_state, got:\n${livePlan}`,
      );
      assert.doesNotMatch(livePlan, /\bSCAN\b/i, `unexpected table scan in live head SQL plan:\n${livePlan}`);

      // 3) Same-slot A === B (via real prepareRollbackSnapshot): snapshots.slot === published_state.slot === slotB
      const prep = await prepareRollbackSnapshot(db);
      assert.equal(prep.status, "written");
      assert.equal(prep.slot, slotB);
      assert.equal(await db.prepare("SELECT slot FROM snapshots WHERE id=1").first("slot"), slotB);

      await worker.fetch("http://localhost/__test/cache-evict");
      await runZeroSnapshotMatrix(worker, slotB, "same-slot-A-eq-B");
    } finally {
      await mf.dispose();
      assert.deepEqual(outbound.unexpectedHosts, []);
    }
  }

  // STAGE 3: Real 95581bb rollback advances snapshots(id=1) to C = slotB + SLOT > published_state = B (with emby down!)
  {
    const outbound = createStrictOutbound({
      onProbe(_req, url) {
        const prefix = url.hostname.split(".")[0];
        if (prefix === "emby") return new Response(null, { status: 503 });
        return new Response(null, { status: prefix === "radar" ? 401 : prefix === "home" ? 302 : 200 });
      },
    });
    const { mf, db, worker } = await startWorker({
      entryPoint: oldEntry,
      persistPath,
      applyMigrations: false,
      seedHistory: false,
      outboundService: outbound.handler,
    });
    try {
      assert.equal((await worker.scheduled({ scheduledTime: slotC, cron: "*/5 * * * *" })).outcome, "ok");
      const snapCRow = await db
        .prepare("SELECT slot, length(CAST(payload AS BLOB)) AS bytes FROM snapshots WHERE id=1")
        .first();
      assert.equal(snapCRow.slot, slotC);
      assert.ok(snapCRow.bytes > 10_000);
      snapCBytes = snapCRow.bytes;
      assert.equal(await db.prepare("SELECT slot FROM published_state WHERE id=1").first("slot"), slotB);
    } finally {
      await mf.dispose();
      assert.deepEqual(outbound.unexpectedHosts, []);
    }
  }

  // STAGE 4: Re-upgrade to V2.2.1 -> serves C via legacy bridge (C > B), then publishes D > C -> drops back to 0 B!
  {
    const outbound = createStrictOutbound();
    const { mf, db, worker } = await startWorker({
      entryPoint: meteredEntry,
      persistPath,
      seedHistory: false,
      outboundService: outbound.handler,
    });
    try {
      assert.equal((await applyMigrations(db)).length, 0);
      await worker.fetch("http://localhost/__test/d1-metrics-reset");

      // Post-rollback C > B: MUST read snapshots.payload and serve C cleanly across overview/status/detail/incidents/304!
      const cOv = await worker.fetch("http://localhost/api/overview?range=month", {
        headers: { "x-test-req-id": "post-rb-ov" },
      });
      assert.equal(cOv.status, 200);
      const cOvTag = cOv.headers.get("etag");
      assert.ok(cOvTag);
      const cOvBody = await cOv.json();
      assert.equal(cOvBody.publishedSlot, slotC);
      assert.equal(cOvBody.openIncidentCount, 1);
      assert.equal(cOvBody.services.find((s) => s.slug === "emby").status, "down");

      const cOv304 = await worker.fetch("http://localhost/api/overview?range=month", {
        headers: { "If-None-Match": cOvTag, "x-test-req-id": "post-rb-ov-304" },
      });
      assert.equal(cOv304.status, 304);
      assert.equal((await cOv304.arrayBuffer()).byteLength, 0);

      const cSt = await worker.fetch("http://localhost/api/status", {
        headers: { "x-test-req-id": "post-rb-status" },
      });
      assert.equal(cSt.status, 200);
      assert.equal((await cSt.json()).services.find((s) => s.slug === "emby").status, "down");

      const cDet = await worker.fetch("http://localhost/api/v3/services/emby?range=month", {
        headers: { "x-test-req-id": "post-rb-detail" },
      });
      assert.equal(cDet.status, 200);
      const cDetBody = await cDet.json();
      assert.equal(cDetBody.publishedSlot, slotC);
      assert.equal(cDetBody.service.status, "down");

      const cInc = await worker.fetch("http://localhost/api/incidents", {
        headers: { "x-test-req-id": "post-rb-incidents" },
      });
      assert.equal(cInc.status, 200);
      const cIncBody = await cInc.json();
      assert.equal(cIncBody.publishedSlot, slotC);
      assert.equal(cIncBody.incidents.filter((i) => i.state === "open").length, 1);

      const postRbMetrics = await worker.fetch("http://localhost/__test/d1-metrics").then((r) => r.json());
      assert.equal(postRbMetrics.ledger.length, 5);
      for (const row of postRbMetrics.ledger) {
        assert.equal(row.headSnapshotRows, 1, `${row.reqId}: C>B bridge must read snapshots(id=1)`);
        assert.equal(row.headSnapshotPayloadBytes, snapCBytes, `${row.reqId}: must read exact snapshot C bytes`);
      }

      // Now publish V2.2 slot D > C (all healthy -> closes emby incident); snapshots(id=1) still retains C!
      await worker.fetch(`http://localhost/__test/set-clock?now=${slotD + 10_000}`);
      assert.equal((await worker.scheduled({ scheduledTime: slotD, cron: "*/5 * * * *" })).outcome, "ok");
      assert.equal(await db.prepare("SELECT slot FROM published_state WHERE id=1").first("slot"), slotD);
      assert.equal(await db.prepare("SELECT slot FROM snapshots WHERE id=1").first("slot"), slotC);

      // Immediately drops back to 0 rows & 0 B across ALL routes!
      await runZeroSnapshotMatrix(worker, slotD, "reupgrade-D-gt-C");
    } finally {
      await mf.dispose();
      assert.deepEqual(outbound.unexpectedHosts, []);
    }
  }
});

// ============================================================================
// F3.1 (absent snapshots row): clean fresh 0002 DB with 0 rows in snapshots -> 0 rows & 0 B
// ============================================================================
test("F3: absent snapshots row on clean 0002 DB serves all routes with 0 snapshot rows & 0 B", async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "status-f3-absent-"));
  const meteredEntry = writeMeteredWorkerEntry(workDir);
  t.after(() => {
    try {
      fs.rmSync(workDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  const outbound = createStrictOutbound();
  const { mf, db, worker } = await startWorker({
    entryPoint: meteredEntry,
    seedHistory: false,
    outboundService: outbound.handler,
  });
  t.after(async () => {
    await mf.dispose();
    assert.deepEqual(outbound.unexpectedHosts, []);
  });

  const slot0 = Date.UTC(2026, 11, 29, 12, 0, 0);
  await worker.fetch(`http://localhost/__test/set-clock?now=${slot0 + 10_000}`);
  assert.equal((await worker.scheduled({ scheduledTime: slot0, cron: "*/5 * * * *" })).outcome, "ok");
  assert.equal(await db.prepare("SELECT count(*) FROM snapshots").first("count(*)"), 0);

  await runZeroSnapshotMatrix(worker, slot0, "absent-snapshots");
});

// ============================================================================
// F3.4: Corrupted newer snapshot C > B MUST return retryable 503 no-store (NEVER fall back to stale B!)
// ============================================================================
test("F3: corrupted newer snapshot C > B returns retryable 503 with Cache-Control: no-store instead of falling back to stale B", async (t) => {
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

  const slotB = Date.UTC(2026, 11, 29, 12, 0, 0);
  const slotC = slotB + SLOT;
  const slotD = slotC + SLOT;

  await worker.fetch(`http://localhost/__test/set-clock?now=${slotB + 10_000}`);
  assert.equal((await worker.scheduled({ scheduledTime: slotB, cron: "*/5 * * * *" })).outcome, "ok");

  // Warm B first so isolate headCache & Edge Cache hold B
  const warmB = await worker.fetch("http://localhost/api/overview?range=month");
  assert.equal(warmB.status, 200);
  assert.equal((await warmB.json()).publishedSlot, slotB);

  const routes = [
    "/api/overview?range=month",
    "/api/overview?range=all",
    "/api/status",
    "/api/v3/services/emby?range=month",
    "/api/heartbeats",
    "/api/incidents",
  ];

  // Case A: snapshots.slot = C > B with invalid JSON payload -> MUST return 503 no-store on ALL routes!
  await db
    .prepare("INSERT OR REPLACE INTO snapshots(id, slot, payload) VALUES (1, ?, '{corrupted-json')")
    .bind(slotC)
    .run();

  for (const r of routes) {
    const res = await worker.fetch(`http://localhost${r}`);
    assert.equal(res.status, 503, `${r}: corrupted C>B must return 503, never silently serve stale B`);
    assert.equal(res.headers.get("cache-control"), "no-store", `${r}: 503 must have Cache-Control: no-store`);
  }

  // Case B: snapshots.slot = C > B with structurally invalid V2 JSON -> ALSO 503 no-store!
  await db
    .prepare("UPDATE snapshots SET payload = ? WHERE id = 1")
    .bind(JSON.stringify({ schemaVersion: 2, generatedAt: "invalid", services: [], incidents: [] }))
    .run();

  for (const r of routes) {
    const res = await worker.fetch(`http://localhost${r}`);
    assert.equal(res.status, 503, `${r}: invalid-schema C>B must return 503, never stale B`);
    assert.equal(res.headers.get("cache-control"), "no-store");
  }

  // Case C: Once V2.2 publishes D > C, conditional query ignores older corrupted C and serves D cleanly!
  await worker.fetch(`http://localhost/__test/set-clock?now=${slotD + 10_000}`);
  assert.equal((await worker.scheduled({ scheduledTime: slotD, cron: "*/5 * * * *" })).outcome, "ok");
  const recovered = await worker.fetch("http://localhost/api/overview?range=month");
  assert.equal(recovered.status, 200);
  assert.equal((await recovered.json()).publishedSlot, slotD);
});

// ============================================================================
// F3.6: fault-worker.mjs x-test-pause-after-head STILL intercepts the updated 2-statement readPublishedHead batch
// ============================================================================
test("F3: fault-worker.mjs x-test-pause-after-head still intercepts updated 2-statement readPublishedHead batch with a real barrier hit", async (t) => {
  const headEntered = deferred();
  const headRelease = deferred();
  const safetyTimer = setTimeout(() => {
    headEntered.reject(new Error("x-test-pause-after-head barrier was NEVER hit (fault-worker.mjs SQL matcher broken!)"));
    headRelease.resolve();
  }, 4_000);
  t.after(() => clearTimeout(safetyTimer));

  let barrierHits = 0;
  let capturedParams = null;
  let failEmby = false;

  const outbound = createStrictOutbound({
    async onBarrier(req) {
      const url = new URL(req.url);
      if (url.searchParams.get("kind") === "head") {
        barrierHits++;
        capturedParams = {
          kind: url.searchParams.get("kind"),
          tag: url.searchParams.get("tag"),
          step: url.searchParams.get("step"),
          slot: Number(url.searchParams.get("slot")),
        };
        headEntered.resolve();
        await headRelease.promise;
      }
      return new Response("ok", { status: 200 });
    },
    onProbe(_req, url) {
      const prefix = url.hostname.split(".")[0];
      if (prefix === "emby" && failEmby) return new Response(null, { status: 503 });
      return new Response(null, { status: prefix === "radar" ? 401 : prefix === "home" ? 302 : 200 });
    },
  });

  const { mf, db, worker } = await startWorker({
    entryPoint: FAULT_WORKER_ENTRY,
    seedHistory: false,
    outboundService: outbound.handler,
  });
  t.after(async () => {
    await mf.dispose();
    assert.deepEqual(outbound.unexpectedHosts, []);
  });

  const slotA = Date.UTC(2026, 11, 29, 10, 0, 0);
  const slotB = slotA + SLOT;

  // Plant a retained older snapshot A - SLOT and publish slot A
  await db
    .prepare("INSERT INTO snapshots(id, slot, payload) VALUES (1, ?, '{}')")
    .bind(slotA - SLOT)
    .run();
  await worker.fetch(`http://localhost/__test/set-clock?now=${slotA + 10_000}`);
  assert.equal((await worker.scheduled({ scheduledTime: slotA, cron: "*/5 * * * *" })).outcome, "ok");

  // Fire request with x-test-pause-after-head=1 -> MUST pause at barrier right after readPublishedHead!
  const reqPromise = worker.fetch("http://localhost/api/overview?range=day", {
    headers: {
      "x-test-pause-after-head": "1",
      "x-test-tag": "f3-head-barrier",
    },
  });

  await headEntered.promise;
  assert.equal(barrierHits, 1, "x-test-pause-after-head must intercept readPublishedHead batch exactly once");
  assert.deepEqual(capturedParams, {
    kind: "head",
    tag: "f3-head-barrier",
    step: "1",
    slot: slotA,
  });

  // Advance published_state to slot B (with emby down) while request is paused at head barrier
  failEmby = true;
  await worker.fetch(`http://localhost/__test/set-clock?now=${slotB + 10_000}`);
  assert.equal((await worker.scheduled({ scheduledTime: slotB, cron: "*/5 * * * *" })).outcome, "ok");
  failEmby = false;

  // Release barrier -> request detects head mismatch, retries cleanly on slot B (never mixed A/B!)
  headRelease.resolve();
  const res = await reqPromise;
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.publishedSlot, slotB);
  assert.equal(body.openIncidentCount, 1);
  assert.equal(body.services.find((s) => s.slug === "emby").status, "down");
});

// ============================================================================
// F3.7 (Codex Pre-Release Patch): Partial / incomplete / mutated legacy snapshot C > B
// MUST fail closed with 503 Cache-Control: no-store across ALL endpoints (NEVER silently drop a service!)
// ============================================================================
test("F3: legacy snapshot C > B with missing 9th service (8 items), duplicate slug, unknown slug, or broken metrics/timelines/heartbeats returns 503 no-store on all routes", async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "status-f3-partial-legacy-"));
  const persistPath = path.join(workDir, "d1-persist");
  const oldSrcDir = path.join(workDir, "old-95581bb");
  const oldEntry = extractOriginal95581bbWorker(oldSrcDir);
  t.after(() => {
    try {
      fs.rmSync(workDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  const slotB = Date.UTC(2026, 11, 29, 10, 0, 0);
  const slotC = slotB + SLOT;
  let validLegacyPayloadStr = "";

  // 1) Publish V2.2 slotB first (establishing published_state = B)
  {
    const outbound = createStrictOutbound();
    const { mf, db, worker } = await startWorker({
      entryPoint: FAULT_WORKER_ENTRY,
      persistPath,
      seedHistory: false,
      outboundService: outbound.handler,
    });
    try {
      await worker.fetch(`http://localhost/__test/set-clock?now=${slotB + 10_000}`);
      assert.equal((await worker.scheduled({ scheduledTime: slotB, cron: "*/5 * * * *" })).outcome, "ok");
      assert.equal(await db.prepare("SELECT slot FROM published_state WHERE id=1").first("slot"), slotB);
    } finally {
      await mf.dispose();
      assert.deepEqual(outbound.unexpectedHosts, []);
    }
  }

  // 2) Simulate real 95581bb rollback advancing snapshots(id=1) to slotC > slotB
  {
    const outbound = createStrictOutbound();
    const { mf, db, worker } = await startWorker({
      entryPoint: oldEntry,
      persistPath,
      applyMigrations: false,
      seedHistory: false,
      outboundService: outbound.handler,
    });
    try {
      assert.equal((await worker.scheduled({ scheduledTime: slotC, cron: "*/5 * * * *" })).outcome, "ok");
      const row = await db.prepare("SELECT slot, payload FROM snapshots WHERE id=1").first();
      assert.equal(row.slot, slotC);
      validLegacyPayloadStr = row.payload;
      assert.equal(JSON.parse(validLegacyPayloadStr).services.length, 9);
    } finally {
      await mf.dispose();
      assert.deepEqual(outbound.unexpectedHosts, []);
    }
  }

  // 3) Re-upgrade to V2.2.1 worker (published_state = slotB < snapshots = slotC)
  const outbound = createStrictOutbound();
  const { mf, db, worker } = await startWorker({
    entryPoint: FAULT_WORKER_ENTRY,
    persistPath,
    seedHistory: false,
    outboundService: outbound.handler,
  });
  t.after(async () => {
    await mf.dispose();
    assert.deepEqual(outbound.unexpectedHosts, []);
  });
  assert.equal(await db.prepare("SELECT slot FROM published_state WHERE id=1").first("slot"), slotB);

  const routes = [
    "/api/status",
    "/api/overview?range=month",
    "/api/overview?range=day",
    "/api/v3/services/home-lab?range=month",
    "/api/services/home-lab?range=month",
    "/api/heartbeats",
    "/api/incidents",
  ];

  // Control: intact 9-service legacy snapshot C > B MUST return 200 with all 9 services!
  await db.prepare("UPDATE snapshots SET slot=?, payload=? WHERE id=1").bind(slotC, validLegacyPayloadStr).run();
  const intactSt = await worker.fetch("http://localhost/api/status");
  assert.equal(intactSt.status, 200);
  assert.equal((await intactSt.json()).services.length, 9);
  const intactOv = await worker.fetch("http://localhost/api/overview?range=month");
  assert.equal(intactOv.status, 200);
  assert.equal((await intactOv.json()).services.length, 9);

  const cloneValid = () => JSON.parse(validLegacyPayloadStr);

  const corruptionCases = [
    {
      name: "8 services (missing emby)",
      mutate(p) {
        p.services = p.services.filter((s) => s.slug !== "emby");
      },
    },
    {
      name: "duplicate slug (9 entries with home-lab duplicated, emby missing)",
      mutate(p) {
        const idx = p.services.findIndex((s) => s.slug === "emby");
        p.services[idx] = structuredClone(p.services[0]);
      },
    },
    {
      name: "unknown service slug (9 entries with rogue-service)",
      mutate(p) {
        const idx = p.services.findIndex((s) => s.slug === "emby");
        p.services[idx].slug = "rogue-service";
      },
    },
    {
      name: "corrupted metric field (metrics.month.uptimePct is non-number)",
      mutate(p) {
        p.services[0].metrics.month.uptimePct = "100%";
      },
    },
    {
      name: "missing required period metric (metrics.year deleted)",
      mutate(p) {
        delete p.services[0].metrics.year;
      },
    },
    {
      name: "empty timeline array (timelines.month = [])",
      mutate(p) {
        p.services[0].timelines.month = [];
      },
    },
    {
      name: "corrupted timeline bucket status & timestamp",
      mutate(p) {
        p.services[0].timelines.month[0].status = "bogus";
        p.services[0].timelines.month[0].startAt = "not-a-date";
      },
    },
    {
      name: "corrupted heartbeats entry (malformed latency/status)",
      mutate(p) {
        p.services[0].heartbeats = [{ checkedAt: "bad", status: "up", latencyMs: -5, code: 200 }];
      },
    },
    {
      name: "corrupted lastCheck object",
      mutate(p) {
        p.services[0].lastCheck = null;
      },
    },
    {
      name: "missing site metadata",
      mutate(p) {
        delete p.site;
      },
    },
  ];

  for (const c of corruptionCases) {
    const mutated = cloneValid();
    c.mutate(mutated);
    await db
      .prepare("UPDATE snapshots SET slot=?, payload=? WHERE id=1")
      .bind(slotC, JSON.stringify(mutated))
      .run();

    for (const r of routes) {
      const res = await worker.fetch(`http://localhost${r}`);
      assert.equal(
        res.status,
        503,
        `[${c.name}] ${r}: must fail closed with 503 (never silently serve incomplete/corrupted legacy snapshot)`,
      );
      assert.equal(
        res.headers.get("cache-control"),
        "no-store",
        `[${c.name}] ${r}: 503 response must carry Cache-Control: no-store`,
      );
    }
  }
});
