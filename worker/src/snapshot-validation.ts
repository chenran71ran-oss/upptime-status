import type { PeriodKey, PeriodMetric, StatusResponseV2, TimelineBucket } from "../../shared/contracts.ts";
import config from "./targets.json" with { type: "json" };

export const EXPECTED_SLUGS = new Set(config.targets.map((t) => t.slug));
export const EXPECTED_SERVICE_COUNT = config.targets.length;

const RANGES: readonly PeriodKey[] = ["day", "week", "month", "year", "all"];
const VALID_STATUSES = new Set(["up", "degraded", "down", "unknown"]);
const VALID_BUCKET_STATUSES = new Set(["up", "degraded", "down", "unmonitored", "gap"]);
const VALID_ICON_FITS = new Set(["contain", "cover"]);

function isFiniteOrNull(v: unknown): boolean {
  return v === null || (typeof v === "number" && Number.isFinite(v));
}

function isNonNegativeFiniteOrNull(v: unknown): boolean {
  return v === null || (typeof v === "number" && Number.isFinite(v) && v >= 0);
}

function isPercentOrNull(v: unknown): boolean {
  return v === null || (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100);
}

function isIntOrNull(v: unknown): boolean {
  return v === null || (typeof v === "number" && Number.isInteger(v));
}

function isValidIso(v: unknown): boolean {
  return typeof v === "string" && Number.isFinite(Date.parse(v));
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function isValidPeriodMetric(m: unknown): m is PeriodMetric {
  if (!isPlainObject(m)) return false;
  return (
    isPercentOrNull(m.uptimePct) &&
    isPercentOrNull(m.coveragePct) &&
    isNonNegativeFiniteOrNull(m.avgMs) &&
    isNonNegativeFiniteOrNull(m.minMs) &&
    isNonNegativeFiniteOrNull(m.maxMs) &&
    isNonNegativeFiniteOrNull(m.p75Ms) &&
    isNonNegativeFiniteOrNull(m.p95Ms) &&
    typeof m.sampleCount === "number" &&
    Number.isInteger(m.sampleCount) &&
    m.sampleCount >= 0 &&
    typeof m.expectedSamples === "number" &&
    Number.isInteger(m.expectedSamples) &&
    m.expectedSamples >= 0
  );
}

function isValidTimelineBucket(b: unknown): b is TimelineBucket {
  if (!isPlainObject(b)) return false;
  if (
    typeof b.status !== "string" ||
    !VALID_BUCKET_STATUSES.has(b.status) ||
    !isValidIso(b.startAt) ||
    !isValidIso(b.endAt)
  ) {
    return false;
  }
  const startMs = Date.parse(b.startAt as string);
  const endMs = Date.parse(b.endAt as string);
  if (endMs < startMs) return false;
  return (
    isPercentOrNull(b.uptimePct) &&
    isPercentOrNull(b.coveragePct) &&
    isNonNegativeFiniteOrNull(b.avgMs) &&
    isNonNegativeFiniteOrNull(b.maxMs) &&
    isIntOrNull(b.lastCode) &&
    typeof b.sampleCount === "number" &&
    Number.isInteger(b.sampleCount) &&
    b.sampleCount >= 0 &&
    typeof b.expectedSamples === "number" &&
    Number.isInteger(b.expectedSamples) &&
    b.expectedSamples >= 0 &&
    typeof b.downMinutes === "number" &&
    Number.isFinite(b.downMinutes) &&
    b.downMinutes >= 0
  );
}

/**
 * Single authoritative completeness & schema validator for V2 snapshots stored in `snapshots(id=1)`.
 * Shared by BOTH:
 * - `readPublishedHead()` in `worker/src/index.ts` (guards legacy/post-rollback reads against partial
 *   or corrupted snapshots so missing/duplicate/unknown services or broken fields fail closed with 503 no-store)
 * - `prepareRollbackSnapshot()` in `worker/src/rollback.ts` (guards rollback preparation & post-write checks)
 */
export function validateCompleteV2Snapshot(
  payload: unknown,
  options: {
    expectedSlot: number;
    expectedRevision?: number | null;
    requireVersionFields?: boolean;
  },
):
  | { ok: true; value: StatusResponseV2; publishedSlot: number | null; revision: number | null }
  | { ok: false; reason: string } {
  if (!isPlainObject(payload)) {
    return { ok: false, reason: "snapshot payload is not a JSON object" };
  }
  const obj = payload;
  if (obj.schemaVersion !== 2) {
    return { ok: false, reason: `unexpected schemaVersion: ${String(obj.schemaVersion)}` };
  }
  if (obj.source !== "cloudflare-worker") {
    return { ok: false, reason: `unexpected source: ${String(obj.source)}` };
  }
  if (!isValidIso(obj.generatedAt)) {
    return { ok: false, reason: "invalid generatedAt timestamp" };
  }
  if (obj.lastCheckAt !== null && !isValidIso(obj.lastCheckAt)) {
    return { ok: false, reason: "invalid lastCheckAt timestamp" };
  }
  if (
    typeof obj.intervalSeconds !== "number" ||
    !Number.isFinite(obj.intervalSeconds) ||
    obj.intervalSeconds <= 0
  ) {
    return { ok: false, reason: "invalid intervalSeconds" };
  }
  if (!isPlainObject(obj.site)) {
    return { ok: false, reason: "missing or invalid site metadata" };
  }

  let parsedSlot: number | null = null;
  if (obj.publishedSlot !== undefined) {
    if (typeof obj.publishedSlot !== "number" || !Number.isSafeInteger(obj.publishedSlot)) {
      return { ok: false, reason: "invalid publishedSlot in payload" };
    }
    if (obj.publishedSlot !== options.expectedSlot) {
      return {
        ok: false,
        reason: `payload publishedSlot (${obj.publishedSlot}) disagrees with snapshots.slot (${options.expectedSlot})`,
      };
    }
    parsedSlot = obj.publishedSlot;
  } else if (options.requireVersionFields) {
    return { ok: false, reason: "missing publishedSlot in payload" };
  }

  let parsedRev: number | null = null;
  if (obj.revision !== undefined) {
    if (
      typeof obj.revision !== "number" ||
      !Number.isSafeInteger(obj.revision) ||
      obj.revision < 1
    ) {
      return { ok: false, reason: "invalid revision in payload" };
    }
    parsedRev = obj.revision;
  } else if (options.requireVersionFields) {
    return { ok: false, reason: "missing revision in payload" };
  }

  if (
    options.expectedRevision !== undefined &&
    options.expectedRevision !== null &&
    parsedRev !== options.expectedRevision
  ) {
    return {
      ok: false,
      reason: `payload revision (${String(parsedRev)}) disagrees with expected revision (${options.expectedRevision})`,
    };
  }

  if (!Array.isArray(obj.services) || obj.services.length !== EXPECTED_SERVICE_COUNT) {
    return {
      ok: false,
      reason: `expected ${EXPECTED_SERVICE_COUNT} services, got ${Array.isArray(obj.services) ? obj.services.length : "non-array"}`,
    };
  }

  const seenSlugs = new Set<string>();
  for (const rawSvc of obj.services) {
    if (!isPlainObject(rawSvc)) {
      return { ok: false, reason: "service entry is not an object" };
    }
    const s = rawSvc;
    if (typeof s.slug !== "string" || !EXPECTED_SLUGS.has(s.slug)) {
      return { ok: false, reason: `unexpected service slug: ${String(s.slug)}` };
    }
    if (seenSlugs.has(s.slug)) {
      return { ok: false, reason: `duplicate service slug: ${s.slug}` };
    }
    seenSlugs.add(s.slug);

    if (typeof s.name !== "string" || !s.name) {
      return { ok: false, reason: `missing service name for ${s.slug}` };
    }
    if (typeof s.groupId !== "string" || !s.groupId) {
      return { ok: false, reason: `missing groupId for ${s.slug}` };
    }
    if (typeof s.groupLabel !== "string" || !s.groupLabel) {
      return { ok: false, reason: `missing groupLabel for ${s.slug}` };
    }
    if (typeof s.description !== "string") {
      return { ok: false, reason: `invalid description for ${s.slug}` };
    }
    if (s.iconUrl !== null && typeof s.iconUrl !== "string") {
      return { ok: false, reason: `invalid iconUrl for ${s.slug}` };
    }
    if (typeof s.iconFit !== "string" || !VALID_ICON_FITS.has(s.iconFit)) {
      return { ok: false, reason: `invalid iconFit for ${s.slug}` };
    }
    if (typeof s.hostname !== "string" || !s.hostname) {
      return { ok: false, reason: `missing hostname for ${s.slug}` };
    }
    if (typeof s.visitUrl !== "string" || !s.visitUrl) {
      return { ok: false, reason: `missing visitUrl for ${s.slug}` };
    }
    if (typeof s.status !== "string" || !VALID_STATUSES.has(s.status)) {
      return { ok: false, reason: `invalid service status for ${s.slug}` };
    }
    if (s.startTime !== null && !isValidIso(s.startTime)) {
      return { ok: false, reason: `invalid startTime for ${s.slug}` };
    }
    if (!isPlainObject(s.lastCheck)) {
      return { ok: false, reason: `missing lastCheck for ${s.slug}` };
    }
    const lc = s.lastCheck;
    if (
      (lc.checkedAt !== null && !isValidIso(lc.checkedAt)) ||
      !isNonNegativeFiniteOrNull(lc.latencyMs) ||
      !isIntOrNull(lc.code)
    ) {
      return { ok: false, reason: `invalid lastCheck for ${s.slug}` };
    }
    if (!Array.isArray(s.heartbeats)) {
      return { ok: false, reason: `missing heartbeats array for ${s.slug}` };
    }
    for (const hb of s.heartbeats) {
      if (!isPlainObject(hb)) {
        return { ok: false, reason: `invalid heartbeat entry for ${s.slug}` };
      }
      if (
        !isValidIso(hb.checkedAt) ||
        typeof hb.status !== "string" ||
        !VALID_STATUSES.has(hb.status) ||
        !isNonNegativeFiniteOrNull(hb.latencyMs) ||
        !isIntOrNull(hb.code)
      ) {
        return { ok: false, reason: `malformed heartbeat sample for ${s.slug}` };
      }
    }
    if (!isPlainObject(s.metrics) || !isPlainObject(s.timelines)) {
      return { ok: false, reason: `missing metrics/timelines for ${s.slug}` };
    }
    const metrics = s.metrics;
    const timelines = s.timelines;
    for (const r of RANGES) {
      if (!isValidPeriodMetric(metrics[r])) {
        return { ok: false, reason: `invalid metric.${r} for ${s.slug}` };
      }
      const tl = timelines[r];
      if (!Array.isArray(tl) || tl.length === 0) {
        return { ok: false, reason: `missing or empty timeline.${r} for ${s.slug}` };
      }
      for (const b of tl) {
        if (!isValidTimelineBucket(b)) {
          return { ok: false, reason: `invalid timeline.${r} bucket for ${s.slug}` };
        }
      }
    }
  }
  if (seenSlugs.size !== EXPECTED_SERVICE_COUNT) {
    return { ok: false, reason: `service set does not match expected ${EXPECTED_SERVICE_COUNT} slugs` };
  }

  if (!Array.isArray(obj.incidents)) {
    return { ok: false, reason: "incidents is not an array" };
  }
  for (const rawInc of obj.incidents) {
    if (!isPlainObject(rawInc)) {
      return { ok: false, reason: "incident entry is not an object" };
    }
    if (
      !isFiniteOrNull(rawInc.number) ||
      typeof rawInc.number !== "number" ||
      typeof rawInc.title !== "string" ||
      !rawInc.title ||
      (rawInc.state !== "open" && rawInc.state !== "closed") ||
      !isValidIso(rawInc.createdAt) ||
      !isValidIso(rawInc.updatedAt) ||
      (rawInc.closedAt !== null && !isValidIso(rawInc.closedAt))
    ) {
      return { ok: false, reason: "malformed incident entry in snapshot" };
    }
  }

  return {
    ok: true,
    value: obj as unknown as StatusResponseV2,
    publishedSlot: parsedSlot,
    revision: parsedRev,
  };
}
