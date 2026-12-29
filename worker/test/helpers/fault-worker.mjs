import { createWorkerHandler } from "../../src/index.ts";

// Isolate-local telemetry & controllable test clock for deterministic C1/C3/C5/R2 testing.
// Only used by test suites via startWorker({ entryPoint }); never bundled in production.
let fixedClockBaseMs = null;
let fixedClockWallStart = 0;
const testClock = {
  now() {
    if (fixedClockBaseMs === null) return Date.now();
    return fixedClockBaseMs + Math.max(0, Date.now() - fixedClockWallStart);
  },
};
const prodWorker = createWorkerHandler({ clock: testClock });
const trackedPutKeys = new Set();
const putLog = [];
let failCachePut = false;
let putFailureCount = 0;
let cachePatched = false;
let sealFullScanCount = 0;
let sealCommitCount = 0;

function ensureCachePatched() {
  if (cachePatched) return;
  cachePatched = true;
  const cache = caches.default;
  const origPut = cache.put.bind(cache);
  const patchedPut = async function (request, response) {
    const key = typeof request === "string" ? request : request.url;
    putLog.push(key);
    if (failCachePut) {
      putFailureCount++;
      throw new Error("Simulated Edge Cache put failure");
    }
    trackedPutKeys.add(key);
    return origPut(request, response);
  };
  try {
    Object.defineProperty(cache, "put", {
      value: patchedPut,
      configurable: true,
      writable: true,
    });
  } catch {
    const proto = Object.getPrototypeOf(cache);
    const protoOrigPut = proto.put;
    Object.defineProperty(proto, "put", {
      value: async function (request, response) {
        const key = typeof request === "string" ? request : request.url;
        putLog.push(key);
        if (failCachePut) {
          putFailureCount++;
          throw new Error("Simulated Edge Cache put failure");
        }
        trackedPutKeys.add(key);
        return protoOrigPut.call(this, request, response);
      },
      configurable: true,
      writable: true,
    });
  }
}

function parsePauseSteps(headerVal) {
  if (!headerVal) return new Set();
  return new Set(
    headerVal
      .split(",")
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isInteger(n) && n > 0),
  );
}

function wrapDbForRequest(rawDb, request, env) {
  const headPauseSteps = parsePauseSteps(request.headers.get("x-test-pause-after-head"));
  const batchPauseSteps = parsePauseSteps(request.headers.get("x-test-pause-after-batch"));
  const countSealSql = request.headers.get("x-test-count-seal") === "1";
  if (!headPauseSteps.size && !batchPauseSteps.size && !countSealSql) return rawDb;

  const tag = request.headers.get("x-test-tag") || "req";
  const stmtToRaw = new WeakMap();
  const stmtToSql = new WeakMap();
  let headReadCount = 0;
  let batchCount = 0;

  function wrapStatement(rawStmt, sql) {
    const isPublishedHeadQuery =
      sql.includes("FROM published_state WHERE id=1") && sql.includes("meta_json");
    const wrapped = {
      bind(...values) {
        return wrapStatement(rawStmt.bind(...values), sql);
      },
      async first(colName) {
        const result = colName !== undefined ? await rawStmt.first(colName) : await rawStmt.first();
        if (isPublishedHeadQuery && result) {
          headReadCount++;
          if (headPauseSteps.has(headReadCount)) {
            const res = await fetch(
              `https://barrier.test/pause?kind=head&tag=${encodeURIComponent(tag)}&step=${headReadCount}&slot=${result.slot ?? ""}`,
            );
            await res.body?.cancel().catch(() => {});
          }
        }
        return result;
      },
      async all() {
        if (countSealSql && sql.includes("FROM rollups WHERE unit='day' AND at>=? AND at<?")) {
          sealFullScanCount++;
        }
        return rawStmt.all();
      },
      async run() {
        const out = await rawStmt.run();
        if (countSealSql && sql.includes("INSERT INTO sealed_periods") && (out?.meta?.changes ?? 0) > 0) {
          sealCommitCount++;
        }
        return out;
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
      const isReadPublishedHeadBatch =
        sqls.length === 2 &&
        sqls[0].includes("FROM published_state WHERE id=1") &&
        sqls[0].includes("meta_json") &&
        sqls[1].includes("FROM snapshots");
      const res = await rawDb.batch(rawStmts);
      if (isReadPublishedHeadBatch) {
        const pubRow = res[0]?.results?.[0];
        if (pubRow) {
          headReadCount++;
          if (headPauseSteps.has(headReadCount)) {
            const bRes = await fetch(
              `https://barrier.test/pause?kind=head&tag=${encodeURIComponent(tag)}&step=${headReadCount}&slot=${pubRow.slot ?? ""}`,
            );
            await bRes.body?.cancel().catch(() => {});
          }
        }
      } else {
        batchCount++;
        if (batchPauseSteps.has(batchCount)) {
          const pauseTarget = env.TEST_BARRIER
            ? env.TEST_BARRIER.fetch(
                `https://barrier.test/pause?kind=batch&tag=${encodeURIComponent(tag)}&step=${batchCount}`,
              )
            : fetch(
                `https://barrier.test/pause?kind=batch&tag=${encodeURIComponent(tag)}&step=${batchCount}`,
              );
          const bRes = await pauseTarget;
          await bRes.body?.cancel().catch(() => {});
        }
      }
      return res;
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

    if (url.pathname === "/__test/cache-stats") {
      return Response.json({
        putLog: [...putLog],
        trackedKeys: [...trackedPutKeys],
        failCachePut,
        putFailureCount,
      });
    }

    if (url.pathname === "/__test/cache-reset-log") {
      putLog.length = 0;
      putFailureCount = 0;
      return Response.json({ ok: true });
    }

    if (url.pathname === "/__test/cache-evict") {
      let deleted = 0;
      for (const key of [...trackedPutKeys]) {
        const ok = await caches.default.delete(key);
        if (ok) deleted++;
        trackedPutKeys.delete(key);
      }
      return Response.json({ deleted });
    }

    if (url.pathname === "/__test/cache-inspect") {
      const entries = [];
      for (const key of [...trackedPutKeys]) {
        const matched = await caches.default.match(key);
        if (!matched) continue;
        const body = await matched.json();
        entries.push({
          key,
          publishedSlot: body.publishedSlot ?? null,
          revision: body.revision ?? null,
          schemaVersion: body.schemaVersion ?? null,
          range: body.range ?? null,
        });
      }
      return Response.json({ entries });
    }

    if (url.pathname === "/__test/set-fail-put") {
      failCachePut = url.searchParams.get("on") === "1";
      return Response.json({ failCachePut });
    }

    if (url.pathname === "/__test/seal-stats") {
      return Response.json({ sealFullScanCount, sealCommitCount });
    }
    if (url.pathname === "/__test/seal-stats-reset") {
      sealFullScanCount = 0;
      sealCommitCount = 0;
      return Response.json({ ok: true });
    }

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
      return Response.json({ ok: true, now: testClock.now(), synthetic: fixedClockBaseMs !== null });
    }

    const wrappedDb = wrapDbForRequest(env.DB, request, env);
    const wrappedEnv = wrappedDb === env.DB ? env : { ...env, DB: wrappedDb };
    return prodWorker.fetch(request, wrappedEnv, ctx);
  },
};
