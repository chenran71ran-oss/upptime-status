import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startWorker } from "../local.mjs";
import { SLOT } from "../../shared/periods.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FAULT_WORKER_ENTRY = path.join(__dirname, "helpers", "fault-worker.mjs");

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createBarrierController() {
  const waiters = new Map();
  const releases = new Map();

  function keyOf(tag, step) {
    return `${tag}:${step}`;
  }

  function expectPause(tag, step) {
    const k = keyOf(tag, step);
    const entered = deferred();
    const release = deferred();
    waiters.set(k, entered);
    releases.set(k, release);
    return {
      entered: entered.promise,
      release: () => release.resolve(),
    };
  }

  async function handleBarrierRequest(request) {
    const u = new URL(request.url);
    const tag = u.searchParams.get("tag") || "req";
    const step = Number(u.searchParams.get("step") || "1");
    const slot = Number(u.searchParams.get("slot") || "0");
    const k = keyOf(tag, step);
    const entered = waiters.get(k);
    const release = releases.get(k);
    if (entered) entered.resolve({ tag, step, slot });
    if (release) await release.promise;
    return new Response("ok", { status: 200 });
  }

  return { expectPause, handleBarrierRequest };
}

// ============================================================================
// C1: Publish slot A; request reads slot A head and pauses on a deterministic barrier;
//     publish slot B while paused; resume -> strictly consistent A or B (never mixed),
//     plus double-advance exhaustion returns 503 + Cache-Control: no-store!
// ============================================================================
test("C1: head-change mid-request never mixes slots A & B; double advance returns 503 no-store", async (t) => {
  const barriers = createBarrierController();
  let embyFail = false;

  const { mf, worker } = await startWorker({
    entryPoint: FAULT_WORKER_ENTRY,
    seedHistory: false,
    async outboundService(request) {
      const url = new URL(request.url);
      if (url.hostname === "barrier.test") {
        return barriers.handleBarrierRequest(request);
      }
      const host = url.hostname.split(".")[0];
      const code =
        host === "emby" && embyFail ? 503 : host === "radar" ? 401 : host === "home" ? 302 : 200;
      return new Response(null, { status: code });
    },
  });
  t.after(() => mf.dispose());

  const slotA = Date.UTC(2026, 11, 29, 10, 0, 0);
  const slotB = slotA + SLOT;
  const slotC = slotA + 2 * SLOT;
  const slotD = slotA + 3 * SLOT;

  // Publish slot A (all up)
  assert.equal((await worker.scheduled({ scheduledTime: slotA, cron: "*/5 * * * *" })).outcome, "ok");

  // Start detail & overview(day) requests that pause immediately after reading head=slotA
  const detailPause = barriers.expectPause("c1-detail", 1);
  const overviewPause = barriers.expectPause("c1-overview", 1);

  const detailReq = worker.fetch("http://localhost/api/services/emby?range=day", {
    headers: { "x-test-pause-after-head": "1", "x-test-tag": "c1-detail" },
  });
  const overviewReq = worker.fetch("http://localhost/api/overview?range=day", {
    headers: { "x-test-pause-after-head": "1", "x-test-tag": "c1-overview" },
  });

  // Wait until BOTH requests have read head=slotA and are paused before db.batch()
  const [dEntered, oEntered] = await Promise.all([detailPause.entered, overviewPause.entered]);
  assert.equal(dEntered.slot, slotA);
  assert.equal(oEntered.slot, slotA);

  // While both requests are paused, publish slot B (with emby down!)
  embyFail = true;
  assert.equal((await worker.scheduled({ scheduledTime: slotB, cron: "*/5 * * * *" })).outcome, "ok");
  embyFail = false;

  // Resume both paused requests -> must detect head mismatch inside db.batch() and retry cleanly on slotB!
  detailPause.release();
  overviewPause.release();
  const [detailRes, overviewRes] = await Promise.all([detailReq, overviewReq]);
  assert.equal(detailRes.status, 200);
  assert.equal(overviewRes.status, 200);

  const detail = await detailRes.json();
  const overview = await overviewRes.json();

  // Strictly consistent slot B (never mixed A/B!)
  assert.equal(detail.publishedSlot, slotB);
  assert.equal(detail.service.status, "down");
  assert.equal(detail.service.metrics.day.sampleCount, 2);
  assert.equal(detail.series.length, detail.service.metrics.day.sampleCount);
  assert.equal(detail.incidents.filter((i) => i.state === "open").length, 1);

  assert.equal(overview.publishedSlot, slotB);
  assert.equal(overview.openIncidentCount, 1);
  const ovEmby = overview.services.find((s) => s.slug === "emby");
  assert.equal(ovEmby.status, "down");
  assert.equal(ovEmby.metric.sampleCount, 2);
});

test("C1 (exhaustion): two consecutive slot advances during single request returns 503 no-store (never mixed)", async (t) => {
  let stepCount = 0;
  const pause1Entered = deferred();
  const pause1Release = deferred();
  const pause2Entered = deferred();
  const pause2Release = deferred();

  const { mf, worker } = await startWorker({
    entryPoint: FAULT_WORKER_ENTRY,
    seedHistory: false,
    async outboundService(request) {
      const url = new URL(request.url);
      if (url.hostname === "barrier.test") {
        stepCount++;
        if (stepCount === 1) {
          pause1Entered.resolve();
          await pause1Release.promise;
        } else if (stepCount === 2) {
          pause2Entered.resolve();
          await pause2Release.promise;
        }
        return new Response("ok", { status: 200 });
      }
      const host = url.hostname.split(".")[0];
      const code = host === "radar" ? 401 : host === "home" ? 302 : 200;
      return new Response(null, { status: code });
    },
  });
  t.after(() => mf.dispose());

  const slotA = Date.UTC(2026, 11, 29, 10, 0, 0);
  const slotB = slotA + SLOT;
  const slotC = slotA + 2 * SLOT;

  assert.equal((await worker.scheduled({ scheduledTime: slotA, cron: "*/5 * * * *" })).outcome, "ok");

  const req = worker.fetch("http://localhost/api/services/emby?range=day", {
    headers: {
      "x-test-pause-after-head": "1",
      "x-test-pause-after-batch": "1",
      "x-test-tag": "exhaust",
    },
  });

  // Pause 1: right after reading head=slotA -> publish slotB
  await pause1Entered.promise;
  assert.equal((await worker.scheduled({ scheduledTime: slotB, cron: "*/5 * * * *" })).outcome, "ok");
  pause1Release.resolve();

  // Pause 2: right after batch 1 detected mismatch (upgraded activeHead to slotB), before attempt 2 -> publish slotC
  await pause2Entered.promise;
  assert.equal((await worker.scheduled({ scheduledTime: slotC, cron: "*/5 * * * *" })).outcome, "ok");
  pause2Release.resolve();

  const res = await req;
  assert.equal(res.status, 503);
  assert.equal(res.headers.get("cache-control"), "no-store");
});

// ============================================================================
// C2: Uncommitted slot B checks/rollups in SAME hour & SAME day while published_state
//     is still at slot A -> A sees ZERO trace of B across all 5 endpoints (including
//     trend.points last point); then collect(slotB) self-heals cleanly with 0 duplicates!
// ============================================================================
test("C2: uncommitted slot B in same hour/day is completely invisible to slot A; self-heal publishes B with zero duplicates", async (t) => {
  let probeCalls = 0;

  const { mf, db, worker } = await startWorker({
    entryPoint: FAULT_WORKER_ENTRY,
    seedHistory: false,
    async outboundService(request) {
      probeCalls++;
      const host = new URL(request.url).hostname.split(".")[0];
      const code = host === "radar" ? 401 : host === "home" ? 302 : 200;
      return new Response(null, { status: code });
    },
  });
  t.after(() => mf.dispose());

  // 10:00 UTC and 10:05 UTC: strictly SAME UTC hour (10:00) and SAME UTC day (2026-12-29)!
  const slotA = Date.UTC(2026, 11, 29, 10, 0, 0);
  const slotB = slotA + SLOT;

  // Advance test-only injected clock in lockstep with synthetic slotA (+10s elapsed)
  await worker.fetch(`http://localhost/__test/set-clock?now=${slotA + 10_000}`);
  assert.equal((await worker.scheduled({ scheduledTime: slotA, cron: "*/5 * * * *" })).outcome, "ok");
  assert.equal(probeCalls, 9);

  // Directly write slot B's checks into D1 (firing 0001 record_check trigger so rollups for the
  // SAME hour & SAME day, service_state, AND incidents now include slot B's 900ms down sample!)
  // while published_state remains at slot A!
  const allSlugs = (await db.prepare("SELECT slug FROM service_state ORDER BY slug").all()).results.map(
    (r) => r.slug,
  );
  assert.equal(allSlugs.length, 9);

  await db.batch(
    allSlugs.map((slug) => {
      const isEmby = slug === "emby";
      return db
        .prepare(
          `INSERT INTO checks(slug, slot, checked, code, ms, error, status, retry_code, retry_ms, retry_error)
           VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, NULL)`,
        )
        .bind(
          slug,
          slotB,
          slotB + 50,
          isEmby ? 503 : 200,
          isEmby ? 900 : 25,
          isEmby ? "down" : "up",
          isEmby ? 503 : null,
          isEmby ? 900 : null,
        );
    }),
  );

  // Confirm D1 raw tables actually contain B's polluted rollup & open incident while published_state is still A
  assert.equal(await db.prepare("SELECT slot FROM published_state WHERE id=1").first("slot"), slotA);
  assert.equal(await db.prepare("SELECT max(last_slot) FROM service_state").first("max(last_slot)"), slotB);
  const pollutedHour = await db
    .prepare("SELECT n, down, max FROM rollups WHERE slug='emby' AND unit='hour'")
    .first();
  const pollutedDay = await db
    .prepare("SELECT n, down, max FROM rollups WHERE slug='emby' AND unit='day'")
    .first();
  assert.equal(pollutedHour.n, 2);
  assert.equal(pollutedHour.down, 1);
  assert.equal(pollutedHour.max, 900);
  assert.equal(pollutedDay.n, 2);
  assert.equal(pollutedDay.down, 1);
  assert.equal(pollutedDay.max, 900);
  assert.equal(
    await db.prepare("SELECT count(*) FROM incidents WHERE slug='emby' AND closed IS NULL").first("count(*)"),
    1,
  );

  // Query ALL 5 required endpoints (none were cached for A beforehand, so all hit D1 live!)
  const [ovDay, ovMonth, detDay, detWeek, detMonth, incRes] = await Promise.all([
    worker.fetch("http://localhost/api/overview?range=day").then((r) => r.json()),
    worker.fetch("http://localhost/api/overview?range=month").then((r) => r.json()),
    worker.fetch("http://localhost/api/services/emby?range=day").then((r) => r.json()),
    worker.fetch("http://localhost/api/services/emby?range=week").then((r) => r.json()),
    worker.fetch("http://localhost/api/services/emby?range=month").then((r) => r.json()),
    worker.fetch("http://localhost/api/incidents").then((r) => r.json()),
  ]);

  // Verify A sees ZERO trace of B's avg, max (900ms), down status, incident, or sample!
  for (const [label, ov] of [
    ["overview?range=day", ovDay],
    ["overview?range=month", ovMonth],
  ]) {
    assert.equal(ov.publishedSlot, slotA, `${label}: publishedSlot must be A`);
    assert.equal(ov.openIncidentCount, 0, `${label}: must see 0 open incidents`);
    const emby = ov.services.find((s) => s.slug === "emby");
    assert.equal(emby.status, "up", `${label}: emby status must be up`);
    assert.equal(emby.metric.sampleCount, 1, `${label}: sampleCount must be 1`);
    assert.equal(emby.metric.uptimePct, 100, `${label}: uptimePct must be 100`);
    assert.ok(emby.metric.maxMs < 500, `${label}: maxMs (${emby.metric.maxMs}) must not include B's 900ms`);
    assert.ok(emby.metric.avgMs < 500, `${label}: avgMs (${emby.metric.avgMs}) must not include B's 900ms`);
    const lastBucket = emby.buckets.at(-1);
    assert.equal(lastBucket[0], "up", `${label}: tail bucket must be up`);
    assert.ok(lastBucket[4] < 500, `${label}: tail bucket maxMs must not include B's 900ms`);
  }

  for (const [label, det, range] of [
    ["detail?range=day", detDay, "day"],
    ["detail?range=week", detWeek, "week"],
    ["detail?range=month", detMonth, "month"],
  ]) {
    assert.equal(det.publishedSlot, slotA, `${label}: publishedSlot must be A`);
    assert.equal(det.service.status, "up", `${label}: service status must be up`);
    assert.equal(det.series.length, 1, `${label}: series must contain only A`);
    const m = det.service.metrics[range];
    assert.equal(m.sampleCount, 1, `${label}: sampleCount must be 1`);
    assert.equal(m.uptimePct, 100, `${label}: uptimePct must be 100`);
    assert.ok(m.maxMs < 500, `${label}: maxMs must not include B's 900ms`);
    assert.ok(m.avgMs < 500, `${label}: avgMs must not include B's 900ms`);
    assert.equal(det.incidents.filter((i) => i.state === "open").length, 0, `${label}: must see 0 open incidents`);
    if (det.trend) {
      // trend.points is newest-first; check EVERY point (especially newest point [0] and last point .at(-1))
      assert.ok(det.trend.points.length > 0, `${label}: trend.points must be non-empty`);
      for (const pt of det.trend.points) {
        assert.equal(pt.status, "up", `${label}: trend point must not leak B's down/degraded status`);
        assert.ok(pt.latencyMs < 500, `${label}: trend point latency (${pt.latencyMs}) must not leak B's 900ms`);
      }
    }
  }
  assert.equal(incRes.publishedSlot, slotA);
  assert.equal(incRes.incidents.filter((i) => i.state === "open").length, 0);

  // Now run collect() for slot B (self-heal publish) -> 0 re-probes, 0 duplicate checks, B appears cleanly!
  const callsBeforeSelfHeal = probeCalls;
  assert.equal((await worker.scheduled({ scheduledTime: slotB, cron: "*/5 * * * *" })).outcome, "ok");
  assert.equal(probeCalls, callsBeforeSelfHeal, "self-heal publish for slot B must make 0 outbound probes");
  assert.equal(await db.prepare("SELECT count(*) FROM checks").first("count(*)"), 18, "zero duplicate checks");
  assert.equal(
    await db.prepare("SELECT n FROM rollups WHERE slug='emby' AND unit='hour'").first("n"),
    2,
    "rollup n must stay 2 (not double-counted)",
  );

  // Re-query all 5 endpoints -> slot B now appears cleanly everywhere!
  const [ovDayB, ovMonthB, detDayB, detWeekB, detMonthB] = await Promise.all([
    worker.fetch("http://localhost/api/overview?range=day").then((r) => r.json()),
    worker.fetch("http://localhost/api/overview?range=month").then((r) => r.json()),
    worker.fetch("http://localhost/api/services/emby?range=day").then((r) => r.json()),
    worker.fetch("http://localhost/api/services/emby?range=week").then((r) => r.json()),
    worker.fetch("http://localhost/api/services/emby?range=month").then((r) => r.json()),
  ]);

  assert.equal(ovDayB.publishedSlot, slotB);
  assert.equal(ovDayB.openIncidentCount, 1);
  assert.equal(ovDayB.services.find((s) => s.slug === "emby").metric.maxMs, 900);
  assert.equal(ovMonthB.publishedSlot, slotB);
  assert.equal(ovMonthB.openIncidentCount, 1);
  assert.equal(ovMonthB.services.find((s) => s.slug === "emby").status, "down");
  assert.equal(detDayB.publishedSlot, slotB);
  assert.equal(detDayB.series.length, 2);
  assert.equal(detDayB.service.metrics.day.maxMs, 900);
  assert.equal(detWeekB.publishedSlot, slotB);
  assert.equal(detWeekB.trend.points[0].status, "degraded");
  assert.equal(detMonthB.publishedSlot, slotB);
  assert.equal(detMonthB.trend.points[0].status, "degraded");
});

test("C2 (adversarial): uncommitted slot B recovery closing an open incident must not leak into published slot A", async (t) => {
  let embyFail = true;

  const { mf, db, worker } = await startWorker({
    entryPoint: FAULT_WORKER_ENTRY,
    seedHistory: false,
    async outboundService(request) {
      const host = new URL(request.url).hostname.split(".")[0];
      const code =
        host === "emby" && embyFail ? 503 : host === "radar" ? 401 : host === "home" ? 302 : 200;
      return new Response(null, { status: code });
    },
  });
  t.after(() => mf.dispose());

  const slotA = Date.UTC(2026, 11, 29, 10, 0, 0);
  const slotB = slotA + SLOT;

  // Publish slot A with emby down -> 1 open incident at published slot A
  assert.equal((await worker.scheduled({ scheduledTime: slotA, cron: "*/5 * * * *" })).outcome, "ok");

  // Directly insert uncommitted slot B where emby recovers (status='up') -> record_check trigger sets
  // incidents.closed = slotB + 50 while published_state is STILL at slot A!
  const allSlugs = (await db.prepare("SELECT slug FROM service_state ORDER BY slug").all()).results.map(
    (r) => r.slug,
  );
  await db.batch(
    allSlugs.map((slug) =>
      db
        .prepare(
          `INSERT INTO checks(slug, slot, checked, code, ms, error, status, retry_code, retry_ms, retry_error)
           VALUES (?, ?, ?, 200, 25, NULL, 'up', NULL, NULL, NULL)`,
        )
        .bind(slug, slotB, slotB + 50),
    ),
  );
  assert.equal(await db.prepare("SELECT slot FROM published_state WHERE id=1").first("slot"), slotA);

  // Query endpoints at published slot A -> ALL must agree emby's incident is still OPEN at slot A!
  const [ovMonth, ovDay, detDay, incRes] = await Promise.all([
    worker.fetch("http://localhost/api/overview?range=month").then((r) => r.json()),
    worker.fetch("http://localhost/api/overview?range=day").then((r) => r.json()),
    worker.fetch("http://localhost/api/services/emby?range=day").then((r) => r.json()),
    worker.fetch("http://localhost/api/incidents").then((r) => r.json()),
  ]);

  assert.equal(ovMonth.publishedSlot, slotA);
  assert.equal(ovMonth.openIncidentCount, 1);
  assert.equal(ovDay.publishedSlot, slotA);
  assert.equal(
    ovDay.openIncidentCount,
    1,
    "overview?range=day at slot A must still see open incident closed only by uncommitted slot B",
  );
  assert.equal(detDay.publishedSlot, slotA);
  assert.equal(
    detDay.incidents.filter((i) => i.state === "open").length,
    1,
    "detail?range=day at slot A must not show future closedAt from uncommitted slot B",
  );
  assert.equal(incRes.publishedSlot, slotA);
  assert.equal(
    incRes.incidents.filter((i) => i.state === "open").length,
    1,
    "/api/incidents at slot A must not leak uncommitted slot B's incident closure",
  );
});

// ============================================================================
// C3: Two isolates + interleaved reads across A and B + concurrent /api/incidents
//     -> isolate headCache never downgrades from B to A, never stitches A onto B,
//        and Edge Cache keys strictly match their stored payload publishedSlot!
// ============================================================================
test("C3: interleaved late-returning A vs B across two isolates never downgrades headCache or poisons Edge Cache keys", async (t) => {
  const barriers = createBarrierController();
  let embyFail = false;

  const { mf, worker, secondaryWorker } = await startWorker({
    entryPoint: FAULT_WORKER_ENTRY,
    secondaryIsolate: true,
    seedHistory: false,
    async outboundService(request) {
      const url = new URL(request.url);
      if (url.hostname === "barrier.test") {
        return barriers.handleBarrierRequest(request);
      }
      const host = url.hostname.split(".")[0];
      const code =
        host === "emby" && embyFail ? 503 : host === "radar" ? 401 : host === "home" ? 302 : 200;
      return new Response(null, { status: code });
    },
  });
  t.after(() => mf.dispose());

  const slotA = Date.UTC(2026, 11, 29, 10, 0, 0);
  const slotB = slotA + SLOT;

  // Publish slot A via primary isolate
  assert.equal((await worker.scheduled({ scheduledTime: slotA, cron: "*/5 * * * *" })).outcome, "ok");

  // Start Request 1 on primary isolate: reads slot A completely inside db.batch(), then pauses BEFORE returning / caching!
  const lateAPause = barriers.expectPause("c3-late-a", 1);
  const lateAReq = worker.fetch("http://localhost/api/overview?range=day", {
    headers: { "x-test-pause-after-batch": "1", "x-test-tag": "c3-late-a" },
  });
  await lateAPause.entered;

  // While Request 1 is paused with A's data in flight, publish slot B on SECONDARY isolate (emby down)
  embyFail = true;
  assert.equal((await secondaryWorker.scheduled({ scheduledTime: slotB, cron: "*/5 * * * *" })).outcome, "ok");
  embyFail = false;

  // Concurrent reads on primary isolate (overview month + incidents) advance primary headCache to slot B!
  const [bOverview, bIncidents] = await Promise.all([
    worker.fetch("http://localhost/api/overview?range=month").then((r) => r.json()),
    worker.fetch("http://localhost/api/incidents").then((r) => r.json()),
  ]);
  assert.equal(bOverview.publishedSlot, slotB);
  assert.equal(bOverview.openIncidentCount, 1);
  assert.equal(bIncidents.publishedSlot, slotB);
  assert.equal(bIncidents.incidents.filter((i) => i.state === "open").length, 1);

  // Now release the late-returning A request!
  lateAPause.release();
  const lateARes = await lateAReq;
  assert.equal(lateARes.status, 200);
  const lateA = await lateARes.json();
  // Late A returns its own self-consistent slot A payload (never mixed!)
  assert.equal(lateA.publishedSlot, slotA);
  assert.equal(lateA.openIncidentCount, 0);
  assert.equal(lateA.services.find((s) => s.slug === "emby").status, "up");

  // Immediately verify primary isolate NEVER downgraded its headCache from B back to A!
  const [afterOvMonth, afterOvDay, afterInc, afterDet, secOvMonth] = await Promise.all([
    worker.fetch("http://localhost/api/overview?range=month").then((r) => r.json()),
    worker.fetch("http://localhost/api/overview?range=day").then((r) => r.json()),
    worker.fetch("http://localhost/api/incidents").then((r) => r.json()),
    worker.fetch("http://localhost/api/services/emby?range=day").then((r) => r.json()),
    secondaryWorker.fetch("http://localhost/api/overview?range=month").then((r) => r.json()),
  ]);
  for (const [name, payload] of [
    ["primary overview month", afterOvMonth],
    ["primary overview day", afterOvDay],
    ["primary incidents", afterInc],
    ["primary detail day", afterDet],
    ["secondary overview month", secOvMonth],
  ]) {
    assert.equal(payload.publishedSlot, slotB, `${name} must stay at slot B`);
  }
  assert.equal(afterOvMonth.services.find((s) => s.slug === "emby").status, "down");
  assert.equal(afterOvDay.services.find((s) => s.slug === "emby").status, "down");
  assert.equal(afterDet.series.length, 2);

  // Verify EVERY Edge Cache key written on primary isolate matches its stored body's publishedSlot!
  const inspected = await worker.fetch("http://localhost/__test/cache-inspect").then((r) => r.json());
  assert.ok(inspected.entries.length >= 4, "expected cached entries to inspect");
  for (const entry of inspected.entries) {
    const m = /slot=(\d+)/.exec(entry.key);
    assert.ok(m, `cache key must encode slot=: ${entry.key}`);
    assert.equal(
      Number(m[1]),
      entry.publishedSlot,
      `Edge Cache key slot=${m[1]} must strictly equal stored payload publishedSlot=${entry.publishedSlot}`,
    );
  }
});

// ============================================================================
// C4: Detail P75/P95 computation never mutates cached overview, other ranges, or /api/status
// ============================================================================
test("C4: detail P75/P95 computation never mutates cached overview, other ranges, or legacy /api/status", async (t) => {
  const { mf, worker } = await startWorker({
    entryPoint: FAULT_WORKER_ENTRY,
    seedHistory: false,
    async outboundService(request) {
      const host = new URL(request.url).hostname.split(".")[0];
      const code = host === "radar" ? 401 : host === "home" ? 302 : 200;
      return new Response(null, { status: code });
    },
  });
  t.after(() => mf.dispose());

  const slot0 = Date.UTC(2026, 11, 29, 10, 0, 0);
  assert.equal((await worker.scheduled({ scheduledTime: slot0, cron: "*/5 * * * *" })).outcome, "ok");
  assert.equal((await worker.scheduled({ scheduledTime: slot0 + SLOT, cron: "*/5 * * * *" })).outcome, "ok");

  // 1) Query detail?range=day (computes P75/P95)
  const detDay = await worker.fetch("http://localhost/api/services/emby?range=day").then((r) => r.json());
  assert.equal(typeof detDay.service.metrics.day.p75Ms, "number");
  assert.equal(typeof detDay.service.metrics.day.p95Ms, "number");
  assert.equal(detDay.service.metrics.week.p75Ms, null);
  assert.equal(detDay.service.metrics.month.p75Ms, null);

  // 2) Query detail?range=week -> day stays null on week response, week has P75/P95
  const detWeek = await worker.fetch("http://localhost/api/services/emby?range=week").then((r) => r.json());
  assert.equal(typeof detWeek.service.metrics.week.p75Ms, "number");
  assert.equal(typeof detWeek.service.metrics.week.p95Ms, "number");
  assert.equal(detWeek.service.metrics.day.p75Ms, null);
  assert.equal(detWeek.service.metrics.month.p75Ms, null);

  // 3) Query legacy /api/status -> all 5 ranges have p75Ms/p95Ms === null
  const st = await worker.fetch("http://localhost/api/status").then((r) => r.json());
  const stEmby = st.services.find((s) => s.slug === "emby");
  for (const r of ["day", "week", "month", "year", "all"]) {
    assert.equal(stEmby.metrics[r].p75Ms, null, `status.metrics.${r}.p75Ms must stay null`);
    assert.equal(stEmby.metrics[r].p95Ms, null, `status.metrics.${r}.p95Ms must stay null`);
  }

  // 4) Query /api/overview?range=day and month -> cached overview metrics completely unmutated
  for (const r of ["day", "month"]) {
    const ov = await worker.fetch(`http://localhost/api/overview?range=${r}`).then((r2) => r2.json());
    const emby = ov.services.find((s) => s.slug === "emby");
    assert.equal(emby.metric.p75Ms, null, `overview(${r}) p75Ms must remain null`);
    assert.equal(emby.metric.p95Ms, null, `overview(${r}) p95Ms must remain null`);
  }
});

// ============================================================================
// C5: Cold start (503 no-store -> 200), second isolate, Edge Cache eviction recovery,
//     caches.default.put throwing -> 200 cleanly, invalid slug/range/method -> no cache entries
// ============================================================================
test("C5: cold start, secondary isolate, cache eviction, cache.put failure tolerance, and zero-cache error routes", async (t) => {
  const { mf, worker, secondaryWorker } = await startWorker({
    entryPoint: FAULT_WORKER_ENTRY,
    secondaryIsolate: true,
    seedHistory: false,
    async outboundService(request) {
      const host = new URL(request.url).hostname.split(".")[0];
      const code = host === "radar" ? 401 : host === "home" ? 302 : 200;
      return new Response(null, { status: code });
    },
  });
  t.after(() => mf.dispose());

  // 1) Cold start before first publish -> 503 with Cache-Control: no-store
  for (const p of ["/api/overview?range=month", "/api/status", "/api/heartbeats", "/api/incidents", "/api/services/emby?range=day"]) {
    const res = await worker.fetch("http://localhost" + p);
    assert.equal(res.status, 503, `${p} before first publish must be 503`);
    assert.equal(res.headers.get("cache-control"), "no-store", `${p} 503 must be no-store`);
  }

  // 2) Invalid slug (404), invalid route (404), invalid range (400), invalid method (405) -> 0 cache entries
  assert.equal((await worker.fetch("http://localhost/api/services/does-not-exist")).status, 404);
  assert.equal((await worker.fetch("http://localhost/api/nonexistent")).status, 404);
  assert.equal((await worker.fetch("http://localhost/api/overview?range=bogus")).status, 400);
  assert.equal((await worker.fetch("http://localhost/api/services/emby?range=bogus")).status, 400);
  assert.equal((await worker.fetch("http://localhost/api/overview", { method: "POST" })).status, 405);
  assert.equal((await worker.fetch("http://localhost/api/status", { method: "PUT" })).status, 405);

  const statsBeforePublish = await worker.fetch("http://localhost/__test/cache-stats").then((r) => r.json());
  assert.equal(statsBeforePublish.putLog.length, 0, "503/400/404/405 must NEVER create Edge Cache entries");

  // 3) Publish slot 0 -> cold start recovers to 200 on primary AND secondary isolate
  const slot0 = Date.UTC(2026, 11, 29, 10, 0, 0);
  assert.equal((await worker.scheduled({ scheduledTime: slot0, cron: "*/5 * * * *" })).outcome, "ok");

  const primaryOv = await worker.fetch("http://localhost/api/overview?range=month").then((r) => r.json());
  const secondaryOv = await secondaryWorker.fetch("http://localhost/api/overview?range=month").then((r) => r.json());
  assert.equal(primaryOv.publishedSlot, slot0);
  assert.equal(secondaryOv.publishedSlot, slot0);
  assert.deepEqual(secondaryOv.services, primaryOv.services);

  // Verify invalid requests AFTER publish STILL do not add any cache entries
  await worker.fetch("http://localhost/__test/cache-reset-log");
  assert.equal((await worker.fetch("http://localhost/api/services/unknown-slug")).status, 404);
  assert.equal((await worker.fetch("http://localhost/api/overview?range=invalid")).status, 400);
  assert.equal((await worker.fetch("http://localhost/api/services/emby?range=day", { method: "POST" })).status, 405);
  assert.equal((await worker.fetch("http://localhost/api/incidents", { method: "PUT" })).status, 405);
  const statsAfterErrors = await worker.fetch("http://localhost/__test/cache-stats").then((r) => r.json());
  assert.equal(statsAfterErrors.putLog.length, 0, "post-publish 400/404/405 must NEVER write Edge Cache");

  // 4) Edge Cache eviction / miss recovery
  const detBeforeEvict = await worker.fetch("http://localhost/api/services/emby?range=day").then((r) => r.json());
  const evictRes = await worker.fetch("http://localhost/__test/cache-evict").then((r) => r.json());
  assert.ok(evictRes.deleted >= 1, "expected at least 1 Edge Cache entry evicted");

  const detAfterEvict = await worker.fetch("http://localhost/api/services/emby?range=day").then((r) => r.json());
  assert.equal(detAfterEvict.publishedSlot, slot0);
  assert.deepEqual(detAfterEvict.series, detBeforeEvict.series);

  // 5) Simulated caches.default.put throwing -> business read STILL returns 200 cleanly!
  await worker.fetch("http://localhost/__test/cache-evict");
  await worker.fetch("http://localhost/__test/cache-reset-log");
  await worker.fetch("http://localhost/__test/set-fail-put?on=1");

  const [ovUnderFailRes, detUnderFailRes] = await Promise.all([
    worker.fetch("http://localhost/api/overview?range=day"),
    worker.fetch("http://localhost/api/services/emby?range=day"),
  ]);
  assert.equal(ovUnderFailRes.status, 200, "overview must return 200 even when caches.default.put throws");
  assert.equal(detUnderFailRes.status, 200, "detail must return 200 even when caches.default.put throws");
  const ovUnderFail = await ovUnderFailRes.json();
  const detUnderFail = await detUnderFailRes.json();
  assert.equal(ovUnderFail.publishedSlot, slot0);
  assert.equal(detUnderFail.publishedSlot, slot0);

  const statsAfterFail = await worker.fetch("http://localhost/__test/cache-stats").then((r) => r.json());
  assert.ok(statsAfterFail.putFailureCount >= 2, `expected simulated cache.put failures >= 2, got ${statsAfterFail.putFailureCount}`);
  await worker.fetch("http://localhost/__test/set-fail-put?on=0");
});
