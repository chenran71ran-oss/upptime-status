import assert from "node:assert/strict";
import { test } from "node:test";
import { buildPeriods, dailyHistory, DAY } from "../../shared/periods.ts";

const first = Date.UTC(2026, 10, 1);
const check = (day, ms) => ({
  status: "up", checkedAt: new Date(first + DAY * day).toISOString(), latencyMs: ms, code: 200,
});

test("daily history distinguishes missing, pre-monitoring and extra samples", () => {
  const samples = [check(2, null), check(0.5, 70), check(0, 30)];
  const days = dailyHistory(samples, {});
  const { metrics, timelines } = buildPeriods({
    slug: "sample", first, end: first + 2 * DAY + 1, days, samples,
  });
  assert.deepEqual(timelines.week.slice(-4).map(b => b.status), ["unmonitored", "up", "gap", "up"]);
  assert.equal(metrics.week.coveragePct, 66.67);
  assert.equal(metrics.week.p95Ms, 70);
  assert.equal(metrics.week.avgMs, 50);
  assert.equal(metrics.day.avgMs, null);
  const long = buildPeriods({ slug: "sample", first, end: first + 31 * DAY, days, samples });
  assert.equal(long.metrics.all.coveragePct, 6.45);
  assert.equal(long.metrics.day.uptimePct, null);
  assert.equal(long.metrics.day.coveragePct, 0);
});

test("a new high-frequency service does not owe five-minute checks before cutover", () => {
  const liveStart = first + 2 * DAY + 12 * 3600000;
  const days = dailyHistory([check(2.5, 180), check(1, 110), check(0, 10)], {});
  const { metrics, timelines } = buildPeriods({
    slug: "sample", first, end: liveStart + 1, days, liveStart, hours: [{ ...days[2], at: liveStart }],
  });
  assert.equal(metrics.day.sampleCount, 1);
  assert.equal(metrics.week.expectedSamples, 1);
  assert.equal(metrics.month.expectedSamples, 3);
  assert.equal(metrics.month.avgMs, 100);
  assert.equal(metrics.month.coveragePct, 100);
  assert.equal(timelines.day[0].status, "unmonitored");
  assert.equal(timelines.day.at(-1).status, "up");
});

test("mixed historic daily and high-frequency live days stay equally weighted in 30d metrics", () => {
  const liveStart = first + DAY + 12 * 3600000;
  const isoCache = new Map();
  const days = [
    { at: first, n: 1, down: 0, degraded: 0, timed: 1, sum: 120, min: 120, max: 120, code: 200, downMinutes: 0 },
    { at: first + DAY, n: 288, down: 0, degraded: 0, timed: 288, sum: 288 * 20, min: 10, max: 40, code: 200, downMinutes: 0 },
  ];
  const { metrics, timelines } = buildPeriods({
    slug: "mixed", first, end: liveStart + 288 * 300_000, days, liveStart,
    hours: [{ ...days[1], at: liveStart }], isoCache,
  });
  // Equal-day weight: (120 + 20) / 2 = 70 ms instead of (120 + 288*20)/289 = 20 ms
  assert.equal(metrics.month.avgMs, 70);
  assert.equal(metrics.month.uptimePct, 100);
  assert.ok(isoCache.size > 0);
  assert.ok(/^\d{4}-\d{2}-\d{2}T/.test(timelines.month[0].startAt));
});
