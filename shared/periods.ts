import type { HeartbeatSample, PeriodKey, PeriodMetric, TimelineBucket } from "./contracts.ts";

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
export const SLOT = 300_000;
const floor = (t: number, unit: number) => Math.floor(t / unit) * unit;
const percent = (n: number, total: number) =>
  total ? Math.round(10000 * n / total) / 100 : null;

export function cachedIso(ms: number, cache: Map<number, string>): string {
  let str = cache.get(ms);
  if (str === undefined) {
    str = new Date(ms).toISOString();
    cache.set(ms, str);
  }
  return str;
}

export interface Totals {
  at: number;
  n: number;
  down: number;
  degraded: number;
  timed: number;
  sum: number;
  min: number | null;
  max: number | null;
  code: number | null;
  downMinutes: number;
}

export function sampleTotals(s: HeartbeatSample): Totals {
  return {
    at: Date.parse(s.checkedAt), n: 1, down: Number(s.status === "down"),
    degraded: Number(s.status === "degraded"), timed: Number(s.latencyMs !== null),
    sum: s.latencyMs ?? 0, min: s.latencyMs, max: s.latencyMs, code: s.code, downMinutes: 0,
  };
}

function empty(at: number): Totals {
  return { at, n: 0, down: 0, degraded: 0, sum: 0, timed: 0, min: null, max: null, code: null, downMinutes: 0 };
}

// Sources are chronological. Never average a mix of daily and hourly averages.
function add(target: Totals, row: Totals) {
  target.n += row.n;
  target.down += row.down;
  target.degraded += row.degraded;
  target.timed += row.timed;
  target.sum += row.sum;
  target.downMinutes += row.downMinutes;
  if (row.min !== null) target.min = Math.min(target.min ?? Infinity, row.min);
  if (row.max !== null) target.max = Math.max(target.max ?? -Infinity, row.max);
  if (row.n) target.code = row.code;
}

export function dailyHistory(checks: HeartbeatSample[], minutes: Record<string, number>): Totals[] {
  const days = new Map<number, Totals>();
  for (const check of [...checks].reverse()) {
    const at = floor(Date.parse(check.checkedAt), DAY);
    const day = days.get(at) ?? empty(at);
    add(day, sampleTotals(check));
    days.set(at, day);
  }
  for (const [date, value] of Object.entries(minutes)) {
    const at = Date.parse(date);
    if (!Number.isFinite(at) || !(value > 0)) continue;
    const day = days.get(at) ?? empty(at);
    day.downMinutes = value;
    days.set(at, day);
  }
  return [...days.values()].sort((a, b) => a.at - b.at);
}

interface PeriodInput {
  slug: string;
  end: number; // exclusive
  first: number;
  liveStart?: number;
  days: Totals[];
  hours?: Totals[];
  samples?: HeartbeatSample[];
  isoCache?: Map<number, string>;
}

export function buildPeriods(input: PeriodInput) {
  const { slug, end, first, liveStart, days, hours, samples } = input;
  const isoCache = input.isoCache ?? new Map<number, string>();
  const iso = (ms: number) => cachedIso(ms, isoCache);
  const today = floor(end - 1, DAY);
  const firstDay = floor(first, DAY);
  const spanDays = Math.max(1, 1 + (today - firstDay) / DAY);
  const metrics = {} as Record<PeriodKey, PeriodMetric>;
  const timelines = {} as Record<PeriodKey, TimelineBucket[]>;

  function collect(key: PeriodKey, start: number, step: number, count: number, source: Totals[]) {
    const bins = Array.from({length: count}, (_, i) => empty(start + i * step));
    const whole = empty(start);
    const dailyEnd = liveStart === undefined ? Infinity : floor(liveStart, DAY);
    const observations = Array<number>(count).fill(0);
    const highFrequency = liveStart !== undefined && (key === "day" || key === "week");
    // Equal-day balance when a daily-rollup period straddles historic 1/day checks and live 288/day checks.
    const mixedGranularity = !highFrequency && liveStart !== undefined && firstDay < dailyEnd && start < dailyEnd && end > dailyEnd;
    let dayLatencySum = 0, dayLatencyCount = 0;
    let dayUptimeSum = 0, dayUptimeCount = 0;

    for (const row of source) {
      if (row.at < start || row.at >= end) continue;
      const index = Math.floor((row.at - start) / step);
      add(bins[index], row);
      // Extra checks on a historic day cannot fill a missing day in the same bin.
      observations[index] += row.at < dailyEnd
        ? Math.min(row.n, 1) : row.n;
      add(whole, row);
      if (mixedGranularity) {
        if (row.timed > 0) {
          dayLatencySum += row.sum / row.timed;
          dayLatencyCount += 1;
        }
        if (row.at < dailyEnd && row.downMinutes > 0) {
          dayUptimeSum += Math.max(0, 1440 - row.downMinutes) / 1440;
          dayUptimeCount += 1;
        } else if (row.n > 0) {
          dayUptimeSum += (row.n - row.down) / row.n;
          dayUptimeCount += 1;
        }
      }
    }

    let expected = 0, covered = 0;
    timelines[key] = bins.map((b, i) => {
      const until = Math.min(b.at + step, end);
      // Previous daily checks never count as missed five-minute checks.
      const daily = highFrequency ? 0 : Math.max(0,
        Math.ceil((Math.min(until, dailyEnd) - Math.max(firstDay, b.at)) / DAY));
      const live = liveStart === undefined ? 0 :
        Math.max(0, Math.ceil((until - Math.max(b.at, liveStart)) / SLOT));
      const planned = daily + live;
      expected += planned;
      const observed = Math.min(observations[i], planned);
      covered += observed;
      const status = b.downMinutes >= 60 || (b.n && b.down === b.n) ? "down"
        : b.down || b.degraded || b.downMinutes ? "degraded"
        : b.n ? "up" : planned ? "gap" : "unmonitored";
      const startAt = iso(b.at);
      const endAt = iso(until);
      return {
        id: slug + "-" + key + "-" + i,
        label: "", rangeLabel: "",
        startAt, endAt, status,
        uptimePct: b.downMinutes && daily && !live
          ? percent(Math.max(0, daily * 1440 - b.downMinutes), daily * 1440)
          : percent(b.n - b.down, b.n),
        coveragePct: percent(observed, planned),
        avgMs: b.timed ? Math.round(b.sum / b.timed) : null,
        maxMs: b.max, lastCode: b.code, sampleCount: b.n, expectedSamples: planned,
        downMinutes: b.downMinutes,
      };
    });
    const times = samples?.filter(s => Date.parse(s.checkedAt) >= start && Date.parse(s.checkedAt) < end)
      .flatMap(s => s.latencyMs === null ? [] : [s.latencyMs]).sort((a,b) => a - b);
    const percentile = (p: number) => times?.length ? times[Math.ceil(times.length * p) - 1] : null;
    metrics[key] = {
      uptimePct: mixedGranularity
        ? (dayUptimeCount ? Math.round(10000 * dayUptimeSum / dayUptimeCount) / 100 : null)
        : percent(whole.n - whole.down, whole.n),
      coveragePct: percent(covered, expected),
      avgMs: mixedGranularity
        ? (dayLatencyCount ? Math.round(dayLatencySum / dayLatencyCount) : null)
        : (whole.timed ? Math.round(whole.sum / whole.timed) : null),
      minMs: whole.min, maxMs: whole.max, p75Ms: percentile(0.75), p95Ms: percentile(0.95),
      sampleCount: whole.n, expectedSamples: expected,
    };
  }

  if (hours) {
    // UTC-aligned partitions, including the current partial partition.
    collect("day", floor(end - 1, HOUR) - 23 * HOUR, HOUR, 24, hours);
    collect("week", floor(end - 1, 6 * HOUR) - 27 * 6 * HOUR, 6 * HOUR, 28, hours);
  } else {
    collect("day", end - DAY, DAY, 1, (samples ?? []).map(sampleTotals).reverse());
    collect("week", today - 6 * DAY, DAY, 7, days);
  }
  collect("month", today - 29 * DAY, DAY, 30, days);
  const yearDays = Math.min(365, spanDays);
  const weekSize = Math.ceil(yearDays / 52);
  collect("year", today - (yearDays - 1) * DAY, weekSize * DAY, Math.ceil(yearDays / weekSize), days);
  const stepDays = Math.ceil(spanDays / 30);
  collect("all", firstDay, stepDays * DAY, Math.ceil(spanDays / stepDays), days);
  return { metrics, timelines };
}
