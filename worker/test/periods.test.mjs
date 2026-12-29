import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DAY,
  HOUR,
  SLOT,
  addAccumulator,
  buildPeriods,
  buildSealedPrefix,
  buildSinglePeriod,
  dailyHistory,
  emptyAccumulator,
  finalizeBucketTuple,
  finalizeMetric,
  historicDayToAccumulator,
  liveRollupToAccumulator,
  liveSlotToAccumulator,
  mergeAccumulators,
  resolveBucketStatus,
} from "../../shared/periods.ts";

function makeFullLiveDay(at, ms = 20, status = "up") {
  const n = 288;
  const down = status === "down" ? n : 0;
  const degraded = status === "degraded" ? n : 0;
  const timed = ms !== null ? n : 0;
  return {
    at,
    n,
    down,
    degraded,
    timed,
    sum: timed * (ms ?? 0),
    min: ms,
    max: ms,
    code: status === "down" ? 503 : 200,
    downMinutes: 0,
  };
}

function makeHistoricDay(at, { n = 1, down = 0, degraded = 0, ms = 20, code = 200, downMinutes = 0 } = {}) {
  const timed = ms !== null ? n : 0;
  return {
    at,
    n,
    down,
    degraded,
    timed,
    sum: timed * (ms ?? 0),
    min: ms,
    max: ms,
    code,
    downMinutes,
  };
}

function rollupFromChecks(unitMs, at, checks) {
  let n = 0;
  let down = 0;
  let degraded = 0;
  let timed = 0;
  let sum = 0;
  let min = null;
  let max = null;
  let code = null;
  for (const c of checks) {
    n++;
    if (c.status === "down") down++;
    else if (c.status === "degraded") degraded++;
    if (c.latencyMs !== null) {
      timed++;
      sum += c.latencyMs;
      min = min === null ? c.latencyMs : Math.min(min, c.latencyMs);
      max = max === null ? c.latencyMs : Math.max(max, c.latencyMs);
    }
    code = c.code;
  }
  return { at, n, down, degraded, timed, sum, min, max, code, downMinutes: 0 };
}

// ============================================================================
// Counterexample Case 1:
// Historic full day (1 sample, 120 ms, downMinutes=60) + next full live day
// (288 samples, 20 ms, all up) merged into ONE bucket
// -> uptimePct = 97.92, avgMs = 70, status = "degraded", sampleCount = 289
// Tested via BOTH pure accumulator merge AND a real 31-day `all` period!
// ============================================================================
test("Case 1: historic full day + full live day merged -> 97.92%, 70ms, degraded, 289 samples (pure & 31-day all)", () => {
  const day0 = Date.UTC(2026, 9, 1); // 2026-10-01T00:00:00Z
  const day1 = day0 + DAY;

  const historicRow = makeHistoricDay(day0, { n: 1, ms: 120, downMinutes: 60 });
  const liveRow = makeFullLiveDay(day1, 20, "up");

  // Part A: Pure accumulator merge
  const accHist = historicDayToAccumulator(historicRow);
  const accLive = liveRollupToAccumulator(liveRow, DAY, day1 + 287 * SLOT, day1 + DAY);
  const merged = mergeAccumulators(accHist, accLive);
  merged.planned = 1 + 288;

  const metric = finalizeMetric(merged);
  const tuple = finalizeBucketTuple(merged);
  assert.equal(metric.uptimePct, 97.92);
  assert.equal(metric.avgMs, 70);
  assert.equal(metric.minMs, 20);
  assert.equal(metric.maxMs, 120);
  assert.equal(metric.sampleCount, 289);
  assert.equal(resolveBucketStatus(merged), "degraded");
  assert.equal(tuple[0], "degraded");
  assert.equal(tuple[1], 97.92);
  assert.equal(tuple[3], 70);
  assert.equal(tuple[6], 289);
  assert.equal(tuple[8], 60);

  // Part B: Real 31-day `all` period triggering a cross-boundary 2-day bucket [day0, day2)
  // 31 days => stepDays = ceil(31/30) = 2 days => bucket 0 merges day0 (historic) + day1 (live)!
  const days = [historicRow, liveRow];
  for (let d = 2; d <= 30; d++) {
    days.push(makeFullLiveDay(day0 + d * DAY, 20, "up"));
  }
  const latestSlot = day0 + 30 * DAY + 287 * SLOT;
  const end = day0 + 31 * DAY;
  const out = buildSinglePeriod(
    {
      slug: "mixed-31d",
      first: day0,
      liveStart: day1,
      latestSlot,
      end,
      days,
      hours: [],
    },
    "all",
    true,
  );

  assert.equal(out.window.step, 2 * DAY);
  assert.equal(out.window.count, 16);
  const crossBucket = out.buckets[0];
  assert.equal(crossBucket.startAt, new Date(day0).toISOString());
  assert.equal(crossBucket.endAt, new Date(day0 + 2 * DAY).toISOString());
  assert.equal(crossBucket.uptimePct, 97.92);
  assert.equal(crossBucket.avgMs, 70);
  assert.equal(crossBucket.status, "degraded");
  assert.equal(crossBucket.sampleCount, 289);
  assert.equal(crossBucket.expectedSamples, 289);
  assert.equal(crossBucket.downMinutes, 60);
});

// ============================================================================
// Counterexample Case 2:
// Same historic day has BOTH a `down` sample AND authoritative `downMinutes = 10`
// -> uptimePct = 99.31 (1430/1440), NOT double-deducted, status = "degraded"
// ============================================================================
test("Case 2: historic day with down sample + authoritative downMinutes=10 -> 99.31%, degraded, no double deduction", () => {
  const day0 = Date.UTC(2026, 9, 10);

  // Single down sample + downMinutes=10
  const row1 = {
    at: day0,
    n: 1,
    down: 1,
    degraded: 0,
    timed: 0,
    sum: 0,
    min: null,
    max: null,
    code: 503,
    downMinutes: 10,
  };
  const acc1 = historicDayToAccumulator(row1);
  acc1.planned = 1;
  const m1 = finalizeMetric(acc1);
  assert.equal(m1.uptimePct, 99.31);
  assert.equal(m1.avgMs, null);
  assert.equal(m1.sampleCount, 1);
  assert.equal(resolveBucketStatus(acc1), "degraded");

  // Multi-sample (1 up + 1 down) + downMinutes=10 -> still exact 1430/1440 = 99.31%
  const row2 = {
    at: day0,
    n: 2,
    down: 1,
    degraded: 0,
    timed: 1,
    sum: 85,
    min: 85,
    max: 85,
    code: 503,
    downMinutes: 10,
  };
  const acc2 = historicDayToAccumulator(row2);
  acc2.planned = 1;
  const m2 = finalizeMetric(acc2);
  assert.equal(m2.uptimePct, 99.31);
  assert.equal(m2.avgMs, 85);
  assert.equal(resolveBucketStatus(acc2), "degraded");

  // End-to-end through buildPeriods
  const { metrics, timelines } = buildPeriods({
    slug: "hist-dm",
    first: day0,
    end: day0 + DAY,
    days: [row1],
  });
  const dayBucket = timelines.month.at(-1);
  assert.equal(dayBucket.uptimePct, 99.31);
  assert.equal(dayBucket.status, "degraded");
  assert.equal(metrics.month.uptimePct, 99.31);

  // Fault minutes only (n=0, downMinutes=30): retains fault evidence, generates no latency or sampleCount
  const faultOnlyRow = {
    at: day0,
    n: 0,
    down: 0,
    degraded: 0,
    timed: 0,
    sum: 0,
    min: null,
    max: null,
    code: null,
    downMinutes: 30,
  };
  const accFaultOnly = historicDayToAccumulator(faultOnlyRow);
  accFaultOnly.planned = 1;
  const mFaultOnly = finalizeMetric(accFaultOnly);
  assert.equal(mFaultOnly.uptimePct, 97.92);
  assert.equal(mFaultOnly.avgMs, null);
  assert.equal(mFaultOnly.minMs, null);
  assert.equal(mFaultOnly.maxMs, null);
  assert.equal(mFaultOnly.sampleCount, 0);
  assert.equal(resolveBucketStatus(accFaultOnly), "degraded");
});

// ============================================================================
// Counterexample Case 3:
// 29 full healthy days at 20 ms + today's 1 ended 5-min failed slot with 900 ms HTTP error
// -> uptimePct = 99.99 (100 * 41760 / 41765), avgMs = 20
// Replacing Day 1 between historic day and 288-slot live day yields IDENTICAL uptimePct & avgMs!
// ============================================================================
test("Case 3: 29 healthy days (20ms) + 1 ended 5m failed slot (900ms) -> 99.99%, 20ms; historic/live Day 1 swap is invariant", () => {
  const day0 = Date.UTC(2026, 9, 1);
  const today = day0 + 29 * DAY;
  const latestSlot = today;
  const end = today + SLOT; // 1 ended 5-min slot (300s)

  const todayFailedRow = {
    at: today,
    n: 1,
    down: 1,
    degraded: 0,
    timed: 1,
    sum: 900,
    min: 900,
    max: 900,
    code: 503,
    downMinutes: 0,
  };
  const tailCheck = {
    slot: today,
    checked: today + 200,
    status: "down",
    latencyMs: 900,
    code: 503,
  };

  // Config A: Day 0 is historic (1 sample, 20ms), Days 1..28 are full 288-slot live days (20ms)
  const daysWithHistoricDay0 = [
    makeHistoricDay(day0, { n: 1, ms: 20 }),
    ...Array.from({ length: 28 }, (_, i) => makeFullLiveDay(day0 + (i + 1) * DAY, 20)),
    todayFailedRow,
  ];
  const resHistoricDay0 = buildSinglePeriod(
    {
      slug: "svc",
      first: day0,
      liveStart: day0 + DAY,
      latestSlot,
      end,
      days: daysWithHistoricDay0,
      hours: [],
      tailCheck,
    },
    "month",
    true,
  );

  // Config B: Day 0 replaced with a 288-slot live day (20ms); Days 0..28 all live
  const daysWithLiveDay0 = [
    ...Array.from({ length: 29 }, (_, i) => makeFullLiveDay(day0 + i * DAY, 20)),
    todayFailedRow,
  ];
  const resLiveDay0 = buildSinglePeriod(
    {
      slug: "svc",
      first: day0,
      liveStart: day0,
      latestSlot,
      end,
      days: daysWithLiveDay0,
      hours: [],
      tailCheck,
    },
    "month",
    true,
  );

  // Config C: All 29 prior days are historic (1 sample each, 20ms), cutover on today
  const daysAllHistoricPrior = [
    ...Array.from({ length: 29 }, (_, i) => makeHistoricDay(day0 + i * DAY, { n: 1, ms: 20 })),
    todayFailedRow,
  ];
  const resAllHistoricPrior = buildSinglePeriod(
    {
      slug: "svc",
      first: day0,
      liveStart: today,
      latestSlot,
      end,
      days: daysAllHistoricPrior,
      hours: [],
      tailCheck,
    },
    "month",
    true,
  );

  for (const res of [resHistoricDay0, resLiveDay0, resAllHistoricPrior]) {
    assert.equal(res.metric.uptimePct, 99.99);
    assert.equal(res.metric.avgMs, 20);
    assert.equal(res.metric.minMs, 20);
    assert.equal(res.metric.maxMs, 900);
    const lastBucket = res.buckets.at(-1);
    assert.equal(lastBucket.status, "down");
    assert.equal(lastBucket.uptimePct, 0);
    assert.equal(lastBucket.avgMs, 900);
  }
  assert.equal(resHistoricDay0.metric.uptimePct, resLiveDay0.metric.uptimePct);
  assert.equal(resHistoricDay0.metric.avgMs, resLiveDay0.metric.avgMs);
});

// ============================================================================
// Counterexample Case 4:
// 1 full healthy day + today's failed slot elapsed 60s -> 86400/(86400+60)*100 = 99.93
// PLUS exact 0-second boundary (end === slot): partial tail weight = 0
// ============================================================================
test("Case 4: 1 full healthy day + 60s elapsed failed tail -> 99.93%, and exact 0-second tail boundary", () => {
  const day0 = Date.UTC(2026, 9, 10);
  const today = day0 + DAY;
  const healthyDay = makeFullLiveDay(day0, 20, "up");
  const todayFailed = {
    at: today,
    n: 1,
    down: 1,
    degraded: 0,
    timed: 1,
    sum: 500,
    min: 500,
    max: 500,
    code: 503,
    downMinutes: 0,
  };
  const tailCheck = {
    slot: today,
    checked: today + 60_000,
    status: "down",
    latencyMs: 500,
    code: 503,
  };

  // Part A: 60s elapsed on today's failed slot
  const out60 = buildSinglePeriod(
    {
      slug: "tail-60s",
      first: day0,
      liveStart: day0,
      latestSlot: today,
      end: today + 60_000,
      days: [healthyDay, todayFailed],
      hours: [],
      tailCheck,
    },
    "month",
    true,
  );
  assert.equal(out60.accumulator.availabilityWeight, 86_460);
  assert.equal(out60.accumulator.availableWeight, 86_400);
  assert.equal(out60.metric.uptimePct, 99.93);
  assert.equal(out60.metric.avgMs, 20);

  // Part B: Exact 0-second boundary alone (end === slot) -> 0 denominator returns null
  const outZeroAlone = buildSinglePeriod(
    {
      slug: "tail-0s-alone",
      first: today,
      liveStart: today,
      latestSlot: today,
      end: today,
      days: [todayFailed],
      hours: [todayFailed],
      tailCheck: { ...tailCheck, checked: today },
    },
    "day",
    true,
  );
  assert.equal(outZeroAlone.accumulator.availabilityWeight, 0);
  assert.equal(outZeroAlone.accumulator.latencyWeight, 0);
  assert.equal(outZeroAlone.metric.uptimePct, null);
  assert.equal(outZeroAlone.metric.avgMs, null);
  assert.equal(outZeroAlone.metric.sampleCount, 1);
  assert.equal(outZeroAlone.metric.expectedSamples, 1);
  assert.equal(outZeroAlone.buckets.at(-1).status, "down");
  assert.equal(outZeroAlone.buckets.at(-1).uptimePct, null);

  // Part C: Exact 0-second boundary combined with previous full healthy day
  // Does NOT add 300s weight to denominator!
  const outZeroCombined = buildSinglePeriod(
    {
      slug: "tail-0s-combined",
      first: day0,
      liveStart: day0,
      latestSlot: today,
      end: today,
      days: [healthyDay, todayFailed],
      hours: [],
      tailCheck: { ...tailCheck, checked: today },
    },
    "month",
    true,
  );
  assert.equal(outZeroCombined.accumulator.availabilityWeight, 86_400);
  assert.equal(outZeroCombined.accumulator.availableWeight, 86_400);
  assert.equal(outZeroCombined.metric.uptimePct, 100);
  assert.equal(outZeroCombined.metric.avgMs, 20);
  assert.equal(outZeroCombined.metric.sampleCount, 289);
  assert.equal(outZeroCombined.buckets.at(-1).status, "down");
  assert.equal(outZeroCombined.buckets.at(-1).uptimePct, null);
});

// ============================================================================
// Counterexample Case 5:
// 5 expected slots, 4 observed, 1 down (latencyMs: null)
// -> coveragePct = 80, uptimePct = 75, avgMs ignores null latency (not diluted by 0)
// ============================================================================
test("Case 5: 5 expected, 4 observed, 1 down with null latency -> coverage 80%, uptime 75%, avgMs undiluted", () => {
  const hour0 = Date.UTC(2026, 9, 10, 10, 0, 0);
  const rawSamples = [
    { id: "s-0", checkedAt: new Date(hour0 + 1_000).toISOString(), status: "up", code: 200, latencyMs: 100 },
    { id: "s-1", checkedAt: new Date(hour0 + SLOT + 1_000).toISOString(), status: "up", code: 200, latencyMs: 200 },
    { id: "s-2", checkedAt: new Date(hour0 + 2 * SLOT + 1_000).toISOString(), status: "down", code: null, latencyMs: null },
    // slot 3 missing (gap)
    { id: "s-4", checkedAt: new Date(hour0 + 4 * SLOT + 1_000).toISOString(), status: "up", code: 200, latencyMs: 300 },
  ];
  const hourRow = rollupFromChecks(HOUR, hour0, rawSamples);

  const out = buildSinglePeriod(
    {
      slug: "partial-5",
      first: hour0,
      liveStart: hour0,
      latestSlot: hour0 + 4 * SLOT,
      end: hour0 + 5 * SLOT,
      days: [],
      hours: [hourRow],
      samples: rawSamples,
      tailCheck: { slot: hour0 + 4 * SLOT, checked: hour0 + 4 * SLOT + 1_000, status: "up", latencyMs: 300, code: 200 },
    },
    "day",
    true,
  );

  assert.equal(out.metric.expectedSamples, 5);
  assert.equal(out.metric.sampleCount, 4);
  assert.equal(out.metric.coveragePct, 80);
  assert.equal(out.metric.uptimePct, 75);
  assert.equal(out.metric.avgMs, 200, "null latency from timeout must not dilute avgMs to 150");
  assert.equal(out.metric.minMs, 100);
  assert.equal(out.metric.maxMs, 300);
  assert.equal(out.metric.p75Ms, 300);
  assert.equal(out.metric.p95Ms, 300);
  assert.equal(out.buckets.at(-1).status, "degraded");
});

// ============================================================================
// Counterexample Case 6:
// UTC cutover at midday (12:00 UTC), duplicate samples on historic day, gap day,
// historic day aging out of 30d, leap day (2028-02-29), all-empty, all-timeout
// ============================================================================
test("Case 6a: UTC cutover at midday (12:00 UTC) does not overcount pre-cutover slots or days", () => {
  const day0 = Date.UTC(2026, 9, 1);
  const day1 = day0 + DAY;
  const day2 = day0 + 2 * DAY;
  const liveStart = day2 + 12 * HOUR; // midday 12:00 UTC

  // Right after 1st live slot at 12:00 UTC
  const days1 = [
    makeHistoricDay(day0, { n: 1, ms: 10 }),
    makeHistoricDay(day1, { n: 1, ms: 110 }),
    { at: day2, n: 1, down: 0, degraded: 0, timed: 1, sum: 180, min: 180, max: 180, code: 200, downMinutes: 0 },
  ];
  const { metrics: m1, timelines: t1 } = buildPeriods({
    slug: "cutover",
    first: day0,
    liveStart,
    latestSlot: liveStart,
    end: liveStart + SLOT,
    days: days1,
    hours: [{ at: liveStart, n: 1, down: 0, degraded: 0, timed: 1, sum: 180, min: 180, max: 180, code: 200, downMinutes: 0 }],
    tailCheck: { slot: liveStart, checked: liveStart + 100, status: "up", latencyMs: 180, code: 200 },
  });
  assert.equal(m1.day.expectedSamples, 1);
  assert.equal(m1.day.sampleCount, 1);
  assert.equal(m1.day.coveragePct, 100);
  assert.equal(m1.week.expectedSamples, 1);
  assert.equal(m1.month.expectedSamples, 3);
  assert.equal(m1.month.coveragePct, 100);
  assert.equal(t1.day[0].status, "unmonitored");
  assert.equal(t1.day.at(-1).status, "up");

  // At end of cutover day (12:00..24:00 = 144 slots, NOT 288!)
  const day2EndSlot = day2 + 23 * HOUR + 55 * 60_000;
  const day2FullHalf = {
    at: day2,
    n: 144,
    down: 0,
    degraded: 0,
    timed: 144,
    sum: 144 * 50,
    min: 50,
    max: 50,
    code: 200,
    downMinutes: 0,
  };
  const outEndOfCutover = buildSinglePeriod(
    {
      slug: "cutover",
      first: day0,
      liveStart,
      latestSlot: day2EndSlot,
      end: day2 + DAY,
      days: [days1[0], days1[1], day2FullHalf],
      hours: [],
    },
    "month",
    true,
  );
  assert.equal(outEndOfCutover.buckets.at(-1).expectedSamples, 144);
  assert.equal(outEndOfCutover.buckets.at(-1).sampleCount, 144);
  assert.equal(outEndOfCutover.metric.expectedSamples, 1 + 1 + 144);
  assert.equal(outEndOfCutover.metric.coveragePct, 100);
});

test("Case 6b: duplicate samples on historic day increase sampleCount only, never expectedSamples or other days' coverage", () => {
  const first = Date.UTC(2026, 9, 1);
  const samples = [
    { id: "c3", status: "up", checkedAt: new Date(first + 2 * DAY + 1_000).toISOString(), latencyMs: null, code: 200 },
    { id: "c2", status: "up", checkedAt: new Date(first + 12 * HOUR).toISOString(), latencyMs: 70, code: 200 },
    { id: "c1", status: "up", checkedAt: new Date(first + 6 * HOUR).toISOString(), latencyMs: 50, code: 200 },
    { id: "c0", status: "up", checkedAt: new Date(first + 1_000).toISOString(), latencyMs: 30, code: 200 },
  ];
  const days = dailyHistory(samples, {});
  const { metrics, timelines } = buildPeriods({
    slug: "dup-hist",
    first,
    end: first + 2 * DAY + 2_000,
    days,
    samples,
  });

  // Last 4 buckets of week: [unmonitored, day0(3 samples), day1(gap), day2(1 sample)]
  assert.deepEqual(
    timelines.week.slice(-4).map((b) => b.status),
    ["unmonitored", "up", "gap", "up"],
  );
  const day0Bucket = timelines.week.at(-3);
  assert.equal(day0Bucket.expectedSamples, 1);
  assert.equal(day0Bucket.sampleCount, 3);
  assert.equal(day0Bucket.coveragePct, 100);
  assert.equal(day0Bucket.avgMs, 50);

  const gapBucket = timelines.week.at(-2);
  assert.equal(gapBucket.status, "gap");
  assert.equal(gapBucket.expectedSamples, 1);
  assert.equal(gapBucket.sampleCount, 0);
  assert.equal(gapBucket.coveragePct, 0);

  // Total across 3 planned historic days: 2 days observed out of 3 -> 66.67%, sampleCount = 4
  assert.equal(metrics.week.expectedSamples, 3);
  assert.equal(metrics.week.sampleCount, 4);
  assert.equal(metrics.week.coveragePct, 66.67);
  assert.equal(metrics.week.avgMs, 50);
  assert.equal(metrics.week.minMs, 30);
  assert.equal(metrics.week.maxMs, 70);
  assert.equal(metrics.week.p75Ms, 70);
  assert.equal(metrics.week.p95Ms, 70);
});

test("Case 6c: historic day aging out of 30d window leaves month purely live while all retains history", () => {
  const day0 = Date.UTC(2026, 9, 1);
  const days = [makeHistoricDay(day0, { n: 1, ms: 120, downMinutes: 60 })];
  for (let d = 1; d <= 30; d++) {
    days.push(makeFullLiveDay(day0 + d * DAY, 20, "up"));
  }
  const latestSlot = day0 + 30 * DAY + 287 * SLOT;
  const end = day0 + 31 * DAY;

  const monthOut = buildSinglePeriod(
    { slug: "aging", first: day0, liveStart: day0 + DAY, latestSlot, end, days, hours: [] },
    "month",
    true,
  );
  // Month covers days 1..30 only -> Day 0 has aged out
  assert.equal(monthOut.window.start, day0 + DAY);
  assert.equal(monthOut.metric.uptimePct, 100);
  assert.equal(monthOut.metric.avgMs, 20);
  assert.equal(monthOut.metric.minMs, 20);
  assert.equal(monthOut.metric.maxMs, 20);
  assert.equal(monthOut.metric.sampleCount, 30 * 288);
  assert.equal(monthOut.metric.expectedSamples, 30 * 288);

  // All covers days 0..30 -> Day 0 still contributes
  const allOut = buildSinglePeriod(
    { slug: "aging", first: day0, liveStart: day0 + DAY, latestSlot, end, days, hours: [] },
    "all",
    true,
  );
  assert.equal(allOut.window.start, day0);
  assert.ok(allOut.metric.uptimePct < 100);
  assert.equal(allOut.metric.maxMs, 120);
  assert.equal(allOut.metric.sampleCount, 1 + 30 * 288);
});

test("Case 6d: leap day 2028-02-29 handled accurately across month window", () => {
  const feb1 = Date.UTC(2028, 1, 1); // 2028 is a leap year
  const feb29 = Date.UTC(2028, 1, 29);
  const mar1 = Date.UTC(2028, 2, 1);
  assert.equal(mar1 - feb1, 29 * DAY);

  const days = [];
  for (let d = 0; d < 30; d++) {
    const at = feb1 + d * DAY;
    if (at === feb29) {
      days.push(makeHistoricDay(at, { n: 1, ms: 90, downMinutes: 120 }));
    } else {
      days.push(makeHistoricDay(at, { n: 1, ms: 30, downMinutes: 0 }));
    }
  }

  const out = buildSinglePeriod(
    { slug: "leap", first: feb1, end: mar1 + DAY, days },
    "month",
    true,
  );
  assert.equal(out.buckets.length, 30);
  const leapBucket = out.buckets[28];
  assert.equal(leapBucket.startAt, "2028-02-29T00:00:00.000Z");
  assert.equal(leapBucket.endAt, "2028-03-01T00:00:00.000Z");
  assert.equal(leapBucket.status, "degraded");
  assert.equal(leapBucket.uptimePct, 91.67); // 1320/1440
  assert.equal(leapBucket.avgMs, 90);
  assert.equal(out.buckets[29].startAt, "2028-03-01T00:00:00.000Z");
});

test("Case 6e & 6f: all-empty and all-timeout produce exact null metrics without synthetic zeros", () => {
  const day0 = Date.UTC(2026, 9, 10);

  // All-empty with planned > 0
  const emptyPlanned = buildSinglePeriod(
    {
      slug: "empty",
      first: day0,
      liveStart: day0,
      latestSlot: day0 + 3 * SLOT,
      end: day0 + 4 * SLOT,
      days: [],
      hours: [],
      samples: [],
    },
    "day",
    true,
  );
  assert.equal(emptyPlanned.metric.uptimePct, null);
  assert.equal(emptyPlanned.metric.coveragePct, 0);
  assert.equal(emptyPlanned.metric.avgMs, null);
  assert.equal(emptyPlanned.metric.minMs, null);
  assert.equal(emptyPlanned.metric.maxMs, null);
  assert.equal(emptyPlanned.metric.p75Ms, null);
  assert.equal(emptyPlanned.metric.p95Ms, null);
  assert.equal(emptyPlanned.metric.sampleCount, 0);
  assert.equal(emptyPlanned.metric.expectedSamples, 4);
  assert.equal(emptyPlanned.buckets.at(-1).status, "gap");

  // All-empty with planned === 0 (before first monitoring timestamp)
  const emptyUnplanned = buildSinglePeriod(
    { slug: "empty0", first: day0, end: day0, days: [], samples: [] },
    "day",
    true,
  );
  assert.equal(emptyUnplanned.metric.uptimePct, null);
  assert.equal(emptyUnplanned.metric.coveragePct, null);
  assert.equal(emptyUnplanned.metric.expectedSamples, 0);

  // All-timeout (latencyMs: null on every sample)
  const timeoutSamples = Array.from({ length: 4 }, (_, i) => ({
    id: `t-${i}`,
    checkedAt: new Date(day0 + i * SLOT + 5_000).toISOString(),
    status: "down",
    code: null,
    latencyMs: null,
    errorType: "TimeoutError",
  }));
  const timeoutHour = rollupFromChecks(HOUR, day0, timeoutSamples);
  const allTimeout = buildSinglePeriod(
    {
      slug: "timeout",
      first: day0,
      liveStart: day0,
      latestSlot: day0 + 3 * SLOT,
      end: day0 + 4 * SLOT,
      days: [],
      hours: [timeoutHour],
      samples: timeoutSamples,
      tailCheck: { slot: day0 + 3 * SLOT, checked: day0 + 3 * SLOT + 5_000, status: "down", latencyMs: null, code: null },
    },
    "day",
    true,
  );
  assert.equal(allTimeout.metric.uptimePct, 0);
  assert.equal(allTimeout.metric.coveragePct, 100);
  assert.equal(allTimeout.metric.avgMs, null);
  assert.equal(allTimeout.metric.minMs, null);
  assert.equal(allTimeout.metric.maxMs, null);
  assert.equal(allTimeout.metric.p75Ms, null);
  assert.equal(allTimeout.metric.p95Ms, null);
  assert.equal(allTimeout.metric.sampleCount, 4);
  assert.equal(allTimeout.buckets.at(-1).status, "down");
});

// ============================================================================
// Cross-granularity identity test:
// Merging raw MetricAccumulator across finer buckets MUST equal direct aggregation
// over the exact same window (day / week / month) AND sealedPrefix equivalence!
// ============================================================================
test("Cross-granularity identity: raw 5-min accumulators === hourly === 6h === daily rollups & sealedPrefix", () => {
  const startDay = Date.UTC(2026, 9, 1); // 8 full days + partial 9th day
  const totalDays = 9;
  const latestSlot = startDay + 8 * DAY + 3 * HOUR + 2 * SLOT; // Day 8, 03:10 UTC
  const cutoffMs = latestSlot + 120_000; // partial tail slot elapsed 120s

  // Deterministically generate raw 5-min checks with varied latencies, degraded, down, timeout, and gaps
  const rawChecks = [];
  const hourBucketsMap = new Map();
  const dayBucketsMap = new Map();
  for (let slot = startDay; slot <= latestSlot; slot += SLOT) {
    const idx = Math.floor((slot - startDay) / SLOT);
    if (idx % 97 === 13) continue; // deterministic gap

    let status = "up";
    let latencyMs = 20 + ((idx * 17) % 180);
    let code = 200;
    if (idx % 73 === 7) {
      status = "down";
      latencyMs = null;
      code = null;
    } else if (idx % 61 === 5) {
      status = "down";
      latencyMs = 850;
      code = 503;
    } else if (idx % 43 === 3) {
      status = "degraded";
      latencyMs = 420;
      code = 502;
    }

    const checked = slot === latestSlot ? cutoffMs : slot + 50;
    const item = { slot, checked, checkedAt: new Date(checked).toISOString(), status, latencyMs, code };
    rawChecks.push(item);

    const hAt = Math.floor(slot / HOUR) * HOUR;
    if (!hourBucketsMap.has(hAt)) hourBucketsMap.set(hAt, []);
    hourBucketsMap.get(hAt).push(item);

    const dAt = Math.floor(slot / DAY) * DAY;
    if (!dayBucketsMap.has(dAt)) dayBucketsMap.set(dAt, []);
    dayBucketsMap.get(dAt).push(item);
  }

  const hours = [...hourBucketsMap.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([at, list]) => rollupFromChecks(HOUR, at, list));
  const days = [...dayBucketsMap.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([at, list]) => rollupFromChecks(DAY, at, list));

  const lastCheck = rawChecks.at(-1);
  const tailCheck = {
    slot: lastCheck.slot,
    checked: lastCheck.checked,
    status: lastCheck.status,
    latencyMs: lastCheck.latencyMs,
    code: lastCheck.code,
  };

  function assertAccEqual(actual, expected, label) {
    assert.equal(actual.availabilityWeight, expected.availabilityWeight, `${label}: availabilityWeight`);
    assert.equal(actual.availableWeight, expected.availableWeight, `${label}: availableWeight`);
    assert.equal(actual.latencyWeight, expected.latencyWeight, `${label}: latencyWeight`);
    assert.equal(actual.latencyWeightedSum, expected.latencyWeightedSum, `${label}: latencyWeightedSum`);
    assert.equal(actual.sampleCount, expected.sampleCount, `${label}: sampleCount`);
    assert.equal(actual.min, expected.min, `${label}: min`);
    assert.equal(actual.max, expected.max, `${label}: max`);
    assert.equal(actual.hasDown, expected.hasDown, `${label}: hasDown`);
    assert.equal(actual.hasDegraded, expected.hasDegraded, `${label}: hasDegraded`);
    assert.equal(actual.hasUp, expected.hasUp, `${label}: hasUp`);
  }

  // Verify day (hourly), week (6h from hourly), month (daily) against direct 5-min accumulation
  for (const key of ["day", "week", "month"]) {
    const out = buildSinglePeriod(
      {
        slug: "identity",
        first: startDay,
        liveStart: startDay,
        latestSlot,
        end: cutoffMs,
        days,
        hours,
        tailCheck,
      },
      key,
      false,
    );

    const direct = emptyAccumulator();
    for (const c of rawChecks) {
      if (c.slot >= out.window.start && c.slot < out.window.slotLimit) {
        addAccumulator(direct, liveSlotToAccumulator(c, c.slot, latestSlot, cutoffMs));
      }
    }
    assertAccEqual(out.accumulator, direct, `period=${key}`);
  }

  // Verify single UTC day (Day 3): 288-slot direct === 24 hourly rollups merged === 1 daily rollup
  const day3Start = startDay + 3 * DAY;
  const day3End = day3Start + DAY;
  const directDay3 = emptyAccumulator();
  for (const c of rawChecks) {
    if (c.slot >= day3Start && c.slot < day3End) {
      addAccumulator(directDay3, liveSlotToAccumulator(c, c.slot, latestSlot, cutoffMs));
    }
  }
  const mergedHoursDay3 = emptyAccumulator();
  for (const h of hours) {
    if (h.at >= day3Start && h.at < day3End) {
      addAccumulator(mergedHoursDay3, liveRollupToAccumulator(h, HOUR, latestSlot, cutoffMs, tailCheck));
    }
  }
  const dailyRowDay3 = days.find((d) => d.at === day3Start);
  const dailyAccDay3 = liveRollupToAccumulator(dailyRowDay3, DAY, latestSlot, cutoffMs, tailCheck);
  assertAccEqual(mergedHoursDay3, directDay3, "day3 hourly vs direct");
  assertAccEqual(dailyAccDay3, directDay3, "day3 daily vs direct");

  // Verify buildSealedPrefix produces bit-for-bit identical output for `year` and `all`
  for (const key of ["year", "all"]) {
    const full = buildSinglePeriod(
      { slug: "sealed", first: startDay, liveStart: startDay, latestSlot, end: cutoffMs, days, hours: [], tailCheck },
      key,
      false,
    );
    const sealed = buildSealedPrefix({
      key,
      first: startDay,
      cutoffMs,
      latestSlotMs: latestSlot,
      liveStart: startDay,
      days: days.filter((d) => d.at < startDay + 8 * DAY),
    });
    const withSealed = buildSinglePeriod(
      {
        slug: "sealed",
        first: startDay,
        liveStart: startDay,
        latestSlot,
        end: cutoffMs,
        days: days.filter((d) => d.at >= startDay + 8 * DAY),
        hours: [],
        tailCheck,
        sealedPrefix: sealed,
      },
      key,
      false,
    );
    assert.deepEqual(withSealed.metric, full.metric, `sealed ${key} metric mismatch`);
    assert.deepEqual(withSealed.tuples, full.tuples, `sealed ${key} tuples mismatch`);
  }
});

// ============================================================================
// Tail-rollup partial-slot reconstruction test:
// liveRollupToAccumulator subtracting excess weight (300 - wTail) preserves
// exact min, max, availability weights, and latency weights across all tail states.
// ============================================================================
test("Tail-rollup partial-slot reconstruction preserves exact min/max and weights across tail variants", () => {
  const hour0 = Date.UTC(2026, 9, 10, 14, 0, 0);
  const baseChecks = [
    { slot: hour0, checked: hour0 + 50, checkedAt: new Date(hour0 + 50).toISOString(), status: "up", latencyMs: 40, code: 200 },
    { slot: hour0 + SLOT, checked: hour0 + SLOT + 50, checkedAt: new Date(hour0 + SLOT + 50).toISOString(), status: "up", latencyMs: 80, code: 200 },
    { slot: hour0 + 2 * SLOT, checked: hour0 + 2 * SLOT + 50, checkedAt: new Date(hour0 + 2 * SLOT + 50).toISOString(), status: "degraded", latencyMs: 120, code: 502 },
  ];

  const tailSlot = hour0 + 3 * SLOT;
  const variants = [
    { name: "new max latency (90s)", elapsedSec: 90, status: "up", latencyMs: 500, code: 200 },
    { name: "new min latency (45s)", elapsedSec: 45, status: "up", latencyMs: 5, code: 200 },
    { name: "down with null latency (60s)", elapsedSec: 60, status: "down", latencyMs: null, code: null },
    { name: "down with 900ms HTTP error (150s)", elapsedSec: 150, status: "down", latencyMs: 900, code: 503 },
    { name: "degraded tail (10s)", elapsedSec: 10, status: "degraded", latencyMs: 250, code: 500 },
    { name: "exact 0-second tail (0s)", elapsedSec: 0, status: "down", latencyMs: 700, code: 504 },
  ];

  for (const v of variants) {
    const cutoffMs = tailSlot + v.elapsedSec * 1000;
    const tail = {
      slot: tailSlot,
      checked: cutoffMs,
      checkedAt: new Date(cutoffMs).toISOString(),
      status: v.status,
      latencyMs: v.latencyMs,
      code: v.code,
    };
    const allChecks = [...baseChecks, tail];
    const hourRow = rollupFromChecks(HOUR, hour0, allChecks);

    // Direct sum of 4 individual liveSlotToAccumulator calls
    const direct = emptyAccumulator();
    for (const c of allChecks) {
      addAccumulator(direct, liveSlotToAccumulator(c, c.slot, tailSlot, cutoffMs));
    }

    // Reconstructed from hour rollup + tailCheck
    const reconstructed = liveRollupToAccumulator(hourRow, HOUR, tailSlot, cutoffMs, tail);

    assert.equal(reconstructed.availabilityWeight, direct.availabilityWeight, `${v.name}: availabilityWeight`);
    assert.equal(reconstructed.availableWeight, direct.availableWeight, `${v.name}: availableWeight`);
    assert.equal(reconstructed.latencyWeight, direct.latencyWeight, `${v.name}: latencyWeight`);
    assert.equal(reconstructed.latencyWeightedSum, direct.latencyWeightedSum, `${v.name}: latencyWeightedSum`);
    assert.equal(reconstructed.min, direct.min, `${v.name}: min`);
    assert.equal(reconstructed.max, direct.max, `${v.name}: max`);
    assert.equal(reconstructed.sampleCount, direct.sampleCount, `${v.name}: sampleCount`);
    assert.equal(reconstructed.hasDown, direct.hasDown, `${v.name}: hasDown`);
    assert.equal(reconstructed.hasDegraded, direct.hasDegraded, `${v.name}: hasDegraded`);
    assert.equal(reconstructed.hasUp, direct.hasUp, `${v.name}: hasUp`);
    assert.equal(reconstructed.lastCode, direct.lastCode, `${v.name}: lastCode`);
  }
});
