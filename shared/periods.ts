import type {
  BucketStatus,
  HeartbeatSample,
  PeriodKey,
  PeriodMetric,
  ServiceStatus,
  TimelineBucket,
  TimelineBucketTupleV3,
  TimeSpanTupleV3,
} from "./contracts.ts";

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
export const SLOT = 300_000;
export const DAY_SECONDS = 86_400;
export const SLOT_SECONDS = 300;

export const floor = (t: number, unit: number): number => Math.floor(t / unit) * unit;

const round2 = (v: number): number => Math.round(v * 100) / 100;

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

/**
 * Pure associative, commutative intermediate accumulator (time weight unit: seconds).
 * Merging disjoint sub-windows equals direct accumulation over their union.
 */
export interface MetricAccumulator {
  availabilityWeight: number;
  availableWeight: number;
  latencyWeight: number;
  latencyWeightedSum: number;
  planned: number;
  observed: number;
  sampleCount: number;
  min: number | null;
  max: number | null;
  hasDown: boolean;
  hasDegraded: boolean;
  hasUp: boolean;
  downMinutes: number;
  lastCode: number | null;
  lastSampleAt: number;
}

export interface TailCheckInput {
  slot: number;
  checked?: number;
  status: ServiceStatus;
  latencyMs: number | null;
  code: number | null;
}

export interface PeriodWindow {
  key: PeriodKey;
  start: number;
  end: number;
  slotLimit: number;
  step: number;
  count: number;
  highFrequency: boolean;
  today: number;
  firstDay: number;
  dailyEnd: number;
}

export function emptyAccumulator(): MetricAccumulator {
  return {
    availabilityWeight: 0,
    availableWeight: 0,
    latencyWeight: 0,
    latencyWeightedSum: 0,
    planned: 0,
    observed: 0,
    sampleCount: 0,
    min: null,
    max: null,
    hasDown: false,
    hasDegraded: false,
    hasUp: false,
    downMinutes: 0,
    lastCode: null,
    lastSampleAt: -Infinity,
  };
}

export function addAccumulator(target: MetricAccumulator, b: MetricAccumulator): void {
  const takeBCode = b.sampleCount > 0 && b.lastSampleAt >= target.lastSampleAt;
  target.availabilityWeight += b.availabilityWeight;
  target.availableWeight += b.availableWeight;
  target.latencyWeight += b.latencyWeight;
  target.latencyWeightedSum += b.latencyWeightedSum;
  target.planned += b.planned;
  target.observed += b.observed;
  target.sampleCount += b.sampleCount;
  if (b.min !== null) {
    target.min = target.min === null ? b.min : Math.min(target.min, b.min);
  }
  if (b.max !== null) {
    target.max = target.max === null ? b.max : Math.max(target.max, b.max);
  }
  target.hasDown = target.hasDown || b.hasDown;
  target.hasDegraded = target.hasDegraded || b.hasDegraded;
  target.hasUp = target.hasUp || b.hasUp;
  target.downMinutes += b.downMinutes;
  if (takeBCode) {
    target.lastCode = b.lastCode;
    target.lastSampleAt = b.lastSampleAt;
  } else if (b.lastSampleAt > target.lastSampleAt) {
    target.lastSampleAt = b.lastSampleAt;
  }
}

export function mergeAccumulators(a: MetricAccumulator, b: MetricAccumulator): MetricAccumulator {
  const out = { ...a };
  addAccumulator(out, b);
  return out;
}

export function sampleTotals(s: HeartbeatSample): Totals {
  const validLatency = typeof s.latencyMs === "number" && Number.isFinite(s.latencyMs) && s.latencyMs >= 0
    ? s.latencyMs
    : null;
  return {
    at: Date.parse(s.checkedAt),
    n: 1,
    down: Number(s.status === "down"),
    degraded: Number(s.status === "degraded"),
    timed: Number(validLatency !== null),
    sum: validLatency ?? 0,
    min: validLatency,
    max: validLatency,
    code: s.code,
    downMinutes: 0,
  };
}

function emptyTotals(at: number): Totals {
  return { at, n: 0, down: 0, degraded: 0, timed: 0, sum: 0, min: null, max: null, code: null, downMinutes: 0 };
}

function addTotals(target: Totals, row: Totals): void {
  target.n += row.n;
  target.down += row.down;
  target.degraded += row.degraded;
  target.timed += row.timed;
  target.sum += row.sum;
  target.downMinutes += row.downMinutes;
  if (row.min !== null) target.min = target.min === null ? row.min : Math.min(target.min, row.min);
  if (row.max !== null) target.max = target.max === null ? row.max : Math.max(target.max, row.max);
  if (row.n) target.code = row.code;
}

export function dailyHistory(checks: HeartbeatSample[], minutes: Record<string, number>): Totals[] {
  const days = new Map<number, Totals>();
  for (const check of [...checks].reverse()) {
    const ts = Date.parse(check.checkedAt);
    if (!Number.isFinite(ts)) continue;
    const at = floor(ts, DAY);
    const day = days.get(at) ?? emptyTotals(at);
    addTotals(day, sampleTotals(check));
    days.set(at, day);
  }
  for (const [date, value] of Object.entries(minutes)) {
    const at = Date.parse(date);
    if (!Number.isFinite(at) || !(value > 0)) continue;
    const dayStart = floor(at, DAY);
    const day = days.get(dayStart) ?? emptyTotals(dayStart);
    day.downMinutes = Math.min(1440, value);
    days.set(dayStart, day);
  }
  return [...days.values()].sort((a, b) => a.at - b.at);
}

/**
 * Representative duration in seconds for a high-frequency 5-minute slot.
 * Completed slots (< latestSlotMs) carry 300s; the active tail slot carries [0, 300]s
 * elapsed up to the fixed published cutoffMs.
 */
export function slotWeightSec(slotMs: number, latestSlotMs: number, cutoffMs: number): number {
  if (slotMs < latestSlotMs) return SLOT_SECONDS;
  return Math.min(SLOT_SECONDS, Math.max(0, (cutoffMs - slotMs) / 1000));
}

/**
 * Converts a historical daily rollup (at < dailyEnd) into a time-weighted MetricAccumulator.
 * - Authoritative downMinutes > 0 deducts directly from 86,400s (never double-deducted with down samples).
 * - Sparse daily samples without downMinutes form a day-level estimate weighted at 86,400s.
 * - Zero-evidence historical days are excluded from availability/latency denominators.
 */
export function historicDayToAccumulator(row: Totals): MetricAccumulator {
  const acc = emptyAccumulator();
  const dm = Number.isFinite(row.downMinutes) && row.downMinutes > 0
    ? Math.min(1440, row.downMinutes)
    : 0;
  const n = Math.max(0, Math.trunc(row.n || 0));
  const down = Math.min(n, Math.max(0, Math.trunc(row.down || 0)));
  const degraded = Math.min(n - down, Math.max(0, Math.trunc(row.degraded || 0)));
  const timed = Math.min(n, Math.max(0, Math.trunc(row.timed || 0)));
  const up = n - down - degraded;
  const sum = Number.isFinite(row.sum) && row.sum >= 0 ? row.sum : 0;

  acc.observed = Math.min(n, 1);
  acc.sampleCount = n;
  acc.downMinutes = dm;

  if (timed > 0) {
    acc.latencyWeight = DAY_SECONDS;
    acc.latencyWeightedSum = (sum / timed) * DAY_SECONDS;
    acc.min = typeof row.min === "number" && Number.isFinite(row.min) ? row.min : null;
    acc.max = typeof row.max === "number" && Number.isFinite(row.max) ? row.max : null;
  }

  if (n > 0) {
    acc.lastCode = row.code;
    acc.lastSampleAt = row.at;
  }

  if (dm > 0) {
    acc.availabilityWeight = DAY_SECONDS;
    acc.availableWeight = Math.max(0, DAY_SECONDS - dm * 60);
    acc.hasDown = true;
    acc.hasDegraded = degraded > 0;
    acc.hasUp = up > 0 || acc.availableWeight > 0;
  } else if (n > 0) {
    acc.availabilityWeight = DAY_SECONDS;
    acc.availableWeight = DAY_SECONDS * ((n - down) / n);
    acc.hasDown = down > 0;
    acc.hasDegraded = degraded > 0;
    acc.hasUp = up > 0;
  }

  return acc;
}

/**
 * Converts a single live high-frequency 5-minute check into a MetricAccumulator.
 */
export function liveSlotToAccumulator(
  sample: Pick<HeartbeatSample, "status" | "latencyMs" | "code" | "checkedAt">,
  slotMs: number,
  latestSlotMs: number,
  cutoffMs: number,
): MetricAccumulator {
  const acc = emptyAccumulator();
  const w = slotWeightSec(slotMs, latestSlotMs, cutoffMs);
  const validLatency =
    typeof sample.latencyMs === "number" && Number.isFinite(sample.latencyMs) && sample.latencyMs >= 0
      ? sample.latencyMs
      : null;

  acc.availabilityWeight = w;
  acc.availableWeight = sample.status !== "down" ? w : 0;
  if (validLatency !== null) {
    acc.latencyWeight = w;
    acc.latencyWeightedSum = validLatency * w;
    acc.min = validLatency;
    acc.max = validLatency;
  }
  acc.observed = 1;
  acc.sampleCount = 1;
  acc.hasDown = sample.status === "down";
  acc.hasDegraded = sample.status === "degraded";
  acc.hasUp = sample.status === "up";
  acc.lastCode = sample.code;
  const ts = Date.parse(sample.checkedAt);
  acc.lastSampleAt = Number.isFinite(ts) ? ts : slotMs;
  return acc;
}

/**
 * Converts a live D1 rollup (hour or day, at >= dailyEnd) into a MetricAccumulator.
 * Adjusts only the excess weight (300 - wTail) when the rollup contains the partial tail slot,
 * preserving exact non-invertible min/max without double-counting the tail check.
 */
export function liveRollupToAccumulator(
  row: Totals,
  unitMs: number,
  latestSlotMs: number,
  cutoffMs: number,
  tailCheck?: TailCheckInput,
): MetricAccumulator {
  const acc = emptyAccumulator();
  const n = Math.max(0, Math.trunc(row.n || 0));
  if (n === 0) return acc;

  const down = Math.min(n, Math.max(0, Math.trunc(row.down || 0)));
  const degraded = Math.min(n - down, Math.max(0, Math.trunc(row.degraded || 0)));
  const timed = Math.min(n, Math.max(0, Math.trunc(row.timed || 0)));
  const up = n - down - degraded;
  const sum = Number.isFinite(row.sum) && row.sum >= 0 ? row.sum : 0;

  const hasTail = Boolean(
    tailCheck &&
      tailCheck.slot === latestSlotMs &&
      row.at <= tailCheck.slot &&
      tailCheck.slot < row.at + unitMs,
  );
  const wTail = hasTail ? slotWeightSec(latestSlotMs, latestSlotMs, cutoffMs) : SLOT_SECONDS;
  const deltaW = hasTail ? Math.max(0, SLOT_SECONDS - wTail) : 0;
  const tailNotDown = hasTail && tailCheck!.status !== "down";
  const tailValidLatency =
    hasTail &&
    typeof tailCheck!.latencyMs === "number" &&
    Number.isFinite(tailCheck!.latencyMs) &&
    tailCheck!.latencyMs >= 0
      ? tailCheck!.latencyMs
      : null;

  acc.availabilityWeight = Math.max(0, n * SLOT_SECONDS - deltaW);
  acc.availableWeight = Math.max(0, (n - down) * SLOT_SECONDS - (tailNotDown ? deltaW : 0));
  if (timed > 0) {
    acc.latencyWeight = Math.max(0, timed * SLOT_SECONDS - (tailValidLatency !== null ? deltaW : 0));
    acc.latencyWeightedSum = Math.max(
      0,
      sum * SLOT_SECONDS - (tailValidLatency !== null ? tailValidLatency * deltaW : 0),
    );
    acc.min = typeof row.min === "number" && Number.isFinite(row.min) ? row.min : null;
    acc.max = typeof row.max === "number" && Number.isFinite(row.max) ? row.max : null;
  }

  acc.observed = n;
  acc.sampleCount = n;
  acc.hasDown = down > 0;
  acc.hasDegraded = degraded > 0;
  acc.hasUp = up > 0;
  acc.downMinutes = 0;
  acc.lastCode = row.code;
  acc.lastSampleAt = hasTail && tailCheck?.checked ? tailCheck.checked : row.at + unitMs - 1;
  return acc;
}

export function resolveBucketStatus(acc: MetricAccumulator): BucketStatus {
  if (acc.sampleCount === 0 && acc.availabilityWeight === 0) {
    return acc.planned > 0 ? "gap" : "unmonitored";
  }
  const hasFault =
    acc.hasDown ||
    acc.hasDegraded ||
    (acc.availabilityWeight > 0 && acc.availableWeight < acc.availabilityWeight);

  if (
    acc.availableWeight === 0 &&
    acc.hasDown &&
    ((!acc.hasUp && !acc.hasDegraded) || (acc.downMinutes >= 1440 && !acc.hasUp))
  ) {
    return "down";
  }
  if (hasFault) return "degraded";
  return "up";
}

export function computeNearestRankPercentile(sortedAsc: number[], p: number): number | null {
  if (!sortedAsc.length) return null;
  const idx = Math.max(0, Math.min(sortedAsc.length - 1, Math.ceil(sortedAsc.length * p) - 1));
  return sortedAsc[idx];
}

export function finalizeMetric(
  acc: MetricAccumulator,
  rawLatenciesAsc?: number[] | null,
): PeriodMetric {
  const uptimePct =
    acc.availabilityWeight > 0
      ? round2((100 * acc.availableWeight) / acc.availabilityWeight)
      : null;
  const coveragePct =
    acc.planned > 0
      ? round2(Math.min(100, (100 * Math.min(acc.observed, acc.planned)) / acc.planned))
      : null;
  const avgMs =
    acc.latencyWeight > 0 ? Math.round(acc.latencyWeightedSum / acc.latencyWeight) : null;
  const p75Ms = rawLatenciesAsc ? computeNearestRankPercentile(rawLatenciesAsc, 0.75) : null;
  const p95Ms = rawLatenciesAsc ? computeNearestRankPercentile(rawLatenciesAsc, 0.95) : null;

  return {
    uptimePct,
    coveragePct,
    avgMs,
    minMs: acc.min,
    maxMs: acc.max,
    p75Ms,
    p95Ms,
    sampleCount: acc.sampleCount,
    expectedSamples: acc.planned,
  };
}

export function finalizeBucketTuple(acc: MetricAccumulator): TimelineBucketTupleV3 {
  const status = resolveBucketStatus(acc);
  const uptimePct =
    acc.availabilityWeight > 0
      ? round2((100 * acc.availableWeight) / acc.availabilityWeight)
      : null;
  const coveragePct =
    acc.planned > 0
      ? round2(Math.min(100, (100 * Math.min(acc.observed, acc.planned)) / acc.planned))
      : null;
  const avgMs =
    acc.latencyWeight > 0 ? Math.round(acc.latencyWeightedSum / acc.latencyWeight) : null;

  return [
    status,
    uptimePct,
    coveragePct,
    avgMs,
    acc.max,
    acc.lastCode,
    acc.sampleCount,
    acc.planned,
    acc.downMinutes,
  ];
}

export function hydrateBucketTuple(
  slug: string,
  key: PeriodKey,
  index: number,
  span: TimeSpanTupleV3,
  tuple: TimelineBucketTupleV3,
  isoCache: Map<number, string>,
): TimelineBucket {
  const [startMs, endMs] = span;
  const [status, uptimePct, coveragePct, avgMs, maxMs, lastCode, sampleCount, expectedSamples, downMinutes] = tuple;
  const startAt = cachedIso(startMs, isoCache);
  const endAt = cachedIso(endMs, isoCache);
  return {
    id: `${slug}-${key}-${index}`,
    label: "",
    rangeLabel: "",
    startAt,
    endAt,
    status,
    uptimePct,
    coveragePct,
    avgMs,
    maxMs,
    lastCode,
    sampleCount,
    expectedSamples,
    downMinutes,
  };
}

/**
 * Resolves exact UTC left-closed right-open [start, end) window & bucket partition for a PeriodKey.
 */
export function getPeriodWindow(
  key: PeriodKey,
  params: {
    first: number;
    cutoffMs: number;
    latestSlotMs?: number;
    liveStart?: number;
    hasHighFreqSource: boolean;
  },
): PeriodWindow {
  const { first, cutoffMs, liveStart, hasHighFreqSource } = params;
  const latestSlotMs =
    params.latestSlotMs ??
    (liveStart !== undefined
      ? floor(Math.max(liveStart, cutoffMs - 1), SLOT)
      : floor(Math.max(first, cutoffMs - 1), DAY));
  const anchorMs = liveStart !== undefined ? latestSlotMs : Math.max(first, cutoffMs - 1);
  const today = floor(anchorMs, DAY);
  const firstDay = floor(first, DAY);
  const spanDays = Math.max(1, 1 + Math.floor((today - firstDay) / DAY));
  const dailyEnd = liveStart === undefined ? Infinity : floor(liveStart, DAY);
  const slotLimit = liveStart !== undefined ? latestSlotMs + SLOT : Math.max(cutoffMs, today + DAY);
  const highFrequency = liveStart !== undefined && hasHighFreqSource && (key === "day" || key === "week");

  if (key === "day") {
    if (hasHighFreqSource) {
      const currentHour = floor(latestSlotMs, HOUR);
      return {
        key,
        start: currentHour - 23 * HOUR,
        end: cutoffMs,
        slotLimit,
        step: HOUR,
        count: 24,
        highFrequency,
        today,
        firstDay,
        dailyEnd,
      };
    }
    return {
      key,
      start: cutoffMs - DAY,
      end: cutoffMs,
      slotLimit: cutoffMs,
      step: DAY,
      count: 1,
      highFrequency: false,
      today,
      firstDay,
      dailyEnd,
    };
  }

  if (key === "week") {
    if (hasHighFreqSource) {
      const current6h = floor(latestSlotMs, 6 * HOUR);
      return {
        key,
        start: current6h - 27 * 6 * HOUR,
        end: cutoffMs,
        slotLimit,
        step: 6 * HOUR,
        count: 28,
        highFrequency,
        today,
        firstDay,
        dailyEnd,
      };
    }
    return {
      key,
      start: today - 6 * DAY,
      end: cutoffMs,
      slotLimit,
      step: DAY,
      count: 7,
      highFrequency: false,
      today,
      firstDay,
      dailyEnd,
    };
  }

  if (key === "month") {
    return {
      key,
      start: today - 29 * DAY,
      end: cutoffMs,
      slotLimit,
      step: DAY,
      count: 30,
      highFrequency: false,
      today,
      firstDay,
      dailyEnd,
    };
  }

  if (key === "year") {
    const yearDays = Math.min(365, spanDays);
    const weekSize = Math.ceil(yearDays / 52);
    return {
      key,
      start: today - (yearDays - 1) * DAY,
      end: cutoffMs,
      slotLimit,
      step: weekSize * DAY,
      count: Math.ceil(yearDays / weekSize),
      highFrequency: false,
      today,
      firstDay,
      dailyEnd,
    };
  }

  // all
  const stepDays = Math.ceil(spanDays / 30);
  return {
    key: "all",
    start: firstDay,
    end: cutoffMs,
    slotLimit,
    step: stepDays * DAY,
    count: Math.ceil(spanDays / stepDays),
    highFrequency: false,
    today,
    firstDay,
    dailyEnd,
  };
}

export interface PeriodInput {
  slug: string;
  /** Fixed statistical cutoff timestamp (exclusive end for elapsed tail duration). */
  end: number;
  /** Latest published 5-minute UTC slot timestamp (required when cutoffMs === latestSlotMs). */
  latestSlot?: number;
  first: number;
  liveStart?: number;
  days: Totals[];
  hours?: Totals[];
  samples?: HeartbeatSample[];
  tailCheck?: TailCheckInput;
  /** Optional pre-sealed daily accumulators for closed UTC days (< today) on year/all. */
  sealedPrefix?: {
    windowStart: number;
    windowStep: number;
    bins: MetricAccumulator[];
    untilDay: number;
  };
  isoCache?: Map<number, string>;
}

export interface SinglePeriodOutput {
  window: PeriodWindow;
  accumulator: MetricAccumulator;
  metric: PeriodMetric;
  spans: TimeSpanTupleV3[];
  tuples: TimelineBucketTupleV3[];
  buckets: TimelineBucket[];
}

export function buildSinglePeriod(input: PeriodInput, key: PeriodKey, hydrateBuckets = true): SinglePeriodOutput {
  const { slug, end: cutoffMs, first, liveStart, days, hours, samples, tailCheck, sealedPrefix } = input;
  const isoCache = input.isoCache ?? new Map<number, string>();
  const hasHighFreqSource = hours !== undefined;
  const latestSlotMs =
    input.latestSlot ??
    (liveStart !== undefined
      ? floor(Math.max(liveStart, cutoffMs - 1), SLOT)
      : floor(Math.max(first, cutoffMs - 1), DAY));

  const win = getPeriodWindow(key, {
    first,
    cutoffMs,
    latestSlotMs,
    liveStart,
    hasHighFreqSource,
  });

  const bins = Array.from({ length: win.count }, () => emptyAccumulator());
  const whole = emptyAccumulator();

  // Compute planned slot count per bucket strictly from UTC half-open boundaries
  for (let i = 0; i < win.count; i++) {
    const bStart = win.start + i * win.step;
    const bucketSlotEnd = Math.min(bStart + win.step, win.slotLimit);
    let dailyPlanned = 0;
    if (!win.highFrequency) {
      if (liveStart === undefined && key === "day") {
        dailyPlanned = cutoffMs > first ? 1 : 0;
      } else {
        const dStart = Math.max(win.firstDay, bStart);
        const dEnd = Math.min(bucketSlotEnd, win.dailyEnd);
        if (dEnd > dStart) {
          dailyPlanned = Math.ceil((dEnd - dStart) / DAY);
        }
      }
    }
    let livePlanned = 0;
    if (liveStart !== undefined) {
      const lStart = Math.max(bStart, liveStart);
      if (bucketSlotEnd > lStart) {
        livePlanned = Math.ceil((bucketSlotEnd - lStart) / SLOT);
      }
    }
    bins[i].planned = dailyPlanned + livePlanned;
    whole.planned += bins[i].planned;
  }

  // Optional sealed prefix for closed UTC days (< today)
  let minRowAt = win.start;
  if (
    sealedPrefix &&
    !win.highFrequency &&
    sealedPrefix.windowStart === win.start &&
    sealedPrefix.windowStep === win.step &&
    sealedPrefix.bins.length === win.count
  ) {
    for (let i = 0; i < win.count; i++) {
      const pre = sealedPrefix.bins[i];
      if (pre.sampleCount > 0 || pre.availabilityWeight > 0 || pre.downMinutes > 0) {
        const savedPlanned = bins[i].planned;
        addAccumulator(bins[i], { ...pre, planned: 0 });
        bins[i].planned = savedPlanned;
        addAccumulator(whole, { ...pre, planned: 0 });
      }
    }
    minRowAt = sealedPrefix.untilDay;
  }

  // Fold atomic rows into buckets + whole using the exact same monoid accumulator
  const upperAt = liveStart !== undefined ? win.slotLimit : cutoffMs;
  if (win.highFrequency && hours) {
    for (const row of hours) {
      if (row.at < win.start || row.at >= upperAt) continue;
      if (row.at < floor(liveStart!, HOUR)) continue;
      const idx = Math.floor((row.at - win.start) / win.step);
      if (idx < 0 || idx >= win.count) continue;
      const acc = liveRollupToAccumulator(row, HOUR, latestSlotMs, cutoffMs, tailCheck);
      acc.planned = 0;
      addAccumulator(bins[idx], acc);
      addAccumulator(whole, acc);
    }
  } else if (!hasHighFreqSource && key === "day") {
    // Daily-only static mode 24h rolling window: fold individual samples
    const rollingSamples = (samples ?? []).filter((s) => {
      const t = Date.parse(s.checkedAt);
      return Number.isFinite(t) && t >= win.start && t < cutoffMs;
    });
    if (rollingSamples.length) {
      const synthetic = emptyTotals(win.start);
      for (const s of [...rollingSamples].reverse()) addTotals(synthetic, sampleTotals(s));
      const acc = historicDayToAccumulator(synthetic);
      acc.planned = 0;
      addAccumulator(bins[0], acc);
      addAccumulator(whole, acc);
    }
  } else {
    for (const row of days) {
      if (row.at < minRowAt || row.at >= upperAt) continue;
      const idx = Math.floor((row.at - win.start) / win.step);
      if (idx < 0 || idx >= win.count) continue;
      const acc =
        row.at < win.dailyEnd
          ? historicDayToAccumulator(row)
          : liveRollupToAccumulator(row, DAY, latestSlotMs, cutoffMs, tailCheck);
      acc.planned = 0;
      addAccumulator(bins[idx], acc);
      addAccumulator(whole, acc);
    }
  }

  // Cap observed per bucket at planned before summing whole.observed so extra historic samples
  // on day A never mask a gap on day B.
  let cappedObserved = 0;
  const spans: TimeSpanTupleV3[] = new Array(win.count);
  const tuples: TimelineBucketTupleV3[] = new Array(win.count);
  const buckets: TimelineBucket[] = hydrateBuckets ? new Array(win.count) : [];

  for (let i = 0; i < win.count; i++) {
    const bStart = win.start + i * win.step;
    const bEnd = Math.min(bStart + win.step, Math.max(bStart, cutoffMs));
    bins[i].observed = Math.min(bins[i].observed, bins[i].planned);
    cappedObserved += bins[i].observed;
    spans[i] = [bStart, bEnd];
    tuples[i] = finalizeBucketTuple(bins[i]);
    if (hydrateBuckets) {
      buckets[i] = hydrateBucketTuple(slug, key, i, spans[i], tuples[i], isoCache);
    }
  }
  whole.observed = cappedObserved;

  let sortedLatencies: number[] | null = null;
  if (samples) {
    const arr: number[] = [];
    for (const s of samples) {
      const t = Date.parse(s.checkedAt);
      if (Number.isFinite(t) && t >= win.start && t < upperAt && typeof s.latencyMs === "number" && Number.isFinite(s.latencyMs) && s.latencyMs >= 0) {
        arr.push(s.latencyMs);
      }
    }
    arr.sort((a, b) => a - b);
    sortedLatencies = arr;
  }

  const metric = finalizeMetric(whole, sortedLatencies);
  return { window: win, accumulator: whole, metric, spans, tuples, buckets };
}

export function buildPeriods(input: PeriodInput): {
  metrics: Record<PeriodKey, PeriodMetric>;
  timelines: Record<PeriodKey, TimelineBucket[]>;
} {
  const isoCache = input.isoCache ?? new Map<number, string>();
  const sharedInput = input.isoCache ? input : { ...input, isoCache };
  const keys: PeriodKey[] = ["day", "week", "month", "year", "all"];
  const metrics = {} as Record<PeriodKey, PeriodMetric>;
  const timelines = {} as Record<PeriodKey, TimelineBucket[]>;

  for (const key of keys) {
    const out = buildSinglePeriod(sharedInput, key, true);
    metrics[key] = out.metric;
    timelines[key] = out.buckets;
  }
  return { metrics, timelines };
}

/**
 * Seals all closed UTC days (< untilDay) into fixed-length MetricAccumulator bins
 * matching getPeriodWindow(key, ...), so subsequent slots only fold today's row.
 */
export function buildSealedPrefix(params: {
  key: "year" | "all";
  first: number;
  cutoffMs: number;
  latestSlotMs: number;
  liveStart: number;
  days: Totals[];
}): {
  windowStart: number;
  windowStep: number;
  untilDay: number;
  bins: MetricAccumulator[];
} {
  const win = getPeriodWindow(params.key, {
    first: params.first,
    cutoffMs: params.cutoffMs,
    latestSlotMs: params.latestSlotMs,
    liveStart: params.liveStart,
    hasHighFreqSource: true,
  });
  const bins = Array.from({ length: win.count }, () => emptyAccumulator());
  for (const row of params.days) {
    if (row.at < win.start || row.at >= win.today) continue;
    const idx = Math.floor((row.at - win.start) / win.step);
    if (idx < 0 || idx >= win.count) continue;
    const acc =
      row.at < win.dailyEnd
        ? historicDayToAccumulator(row)
        : liveRollupToAccumulator(row, DAY, params.latestSlotMs, params.cutoffMs);
    acc.planned = 0;
    addAccumulator(bins[idx], acc);
  }
  return {
    windowStart: win.start,
    windowStep: win.step,
    untilDay: win.today,
    bins,
  };
}

export interface WeightedTrendInput {
  slug: string;
  unitMs: number;
  rollups: Totals[];
  liveStart?: number;
  latestSlot: number;
  cutoffMs: number;
  tailCheck?: TailCheckInput;
  /** Optional point cap (e.g. 180 for compact V3 / long spans); omit or Infinity to preserve full hour/day resolution. */
  maxPoints?: number;
  isoCache?: Map<number, string>;
}

/**
 * Builds time-weighted latency & status trend points directly from the same MetricAccumulator
 * core used by KPI metrics and timeline buckets:
 * - Historic complete days prioritize authoritative downMinutes (no double-deduction).
 * - Live rollups apply partial tail-slot duration weighting once via liveRollupToAccumulator.
 * - Preserves 0 ms valid latencies and excludes null timeouts.
 * - When calendar span exceeds maxPoints, merges raw unrounded accumulators over fixed UTC
 *   time intervals (never slicing by record count, never compressing gaps or fabricating up points).
 */
export function buildWeightedTrendFromRollups(input: WeightedTrendInput): {
  intervalSeconds: number;
  points: HeartbeatSample[];
} {
  const { slug, unitMs, rollups, liveStart, latestSlot, cutoffMs, tailCheck, maxPoints } = input;
  const isoCache = input.isoCache ?? new Map<number, string>();
  if (!rollups.length) {
    return { intervalSeconds: unitMs / 1000, points: [] };
  }

  const sorted = [...rollups].sort((a, b) => a.at - b.at);
  const dailyEnd = liveStart === undefined ? Infinity : floor(liveStart, DAY);

  const rowToAcc = (row: Totals): MetricAccumulator => {
    if (unitMs === DAY && row.at < dailyEnd) {
      return historicDayToAccumulator(row);
    }
    return liveRollupToAccumulator(row, unitMs, latestSlot, cutoffMs, tailCheck);
  };

  const toServiceStatus = (acc: MetricAccumulator): ServiceStatus => {
    const s = resolveBucketStatus(acc);
    if (s === "up" || s === "degraded" || s === "down") return s;
    return "unknown";
  };

  const firstAt = sorted[0].at;
  const lastAt = sorted[sorted.length - 1].at;
  const totalCalendarUnits = Math.max(1, Math.floor((lastAt - firstAt) / unitMs) + 1);
  const shouldGroup =
    maxPoints !== undefined && Number.isFinite(maxPoints) && maxPoints > 0 && totalCalendarUnits > maxPoints;

  if (!shouldGroup) {
    const points: HeartbeatSample[] = [];
    for (let i = sorted.length - 1; i >= 0; i--) {
      const row = sorted[i];
      const acc = rowToAcc(row);
      if (acc.sampleCount === 0 && acc.availabilityWeight === 0 && acc.downMinutes === 0) continue;
      const metric = finalizeMetric(acc);
      points.push({
        id: `${slug}-${row.at}`,
        checkedAt: cachedIso(row.at, isoCache),
        status: toServiceStatus(acc),
        code: null,
        latencyMs: metric.avgMs,
        errorType: null,
      });
    }
    return { intervalSeconds: unitMs / 1000, points };
  }

  const stepUnits = Math.ceil(totalCalendarUnits / maxPoints!);
  const groupSpanMs = stepUnits * unitMs;
  const groups = new Map<number, { startAt: number; acc: MetricAccumulator }>();

  for (const row of sorted) {
    const acc = rowToAcc(row);
    if (acc.sampleCount === 0 && acc.availabilityWeight === 0 && acc.downMinutes === 0) continue;
    const idx = Math.floor((row.at - firstAt) / groupSpanMs);
    const intervalStart = firstAt + idx * groupSpanMs;
    let entry = groups.get(idx);
    if (!entry) {
      entry = { startAt: intervalStart, acc: emptyAccumulator() };
      groups.set(idx, entry);
    }
    addAccumulator(entry.acc, acc);
  }

  const orderedIndices = [...groups.keys()].sort((a, b) => b - a);
  const points: HeartbeatSample[] = orderedIndices.map((idx) => {
    const entry = groups.get(idx)!;
    const metric = finalizeMetric(entry.acc);
    return {
      id: `${slug}-${entry.startAt}`,
      checkedAt: cachedIso(entry.startAt, isoCache),
      status: toServiceStatus(entry.acc),
      code: null,
      latencyMs: metric.avgMs,
      errorType: null,
    };
  });

  return { intervalSeconds: groupSpanMs / 1000, points };
}
