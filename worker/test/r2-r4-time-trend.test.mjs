import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { startWorker } from "../local.mjs";
import {
  DAY,
  HOUR,
  SLOT,
  buildSinglePeriod,
  buildWeightedTrendFromRollups,
  finalizeMetric,
  liveRollupToAccumulator,
} from "../../shared/periods.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FAULT_WORKER_ENTRY = path.join(__dirname, "helpers", "fault-worker.mjs");

// ============================================================================
// R2: Production real clock (ZERO clockOffset, ZERO +1ms shift, ZERO 10s heuristic)
// ============================================================================
test("R2: production scheduled handler never backdates checkedAt on 42s delayed trigger", async (t) => {
  const { mf, db, worker } = await startWorker({
    seedHistory: false,
    outboundService(req) {
      const host = new URL(req.url).hostname.split(".")[0];
      const code = host === "radar" ? 401 : host === "home" ? 302 : 200;
      return new Response(null, { status: code });
    },
  });
  t.after(() => mf.dispose());

  const started = Date.now();
  const scheduledTime = Math.floor((started - 42_000) / SLOT) * SLOT;
  const run = await worker.scheduled({ scheduledTime, cron: "*/5 * * * *" });
  assert.equal(run.outcome, "ok");
  const ended = Date.now();

  const rows = (await db.prepare("SELECT slug, slot, checked FROM checks").all()).results;
  assert.equal(rows.length, 9);
  for (const row of rows) {
    assert.equal(row.slot, scheduledTime);
    assert.ok(
      row.checked >= started && row.checked <= ended,
      `expected checked (${row.checked}) within [${started}, ${ended}] without backdating`,
    );
  }
});

test("R2: exact delay boundaries (0, 9999, 10001, 42000, 185000 ms) preserve true checkedAt without artificial +1ms", async (t) => {
  const delays = [0, 9_999, 10_001, 42_000, 185_000];
  for (const delayMs of delays) {
    const { mf, db, worker } = await startWorker({
      entryPoint: FAULT_WORKER_ENTRY,
      seedHistory: false,
      outboundService(req) {
        const host = new URL(req.url).hostname.split(".")[0];
        const code = host === "radar" ? 401 : host === "home" ? 302 : 200;
        return new Response(null, { status: code });
      },
    });
    try {
      const slot = Date.UTC(2026, 11, 29, 4, 0, 0);
      const wallStart = slot + delayMs;
      await worker.fetch(`http://localhost/__test/set-clock?now=${wallStart}`);
      const run = await worker.scheduled({ scheduledTime: slot, cron: "*/5 * * * *" });
      assert.equal(run.outcome, "ok");

      const rows = (await db.prepare("SELECT slug, slot, checked FROM checks").all()).results;
      const pub = await db
        .prepare("SELECT slot, cutoff_ms, generated_at, last_check_at FROM published_state WHERE id=1")
        .first();
      assert.equal(rows.length, 9);
      for (const row of rows) {
        assert.equal(row.slot, slot);
        // Must NEVER be shifted backwards before wallStart (and must allow exact delayMs=0 without artificial +1ms jump)
        assert.ok(
          row.checked >= wallStart && row.checked <= wallStart + 5_000,
          `delay=${delayMs}ms: checked=${row.checked} outside [${wallStart}, ${wallStart + 5_000}]`,
        );
      }
      assert.equal(pub.slot, slot);
      assert.equal(pub.last_check_at, Math.max(...rows.map((r) => r.checked)));
      assert.equal(pub.cutoff_ms, Math.min(slot + SLOT, Math.max(slot, pub.last_check_at)));
      assert.ok(pub.generated_at >= pub.last_check_at);
    } finally {
      await mf.dispose();
    }
  }
});

test("R2: cross-slot delayed execution separates statistical cutoffMs from event visibility watermark & rejects late slot after B", async (t) => {
  let failEmby = true;
  const { mf, db, worker } = await startWorker({
    entryPoint: FAULT_WORKER_ENTRY,
    seedHistory: false,
    async outboundService(req) {
      const host = new URL(req.url).hostname.split(".")[0];
      if (host === "emby" && failEmby) return new Response(null, { status: 503 });
      const code = host === "radar" ? 401 : host === "home" ? 302 : 200;
      return new Response(null, { status: code });
    },
  });
  t.after(() => mf.dispose());

  const slotA = Date.UTC(2026, 11, 29, 6, 0, 0);
  const slotB = slotA + SLOT;

  // Slot A starts 310s late (crosses into slot B's nominal time 06:05:10Z!) and opens an incident on emby
  await worker.fetch(`http://localhost/__test/set-clock?now=${slotA + 310_000}`);
  assert.equal((await worker.scheduled({ scheduledTime: slotA, cron: "*/5 * * * *" })).outcome, "ok");

  const pubA = await db
    .prepare("SELECT slot, cutoff_ms, last_check_at FROM published_state WHERE id=1")
    .first();
  assert.equal(pubA.slot, slotA);
  // Statistical weight boundary is capped at slotA + SLOT (300s full slot), while real last_check_at >= slotA + 310s!
  assert.equal(pubA.cutoff_ms, slotA + SLOT);
  assert.ok(pubA.last_check_at >= slotA + 310_000);

  // Even though incident.opened (> slotA + 310s) > pubA.cutoff_ms (slotA + 300s), it MUST remain visible in A!
  const [ovDayA, incA, detA] = await Promise.all([
    worker.fetch("http://localhost/api/overview?range=day").then((r) => r.json()),
    worker.fetch("http://localhost/api/incidents").then((r) => r.json()),
    worker.fetch("http://localhost/api/services/emby?range=day").then((r) => r.json()),
  ]);
  assert.equal(ovDayA.openIncidentCount, 1, "cross-slot delayed A must see its own open incident");
  assert.equal(incA.incidents.filter((i) => i.state === "open").length, 1);
  assert.equal(detA.incidents.filter((i) => i.state === "open").length, 1);

  // Now simulate uncommitted slot B recovery closing that incident at slotA + 325s (> A's per-slug watermark)
  const bChecked = pubA.last_check_at + 10_000;
  await db
    .prepare("INSERT INTO checks VALUES ('emby', ?, ?, 200, 30, NULL, 'up', NULL, NULL, NULL)")
    .bind(slotB, bChecked)
    .run();

  // Evict cache and verify slot A STILL sees the open incident and NEVER leaks B's closure!
  await worker.fetch("http://localhost/__test/cache-evict");
  const [ovDayAfterB, incAfterB, detAfterB] = await Promise.all([
    worker.fetch("http://localhost/api/overview?range=day").then((r) => r.json()),
    worker.fetch("http://localhost/api/incidents").then((r) => r.json()),
    worker.fetch("http://localhost/api/services/emby?range=day").then((r) => r.json()),
  ]);
  assert.equal(ovDayAfterB.openIncidentCount, 1, "uncommitted B recovery must remain invisible to A");
  assert.equal(incAfterB.incidents.filter((i) => i.state === "open").length, 1);
  assert.equal(detAfterB.incidents.filter((i) => i.state === "open").length, 1);

  // Now publish slot B cleanly -> incident closes
  failEmby = false;
  await worker.fetch(`http://localhost/__test/set-clock?now=${bChecked + 500}`);
  assert.equal((await worker.scheduled({ scheduledTime: slotB, cron: "*/5 * * * *" })).outcome, "ok");
  const incB = await worker.fetch("http://localhost/api/incidents").then((r) => r.json());
  assert.equal(incB.incidents.filter((i) => i.state === "open").length, 0);
  assert.equal(incB.incidents.filter((i) => i.state === "closed").length, 1);

  // Late older slot (slotA - SLOT) arriving after B MUST be rejected by OCC without touching B
  await worker.fetch(`http://localhost/__test/set-clock?now=${bChecked + 2_000}`);
  assert.equal((await worker.scheduled({ scheduledTime: slotA - SLOT, cron: "*/5 * * * *" })).outcome, "ok");
  assert.equal(await db.prepare("SELECT slot FROM published_state WHERE id=1").first("slot"), slotB);
});

// ============================================================================
// R4: Detail trend points share exact time-weighted MetricAccumulator with KPI & timeline
// ============================================================================
test("R4: real Worker detail trend.points, timeline bucket, and KPI all yield 22 / 45 / 91 ms at 0 / 60 / 300s tail", async (t) => {
  const day = Date.UTC(2026, 11, 29);
  const tailSlot = day + SLOT;
  const cases = [
    { elapsedSec: 0, expectedAvgMs: 22 },
    { elapsedSec: 60, expectedAvgMs: 45 },
    { elapsedSec: 300, expectedAvgMs: 91 },
  ];

  // First verify pure accumulator identity
  const row = { at: day, n: 2, down: 0, degraded: 0, timed: 2, sum: 182, min: 22, max: 160, code: 200, downMinutes: 0 };
  for (const c of cases) {
    const cutoff = tailSlot + c.elapsedSec * 1000;
    const tail = { slot: tailSlot, checked: cutoff, status: "up", latencyMs: 160, code: 200 };
    assert.equal(finalizeMetric(liveRollupToAccumulator(row, DAY, tailSlot, cutoff, tail)).avgMs, c.expectedAvgMs);
  }

  // Now verify real Worker HTTP JSON across month/week/all endpoints!
  for (const c of cases) {
    const { mf, db } = await startWorker({ seedHistory: false });
    try {
      const cutoff = tailSlot + c.elapsedSec * 1000;
      await db.batch([
        db.prepare("INSERT INTO checks VALUES ('emby', ?, ?, 200, 22, NULL, 'up', NULL, NULL, NULL)").bind(day, day + 100),
        db.prepare("INSERT INTO checks VALUES ('emby', ?, ?, 200, 160, NULL, 'up', NULL, NULL, NULL)").bind(tailSlot, cutoff),
        db.prepare(
          "INSERT INTO published_state(id, slot, revision, cutoff_ms, generated_at, last_check_at, meta_json) VALUES (1, ?, 1, ?, ?, ?, ?)",
        ).bind(
          tailSlot,
          cutoff,
          cutoff,
          cutoff,
          JSON.stringify({
            services: {
              emby: {
                firstDay: day,
                liveStart: day,
                lastSlot: tailSlot,
                status: "up",
                lastCheck: { checkedAt: new Date(cutoff).toISOString(), latencyMs: 160, code: 200 },
                tailCheck: { slot: tailSlot, checked: cutoff, status: "up", latencyMs: 160, code: 200 },
                openIncident: false,
              },
            },
          }),
        ),
      ]);

      const detMonth = await (await mf.dispatchFetch("http://localhost/api/services/emby?range=month")).json();
      assert.equal(detMonth.service.metrics.month.avgMs, c.expectedAvgMs, `elapsed=${c.elapsedSec}s KPI avgMs`);
      assert.equal(detMonth.service.timelines.month.at(-1).avgMs, c.expectedAvgMs, `elapsed=${c.elapsedSec}s bucket avgMs`);
      assert.equal(detMonth.trend.points[0].latencyMs, c.expectedAvgMs, `elapsed=${c.elapsedSec}s trend.points[0]`);

      const detWeek = await (await mf.dispatchFetch("http://localhost/api/services/emby?range=week")).json();
      assert.equal(detWeek.service.metrics.week.avgMs, c.expectedAvgMs, `elapsed=${c.elapsedSec}s week KPI`);
      assert.equal(detWeek.trend.points[0].latencyMs, c.expectedAvgMs, `elapsed=${c.elapsedSec}s week trend`);

      // Verify 24h (day) stays raw individual checks (NEVER averaged into a trend!)
      const detDay = await (await mf.dispatchFetch("http://localhost/api/services/emby?range=day")).json();
      assert.equal(detDay.trend, undefined, "24h detail must not average raw points into a trend");
      assert.deepEqual(
        detDay.series.map((s) => s.latencyMs),
        [160, 22],
      );
    } finally {
      await mf.dispose();
    }
  }
});

test("R4: historic+live merge (70ms, 97.92%, degraded), 0ms preservation, fault-only day, no-latency, UTC month boundary & >180 sparse UTC grouping", () => {
  const day0 = Date.UTC(2026, 0, 30); // Jan 30 -> crosses UTC month boundary into Feb!
  const day1 = day0 + DAY; // Jan 31 (liveStart)
  const endSlot = day1 + 287 * SLOT;
  const cutoff = endSlot + SLOT;

  const days = [
    // Historic day: 1 sample 120ms, authoritative 60 min down + 1 down sample (must NOT double-deduct!)
    { at: day0, n: 1, down: 1, degraded: 0, timed: 1, sum: 120, min: 120, max: 120, code: 503, downMinutes: 60 },
    // Full live day: 288 slots at 20ms, all up
    { at: day1, n: 288, down: 0, degraded: 0, timed: 288, sum: 288 * 20, min: 20, max: 20, code: 200, downMinutes: 0 },
  ];

  // Force 2-day grouping (maxPoints = 1) to verify merged trend point === merged period KPI === 70ms, degraded!
  const groupedTrend = buildWeightedTrendFromRollups({
    slug: "emby",
    unitMs: DAY,
    rollups: days,
    liveStart: day1,
    latestSlot: endSlot,
    cutoffMs: cutoff,
    maxPoints: 1,
  });
  const periodAll = buildSinglePeriod(
    { slug: "emby", end: cutoff, latestSlot: endSlot, first: day0, liveStart: day1, days },
    "all",
  );
  assert.equal(periodAll.metric.uptimePct, 97.92);
  assert.equal(periodAll.metric.avgMs, 70);
  assert.equal(groupedTrend.points.length, 1);
  assert.equal(groupedTrend.points[0].latencyMs, 70);
  assert.equal(groupedTrend.points[0].status, "degraded");

  // Special edge days: 0ms valid latency, fault-only historic day (n=0, downMinutes=30), all-timeout day (timed=0)
  const edgeBase = Date.UTC(2026, 1, 27); // crosses Feb -> Mar
  const edgeDays = [
    { at: edgeBase, n: 0, down: 0, degraded: 0, timed: 0, sum: 0, min: null, max: null, code: null, downMinutes: 30 },
    { at: edgeBase + DAY, n: 1, down: 0, degraded: 0, timed: 1, sum: 0, min: 0, max: 0, code: 200, downMinutes: 0 },
    { at: edgeBase + 2 * DAY, n: 3, down: 3, degraded: 0, timed: 0, sum: 0, min: null, max: null, code: null, downMinutes: 0 },
  ];
  const edgeTrend = buildWeightedTrendFromRollups({
    slug: "edge",
    unitMs: DAY,
    rollups: edgeDays,
    liveStart: edgeBase + 2 * DAY,
    latestSlot: edgeBase + 2 * DAY + 2 * SLOT,
    cutoffMs: edgeBase + 2 * DAY + 3 * SLOT,
    maxPoints: 180,
  });
  // DESC order: [all-timeout, 0ms valid, fault-only]
  assert.equal(edgeTrend.points.length, 3);
  assert.deepEqual(
    edgeTrend.points.map((p) => ({ status: p.status, ms: p.latencyMs })),
    [
      { status: "down", ms: null },
      { status: "up", ms: 0 },
      { status: "degraded", ms: null },
    ],
  );

  // Sparse sequence spanning 220 days (> 180 maxPoints) with a 150-day missing gap in the middle:
  // Grouping by fixed UTC calendar intervals MUST preserve the 150-day gap and NEVER compress or fabricate green points!
  const sparseStart = Date.UTC(2025, 0, 1);
  const sparseDays = [
    { at: sparseStart, n: 1, down: 0, degraded: 0, timed: 1, sum: 100, min: 100, max: 100, code: 200, downMinutes: 0 },
    { at: sparseStart + DAY, n: 1, down: 0, degraded: 0, timed: 1, sum: 140, min: 140, max: 140, code: 200, downMinutes: 0 },
    // 150-day empty gap here!
    { at: sparseStart + 218 * DAY, n: 288, down: 0, degraded: 0, timed: 288, sum: 288 * 40, min: 40, max: 40, code: 200, downMinutes: 0 },
    { at: sparseStart + 219 * DAY, n: 288, down: 0, degraded: 0, timed: 288, sum: 288 * 60, min: 60, max: 60, code: 200, downMinutes: 0 },
  ];
  const sparseTrend = buildWeightedTrendFromRollups({
    slug: "sparse",
    unitMs: DAY,
    rollups: sparseDays,
    liveStart: sparseStart + 218 * DAY,
    latestSlot: sparseStart + 219 * DAY + 287 * SLOT,
    cutoffMs: sparseStart + 220 * DAY,
    maxPoints: 180,
  });
  // Span = 220 days, maxPoints = 180 -> step = ceil(220/180) = 2 days -> ONLY 2 non-empty UTC intervals!
  assert.equal(sparseTrend.intervalSeconds, 2 * DAY / 1000);
  assert.equal(sparseTrend.points.length, 2, "empty 150-day gap must produce 0 fabricated points");
  assert.equal(sparseTrend.points[0].latencyMs, 50); // (40 + 60) / 2
  assert.equal(sparseTrend.points[1].latencyMs, 120); // (100 + 140) / 2
  const gapSpanDays = (Date.parse(sparseTrend.points[0].checkedAt) - Date.parse(sparseTrend.points[1].checkedAt)) / DAY;
  assert.equal(gapSpanDays, 218, "UTC timestamps must preserve the full 218-day separation across the gap");
});
