import type {
  BucketStatus,
  HeartbeatSample,
  HeartbeatsResponseV3,
  IncidentV2,
  IncidentsResponseV2,
  OverviewResponseV3,
  PeriodKey,
  PeriodMetric,
  ServiceDetailResponseV2,
  ServiceDetailResponseV3,
  ServiceStatus,
  StatusResponseV2,
  StatusServiceV2,
  TimelineBucket,
} from "@shared/contracts";
import { hydrateBucketTuple } from "@shared/periods";
import { getServicePresentationMeta } from "@shared/services";

const API_TIMEOUT_MS = 3000;
const V3_UNSUPPORTED_TTL_MS = 10 * 60_000;
const LEGACY_V2_REUSE_MS = 60_000;

const VALID_PERIODS = new Set<PeriodKey>(["day", "week", "month", "year", "all"]);
const VALID_SERVICE_STATUS = new Set<ServiceStatus>(["up", "degraded", "down", "unknown"]);
const VALID_BUCKET_STATUS = new Set<BucketStatus>(["up", "degraded", "down", "unmonitored", "gap"]);

export type Version = Readonly<{ publishedSlot: number; revision: number }>;
export type Representation = "v3" | "v2" | "static";

export type OverviewResult =
  | { representation: "v3"; version: Version; data: StatusResponseV2 }
  | { representation: "v2"; version: Version | null; data: StatusResponseV2 }
  | { representation: "static"; version: null; data: StatusResponseV2 };

export type Versioned<T> = {
  version: Version;
  generatedAt: string;
  data: T;
};

export type ServiceDetailResult = {
  representation: Representation;
  version: Version | null;
  generatedAt: string;
  slug: string;
  range: PeriodKey;
  service: StatusServiceV2;
  metric: PeriodMetric;
  timeline: TimelineBucket[];
  series: HeartbeatSample[];
  trend?: ServiceDetailResponseV2["trend"];
  incidents?: IncidentV2[];
};

export function compareVersion(a: Version, b: Version): number {
  return a.publishedSlot === b.publishedSlot
    ? a.revision - b.revision
    : a.publishedSlot - b.publishedSlot;
}

export function sameVersion(a: Version | null, b: Version | null): boolean {
  return a !== null && b !== null && compareVersion(a, b) === 0;
}

/**
 * Thrown when a subview (heartbeats / incidents / service detail) returns a published version
 * ahead of the current overview version. Throwing prevents TanStack Query from caching a newer
 * version as `status: "success"` under an older `versionToken` key (especially with staleTime=Infinity),
 * while allowing the caller to trigger a single bounded overview alignment without retry oscillation.
 */
export class VersionAheadError extends Error {
  readonly aheadVersion: Version;
  constructor(aheadVersion: Version) {
    super(`子视图版本领先于当前总览版本 (${aheadVersion.publishedSlot}#${aheadVersion.revision})`);
    this.name = "VersionAheadError";
    this.aheadVersion = aheadVersion;
  }
}

let latestWorkerVersion: Version | null = null;
let latestWorkerCheckMs: number | null = null;

// In-memory-only capability states (never persisted in localStorage; rollbacks need zero client reset)
let v3OverviewSupport: { state: "unknown" | "supported" | "unsupported"; expiresAt: number } = {
  state: "unknown",
  expiresAt: 0,
};
let v3DetailSupport: { state: "unknown" | "supported" | "unsupported"; expiresAt: number } = {
  state: "unknown",
  expiresAt: 0,
};

// Bounded single-slot cache for Old Worker (/api/status) so switching ranges avoids re-downloading ~330 KB
let cachedLegacyV2: {
  fetchedAt: number;
  version: Version | null;
  payload: StatusResponseV2;
} | null = null;

export function resetApiStateForTests(): void {
  latestWorkerVersion = null;
  latestWorkerCheckMs = null;
  v3OverviewSupport = { state: "unknown", expiresAt: 0 };
  v3DetailSupport = { state: "unknown", expiresAt: 0 };
  cachedLegacyV2 = null;
}

function isJsonResponse(res: Response): boolean {
  const ct = (res.headers.get("content-type") || "").toLowerCase();
  return ct.includes("application/json") || ct.includes("+json");
}

async function discardBody(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    // ignore already-closed / unreadable stream
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  throw signal.reason instanceof Error
    ? signal.reason
    : new DOMException("The operation was aborted.", "AbortError");
}

function createTimedSignal(
  parentSignal: AbortSignal | undefined,
  timeoutMs: number
): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("Request timeout")), timeoutMs);

  const onParentAbort = () => controller.abort(parentSignal?.reason);
  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort(parentSignal.reason);
    } else {
      parentSignal.addEventListener("abort", onParentAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      parentSignal?.removeEventListener("abort", onParentAbort);
    },
  };
}

function isFiniteOrNull(v: unknown): v is number | null {
  return v === null || (typeof v === "number" && Number.isFinite(v));
}

function isNonNegFinite(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0;
}

function isPositiveSafeInt(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v > 0;
}

function isValidIso(v: unknown): v is string {
  return typeof v === "string" && Number.isFinite(Date.parse(v));
}

function isValidIsoOrNull(v: unknown): v is string | null {
  return v === null || isValidIso(v);
}

/**
 * Extracts a strict complete (publishedSlot, revision) version pair.
 * - Both valid positive safe integers -> returns Version.
 * - Both undefined -> returns null (valid only for legacy unversioned V2 responses).
 * - Half-version or invalid type -> returns "invalid" (must be rejected!).
 */
function parseOptionalVersion(
  publishedSlot: unknown,
  revision: unknown
): Version | null | "invalid" {
  if (publishedSlot === undefined && revision === undefined) return null;
  if (isPositiveSafeInt(publishedSlot) && isPositiveSafeInt(revision)) {
    return { publishedSlot, revision };
  }
  return "invalid";
}

function parseStrictVersion(publishedSlot: unknown, revision: unknown): Version | null {
  if (isPositiveSafeInt(publishedSlot) && isPositiveSafeInt(revision)) {
    return { publishedSlot, revision };
  }
  return null;
}

function isValidMetric(raw: unknown): raw is PeriodMetric {
  if (!raw || typeof raw !== "object") return false;
  const m = raw as Record<string, unknown>;
  return (
    isFiniteOrNull(m.uptimePct) &&
    isFiniteOrNull(m.coveragePct) &&
    isFiniteOrNull(m.avgMs) &&
    isFiniteOrNull(m.minMs) &&
    isFiniteOrNull(m.maxMs) &&
    isFiniteOrNull(m.p75Ms) &&
    isFiniteOrNull(m.p95Ms) &&
    isNonNegFinite(m.sampleCount) &&
    isNonNegFinite(m.expectedSamples)
  );
}

function isValidTimelineBucket(raw: unknown): raw is TimelineBucket {
  if (!raw || typeof raw !== "object") return false;
  const b = raw as Record<string, unknown>;
  return (
    typeof b.id === "string" &&
    isValidIso(b.startAt) &&
    isValidIso(b.endAt) &&
    Date.parse(b.endAt) >= Date.parse(b.startAt) &&
    VALID_BUCKET_STATUS.has(b.status as BucketStatus) &&
    isFiniteOrNull(b.uptimePct) &&
    isFiniteOrNull(b.coveragePct) &&
    isFiniteOrNull(b.avgMs) &&
    isFiniteOrNull(b.maxMs) &&
    isFiniteOrNull(b.lastCode) &&
    isNonNegFinite(b.sampleCount) &&
    isNonNegFinite(b.expectedSamples) &&
    isNonNegFinite(b.downMinutes)
  );
}

function isValidHeartbeatSample(raw: unknown): raw is HeartbeatSample {
  if (!raw || typeof raw !== "object") return false;
  const p = raw as Record<string, unknown>;
  return (
    typeof p.id === "string" &&
    isValidIso(p.checkedAt) &&
    VALID_SERVICE_STATUS.has(p.status as ServiceStatus) &&
    isFiniteOrNull(p.code) &&
    isFiniteOrNull(p.latencyMs)
  );
}

function isValidTrend(raw: unknown): raw is NonNullable<ServiceDetailResponseV2["trend"]> {
  if (!raw || typeof raw !== "object") return false;
  const t = raw as Record<string, unknown>;
  return (
    typeof t.intervalSeconds === "number" &&
    Number.isFinite(t.intervalSeconds) &&
    t.intervalSeconds > 0 &&
    Array.isArray(t.points) &&
    t.points.every(isValidHeartbeatSample)
  );
}

function isValidIncident(raw: unknown): raw is IncidentV2 {
  if (!raw || typeof raw !== "object") return false;
  const i = raw as Record<string, unknown>;
  return (
    typeof i.number === "number" &&
    Number.isFinite(i.number) &&
    typeof i.title === "string" &&
    (i.state === "open" || i.state === "closed") &&
    isValidIso(i.createdAt) &&
    isValidIsoOrNull(i.closedAt)
  );
}

function parsePct(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string" && v.trim()) {
    const n = parseFloat(v.replace("%", "").trim());
    return Number.isFinite(n) ? Number(n.toFixed(2)) : null;
  }
  return null;
}

function parseMs(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) && v >= 0 ? Math.round(v) : null;
  if (typeof v === "string" && v.trim()) {
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
  }
  return null;
}

function normalizeStatus(v: unknown): ServiceStatus {
  if (v === "up" || v === "degraded" || v === "down") return v;
  return "unknown";
}

function emptyMetric(): PeriodMetric {
  return {
    uptimePct: null,
    coveragePct: null,
    avgMs: null,
    minMs: null,
    maxMs: null,
    p75Ms: null,
    p95Ms: null,
    sampleCount: 0,
    expectedSamples: 0,
  };
}

function normalizeEmbyIcon(s: StatusServiceV2): StatusServiceV2 {
  if (s.slug === "emby" && s.iconUrl === "/icons/emby.jpg") {
    return { ...s, iconUrl: "/icons/emby.png", iconFit: "contain" };
  }
  return s;
}

function isValidV2Service(raw: unknown): raw is StatusServiceV2 {
  if (!raw || typeof raw !== "object") return false;
  const s = raw as Record<string, unknown>;
  if (
    typeof s.slug !== "string" ||
    !s.slug ||
    typeof s.name !== "string" ||
    !VALID_SERVICE_STATUS.has(s.status as ServiceStatus) ||
    !s.lastCheck ||
    typeof s.lastCheck !== "object" ||
    !s.metrics ||
    typeof s.metrics !== "object" ||
    !s.timelines ||
    typeof s.timelines !== "object" ||
    !Array.isArray(s.heartbeats)
  ) {
    return false;
  }
  const lc = s.lastCheck as Record<string, unknown>;
  if (!isFiniteOrNull(lc.code) || !isFiniteOrNull(lc.latencyMs) || !isValidIsoOrNull(lc.checkedAt)) {
    return false;
  }
  const metrics = s.metrics as Record<string, unknown>;
  const timelines = s.timelines as Record<string, unknown>;
  for (const p of VALID_PERIODS) {
    if (
      !isValidMetric(metrics[p]) ||
      !Array.isArray(timelines[p]) ||
      !(timelines[p] as unknown[]).every(isValidTimelineBucket)
    ) {
      return false;
    }
  }
  return true;
}

function isValidV2Payload(raw: unknown): raw is StatusResponseV2 {
  if (!raw || typeof raw !== "object") return false;
  const obj = raw as Record<string, unknown>;
  if (
    obj.schemaVersion !== 2 ||
    (obj.source !== "cloudflare-worker" && obj.source !== "static-snapshot") ||
    !isValidIso(obj.generatedAt) ||
    !isValidIsoOrNull(obj.lastCheckAt) ||
    typeof obj.intervalSeconds !== "number" ||
    !Number.isFinite(obj.intervalSeconds) ||
    obj.intervalSeconds <= 0 ||
    !Array.isArray(obj.services) ||
    !Array.isArray(obj.incidents)
  ) {
    return false;
  }
  if (parseOptionalVersion(obj.publishedSlot, obj.revision) === "invalid") {
    return false;
  }
  return obj.services.every(isValidV2Service) && obj.incidents.every(isValidIncident);
}

function isValidV3OverviewPayload(raw: unknown, expectedRange: PeriodKey): raw is OverviewResponseV3 {
  if (!raw || typeof raw !== "object") return false;
  const obj = raw as Record<string, unknown>;
  if (
    obj.schemaVersion !== 3 ||
    obj.view !== "overview" ||
    obj.source !== "cloudflare-worker" ||
    obj.range !== expectedRange ||
    !parseStrictVersion(obj.publishedSlot, obj.revision) ||
    !isValidIso(obj.generatedAt) ||
    !isValidIsoOrNull(obj.lastCheckAt) ||
    typeof obj.intervalSeconds !== "number" ||
    !Number.isFinite(obj.intervalSeconds) ||
    obj.intervalSeconds <= 0 ||
    !obj.site ||
    typeof obj.site !== "object" ||
    !Array.isArray(obj.axes) ||
    !Array.isArray(obj.services) ||
    typeof obj.openIncidentCount !== "number" ||
    !Array.isArray(obj.openIncidents)
  ) {
    return false;
  }

  for (const axis of obj.axes) {
    if (!Array.isArray(axis)) return false;
    for (const span of axis) {
      if (
        !Array.isArray(span) ||
        span.length !== 2 ||
        typeof span[0] !== "number" ||
        typeof span[1] !== "number" ||
        !Number.isFinite(span[0]) ||
        !Number.isFinite(span[1]) ||
        span[1] < span[0]
      ) {
        return false;
      }
    }
  }

  for (const item of obj.services) {
    if (!item || typeof item !== "object") return false;
    const s = item as Record<string, unknown>;
    if (
      typeof s.slug !== "string" ||
      !s.slug ||
      typeof s.name !== "string" ||
      !VALID_SERVICE_STATUS.has(s.status as ServiceStatus) ||
      typeof s.axisIndex !== "number" ||
      !Number.isInteger(s.axisIndex) ||
      s.axisIndex < 0 ||
      s.axisIndex >= obj.axes.length ||
      !s.lastCheck ||
      typeof s.lastCheck !== "object" ||
      !isValidMetric(s.metric) ||
      !Array.isArray(s.buckets)
    ) {
      return false;
    }
    const lc = s.lastCheck as Record<string, unknown>;
    if (!isFiniteOrNull(lc.code) || !isFiniteOrNull(lc.latencyMs) || !isValidIsoOrNull(lc.checkedAt)) {
      return false;
    }
    const spans = obj.axes[s.axisIndex] as unknown[];
    if (s.buckets.length !== spans.length) return false;
    for (const b of s.buckets) {
      if (
        !Array.isArray(b) ||
        b.length !== 9 ||
        !VALID_BUCKET_STATUS.has(b[0] as BucketStatus) ||
        !isFiniteOrNull(b[1]) ||
        !isFiniteOrNull(b[2]) ||
        !isFiniteOrNull(b[3]) ||
        !isFiniteOrNull(b[4]) ||
        !isFiniteOrNull(b[5]) ||
        !isNonNegFinite(b[6]) ||
        !isNonNegFinite(b[7]) ||
        !isNonNegFinite(b[8])
      ) {
        return false;
      }
    }
  }

  return obj.openIncidents.every(isValidIncident);
}

function isValidHeartbeatsV3(raw: unknown): raw is HeartbeatsResponseV3 {
  if (!raw || typeof raw !== "object") return false;
  const obj = raw as Record<string, unknown>;
  if (
    obj.schemaVersion !== 3 ||
    obj.view !== "heartbeats" ||
    obj.source !== "cloudflare-worker" ||
    !parseStrictVersion(obj.publishedSlot, obj.revision) ||
    !isValidIso(obj.generatedAt) ||
    !obj.services ||
    typeof obj.services !== "object" ||
    Array.isArray(obj.services)
  ) {
    return false;
  }
  for (const list of Object.values(obj.services as Record<string, unknown>)) {
    if (!Array.isArray(list)) return false;
    for (const row of list) {
      if (
        !Array.isArray(row) ||
        row.length < 5 ||
        typeof row[0] !== "number" ||
        typeof row[1] !== "number" ||
        !Number.isFinite(row[0]) ||
        !Number.isFinite(row[1]) ||
        !VALID_SERVICE_STATUS.has(row[2] as ServiceStatus) ||
        !isFiniteOrNull(row[3]) ||
        !isFiniteOrNull(row[4])
      ) {
        return false;
      }
    }
  }
  return true;
}

function isValidIncidentsV2(raw: unknown): raw is IncidentsResponseV2 {
  if (!raw || typeof raw !== "object") return false;
  const obj = raw as Record<string, unknown>;
  return (
    obj.schemaVersion === 2 &&
    parseStrictVersion(obj.publishedSlot, obj.revision) !== null &&
    isValidIso(obj.generatedAt) &&
    Array.isArray(obj.incidents) &&
    obj.incidents.every(isValidIncident)
  );
}

function isValidServiceDetailV3(
  raw: unknown,
  expectedSlug: string,
  expectedRange: PeriodKey
): raw is ServiceDetailResponseV3 {
  if (!raw || typeof raw !== "object") return false;
  const obj = raw as Record<string, unknown>;
  if (
    obj.schemaVersion !== 3 ||
    obj.view !== "service-detail" ||
    obj.source !== "cloudflare-worker" ||
    obj.range !== expectedRange ||
    !parseStrictVersion(obj.publishedSlot, obj.revision) ||
    !isValidIso(obj.generatedAt) ||
    !obj.service ||
    typeof obj.service !== "object" ||
    !isValidMetric(obj.metric) ||
    !Array.isArray(obj.timeline) ||
    !obj.timeline.every(isValidTimelineBucket) ||
    !Array.isArray(obj.series) ||
    !obj.series.every(isValidHeartbeatSample) ||
    !Array.isArray(obj.incidents) ||
    !obj.incidents.every(isValidIncident)
  ) {
    return false;
  }
  const svc = obj.service as Record<string, unknown>;
  if (
    svc.slug !== expectedSlug ||
    typeof svc.name !== "string" ||
    !VALID_SERVICE_STATUS.has(svc.status as ServiceStatus) ||
    !svc.lastCheck ||
    typeof svc.lastCheck !== "object"
  ) {
    return false;
  }
  const lc = svc.lastCheck as Record<string, unknown>;
  if (!isFiniteOrNull(lc.code) || !isFiniteOrNull(lc.latencyMs) || !isValidIsoOrNull(lc.checkedAt)) {
    return false;
  }
  if (obj.trend !== undefined && !isValidTrend(obj.trend)) {
    return false;
  }
  return true;
}

function isValidServiceDetailV2(
  raw: unknown,
  expectedSlug: string,
  expectedRange: PeriodKey
): raw is ServiceDetailResponseV2 {
  if (!raw || typeof raw !== "object") return false;
  const obj = raw as Record<string, unknown>;
  if (
    obj.schemaVersion !== 2 ||
    (obj.source !== "cloudflare-worker" && obj.source !== "static-snapshot") ||
    obj.range !== expectedRange ||
    !isValidIso(obj.generatedAt) ||
    !obj.service ||
    typeof obj.service !== "object" ||
    !Array.isArray(obj.series) ||
    !obj.series.every(isValidHeartbeatSample)
  ) {
    return false;
  }
  if (parseOptionalVersion(obj.publishedSlot, obj.revision) === "invalid") {
    return false;
  }
  const svc = obj.service as Record<string, unknown>;
  if (
    svc.slug !== expectedSlug ||
    typeof svc.name !== "string" ||
    !VALID_SERVICE_STATUS.has(svc.status as ServiceStatus) ||
    !svc.metrics ||
    typeof svc.metrics !== "object" ||
    !svc.timelines ||
    typeof svc.timelines !== "object"
  ) {
    return false;
  }
  const metrics = svc.metrics as Record<string, unknown>;
  const timelines = svc.timelines as Record<string, unknown>;
  if (
    !isValidMetric(metrics[expectedRange]) ||
    !Array.isArray(timelines[expectedRange]) ||
    !(timelines[expectedRange] as unknown[]).every(isValidTimelineBucket)
  ) {
    return false;
  }
  if (obj.trend !== undefined && !isValidTrend(obj.trend)) {
    return false;
  }
  if (
    obj.incidents !== undefined &&
    (!Array.isArray(obj.incidents) || !obj.incidents.every(isValidIncident))
  ) {
    return false;
  }
  return true;
}

/**
 * Decodes a compact V3 overview payload into StatusResponseV2 (pure, serializable).
 */
export function hydrateOverviewV3(raw: OverviewResponseV3): StatusResponseV2 {
  const isoCache = new Map<number, string>();
  const range = raw.range;

  const services: StatusServiceV2[] = raw.services.map((s) => {
    const spans = raw.axes[s.axisIndex] || [];
    const hydratedBuckets: TimelineBucket[] = s.buckets.map((tuple, idx) =>
      hydrateBucketTuple(s.slug, range, idx, spans[idx], tuple, isoCache)
    );

    const metrics: Record<PeriodKey, PeriodMetric> = {
      day: range === "day" ? s.metric : emptyMetric(),
      week: range === "week" ? s.metric : emptyMetric(),
      month: range === "month" ? s.metric : emptyMetric(),
      year: range === "year" ? s.metric : emptyMetric(),
      all: range === "all" ? s.metric : emptyMetric(),
    };

    const timelines: Record<PeriodKey, TimelineBucket[]> = {
      day: range === "day" ? hydratedBuckets : [],
      week: range === "week" ? hydratedBuckets : [],
      month: range === "month" ? hydratedBuckets : [],
      year: range === "year" ? hydratedBuckets : [],
      all: range === "all" ? hydratedBuckets : [],
    };

    return normalizeEmbyIcon({
      slug: s.slug,
      name: s.name,
      groupId: s.groupId,
      groupLabel: s.groupLabel,
      description: s.description,
      iconUrl: s.iconUrl,
      iconFit: s.iconFit,
      hostname: s.hostname,
      visitUrl: s.visitUrl,
      monitorUrl: "",
      expectedStatusCodes: [200],
      status: s.status,
      lastCheck: s.lastCheck,
      startTime: s.startTime,
      metrics,
      timelines,
      heartbeats: [],
    });
  });

  return {
    schemaVersion: 2,
    source: raw.source,
    probeLabel: "",
    publishedSlot: raw.publishedSlot,
    revision: raw.revision,
    generatedAt: raw.generatedAt,
    lastCheckAt: raw.lastCheckAt,
    intervalSeconds: raw.intervalSeconds,
    repo: {
      owner: "chenran71ran-oss",
      name: "upptime-status",
      url: "https://github.com/chenran71ran-oss/upptime-status",
      issuesUrl: "https://github.com/chenran71ran-oss/upptime-status/issues",
    },
    site: raw.site,
    services,
    incidents: raw.openIncidents,
  };
}

export function hydrateHeartbeatsV3(raw: HeartbeatsResponseV3): Record<string, HeartbeatSample[]> {
  const isoCache = new Map<number, string>();
  const out: Record<string, HeartbeatSample[]> = {};
  for (const [slug, rows] of Object.entries(raw.services)) {
    out[slug] = rows.map((row) => {
      const [slot, checkedAtMs, status, code, latencyMs, errorType] = row;
      let checkedAt = isoCache.get(checkedAtMs);
      if (!checkedAt) {
        checkedAt = new Date(checkedAtMs).toISOString();
        isoCache.set(checkedAtMs, checkedAt);
      }
      return {
        id: `${slug}-${slot}`,
        checkedAt,
        status,
        code,
        latencyMs,
        errorType: errorType ?? null,
      };
    });
  }
  return out;
}

/**
 * Enforces strict monotonic Worker freshness across both (publishedSlot, revision) and lastCheckAt.
 * Never fabricates Date.now() when lastCheckAt is null.
 */
function acceptWorkerFreshness(version: Version | null, lastCheckAt: string | null): void {
  const parsedCheck = lastCheckAt ? Date.parse(lastCheckAt) : NaN;
  const incomingCheckMs = Number.isFinite(parsedCheck) ? parsedCheck : null;

  if (latestWorkerVersion !== null && version !== null) {
    if (compareVersion(version, latestWorkerVersion) < 0) {
      throw new Error("忽略落后版本的状态响应");
    }
  }
  if (
    latestWorkerCheckMs !== null &&
    incomingCheckMs !== null &&
    incomingCheckMs < latestWorkerCheckMs
  ) {
    throw new Error("忽略落后时间的状态响应");
  }

  if (version !== null) {
    if (latestWorkerVersion === null || compareVersion(version, latestWorkerVersion) > 0) {
      latestWorkerVersion = version;
    }
  }
  if (incomingCheckMs !== null) {
    latestWorkerCheckMs = Math.max(latestWorkerCheckMs ?? incomingCheckMs, incomingCheckMs);
  }
}

/**
 * Adapts either V2 numeric payloads or legacy V1 snapshots into StatusResponseV2.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function adaptStatusPayload(raw: any): StatusResponseV2 {
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.services)) {
    throw new Error("Invalid status payload structure");
  }

  if (isValidV2Payload(raw)) {
    return {
      ...raw,
      services: raw.services.map(normalizeEmbyIcon),
    };
  }

  // Legacy V1 adapter (defensive fallback)
  const services: StatusServiceV2[] = raw.services.map((s: Record<string, unknown>) => {
    const slug = String(s.slug || "");
    const hostname = String(s.hostname || "");
    const meta = getServicePresentationMeta(slug, hostname);
    const uptimeObj = (s.uptime || {}) as Record<string, unknown>;
    const timeObj = (s.time || {}) as Record<string, unknown>;
    const rawDays = Array.isArray(s.days) ? (s.days as Record<string, unknown>[]) : [];
    const rawChecks = Array.isArray(s.checks) ? (s.checks as Record<string, unknown>[]) : [];

    const monthBuckets: TimelineBucket[] = rawDays.map((d, idx) => {
      const st = d.status === "nodata" ? "unmonitored" : normalizeStatus(d.status);
      const dateStr = String(d.date || "");
      return {
        id: `${slug}-month-${idx}`,
        label: dateStr.slice(5),
        rangeLabel: dateStr,
        startAt: dateStr ? `${dateStr}T00:00:00.000Z` : new Date().toISOString(),
        endAt: dateStr ? `${dateStr}T23:59:59.000Z` : new Date().toISOString(),
        status: st === "unknown" ? "gap" : st,
        uptimePct: parsePct(d.uptimePct),
        coveragePct: Number(d.checksCount || 0) > 0 ? 100 : st === "unmonitored" ? null : 0,
        avgMs: parseMs(d.avgResponseTime),
        maxMs: parseMs(d.maxResponseTime),
        lastCode: parseMs(d.lastCode),
        sampleCount: Number(d.checksCount || 0),
        expectedSamples: st === "unmonitored" ? 0 : 1,
        downMinutes: Number(d.downMinutes || 0),
      };
    });

    const heartbeats: HeartbeatSample[] = rawChecks.slice(0, 36).map((c, idx) => ({
      id: `${slug}-hb-${idx}`,
      checkedAt: String(c.timestamp || ""),
      status: normalizeStatus(c.status),
      code: parseMs(c.code),
      latencyMs: parseMs(c.responseTime),
      hash: c.hash ? String(c.hash) : null,
    }));

    const buildM = (k: PeriodKey): PeriodMetric => ({
      uptimePct: parsePct(uptimeObj[k]),
      coveragePct: null,
      avgMs: parseMs(timeObj[k]),
      minMs: parseMs(timeObj.min),
      maxMs: parseMs(timeObj.max),
      p75Ms: parseMs(timeObj.p75),
      p95Ms: null,
      sampleCount: heartbeats.length,
      expectedSamples: 0,
    });

    return normalizeEmbyIcon({
      slug,
      name: String(s.name || slug),
      groupId: String(s.groupId || meta.groupId),
      groupLabel: String(s.groupLabel || meta.groupLabel),
      description: String(s.description || meta.description),
      iconUrl: typeof s.iconUrl === "string" ? s.iconUrl : null,
      iconFit: s.iconFit === "cover" ? "cover" : meta.iconFit,
      hostname,
      visitUrl: String(s.visitUrl || "#"),
      monitorUrl: String(s.monitorUrl || ""),
      expectedStatusCodes: [200],
      status: normalizeStatus(s.status),
      lastCheck: {
        code: parseMs(s.lastCode),
        latencyMs: parseMs(s.lastResponseTime),
        checkedAt: typeof s.lastUpdated === "string" ? s.lastUpdated : null,
      },
      startTime: typeof s.startTime === "string" ? s.startTime : null,
      metrics: {
        day: buildM("day"),
        week: buildM("week"),
        month: buildM("month"),
        year: buildM("year"),
        all: buildM("all"),
      },
      timelines: {
        day: monthBuckets,
        week: monthBuckets,
        month: monthBuckets,
        year: monthBuckets,
        all: monthBuckets,
      },
      heartbeats,
    });
  });

  return {
    schemaVersion: 2,
    source: "static-snapshot",
    probeLabel: "静态快照",
    generatedAt: String(raw.generatedAt || new Date().toISOString()),
    lastCheckAt: typeof raw.lastCheckAt === "string" ? raw.lastCheckAt : null,
    intervalSeconds: 86400,
    repo: raw.repo || {
      owner: "chenran71ran-oss",
      name: "upptime-status",
      url: "https://github.com/chenran71ran-oss/upptime-status",
      issuesUrl: "https://github.com/chenran71ran-oss/upptime-status/issues",
    },
    site: raw.site || {
      cname: "status.chenran71ran.cc",
      name: "Cloudflare Status",
      introTitle: "服务运行概览",
      introMessage: "查看各项服务的可用率、响应时间和故障记录。",
    },
    services,
    incidents: Array.isArray(raw.incidents) ? (raw.incidents as IncidentV2[]) : [],
  };
}

async function fetchStaticFallback(
  signal: AbortSignal | undefined,
  priorError: Error | null
): Promise<OverviewResult> {
  throwIfAborted(signal);

  const snapAttempt = createTimedSignal(signal, API_TIMEOUT_MS + 2000);
  try {
    const snapRes = await fetch("/data/status.json", {
      signal: snapAttempt.signal,
      headers: { Accept: "application/json" },
    });
    if (!snapRes.ok || !isJsonResponse(snapRes)) {
      await discardBody(snapRes);
      throw priorError || new Error(`无法加载状态数据 (HTTP ${snapRes.status})`);
    }
    const snapJson = await snapRes.json();
    const adapted = adaptStatusPayload(snapJson);

    // Guard: once Worker has served data, never silently downgrade to equal-or-older static snapshot
    if (latestWorkerVersion !== null || latestWorkerCheckMs !== null) {
      const snapCheckMs = adapted.lastCheckAt ? Date.parse(adapted.lastCheckAt) : NaN;
      if (
        !Number.isFinite(snapCheckMs) ||
        (latestWorkerCheckMs !== null && snapCheckMs <= latestWorkerCheckMs)
      ) {
        throw priorError || new Error("实时状态接口暂不可用");
      }
    }

    return { representation: "static", version: null, data: adapted };
  } finally {
    snapAttempt.cleanup();
  }
}

async function fetchLegacyWorkerStatus(
  signal: AbortSignal | undefined,
  allowCacheReuse: boolean
): Promise<
  { ok: true; result: { representation: "v2"; version: Version | null; data: StatusResponseV2 } } | { ok: false; error: Error }
> {
  throwIfAborted(signal);
  if (
    allowCacheReuse &&
    cachedLegacyV2 &&
    Date.now() - cachedLegacyV2.fetchedAt < LEGACY_V2_REUSE_MS
  ) {
    return {
      ok: true,
      result: {
        representation: "v2",
        version: cachedLegacyV2.version,
        data: cachedLegacyV2.payload,
      },
    };
  }

  const attempt = createTimedSignal(signal, API_TIMEOUT_MS);
  try {
    const res = await fetch("/api/status", {
      signal: attempt.signal,
      headers: { Accept: "application/json" },
    });
    if (!res.ok || !isJsonResponse(res)) {
      await discardBody(res);
      return { ok: false, error: new Error(`状态接口异常 (HTTP ${res.status})`) };
    }
    const json = await res.json();
    if (!isValidV2Payload(json)) {
      return { ok: false, error: new Error("状态接口返回结构不符合 V2 契约") };
    }
    const parsedVer = parseOptionalVersion(json.publishedSlot, json.revision);
    if (parsedVer === "invalid") {
      return { ok: false, error: new Error("状态接口版本字段不完整") };
    }
    if (json.source === "cloudflare-worker") {
      acceptWorkerFreshness(parsedVer, json.lastCheckAt);
    }
    const normalized: StatusResponseV2 = {
      ...json,
      services: json.services.map(normalizeEmbyIcon),
    };
    cachedLegacyV2 = { fetchedAt: Date.now(), version: parsedVer, payload: normalized };
    return {
      ok: true,
      result: {
        representation: "v2",
        version: parsedVer,
        data: normalized,
      },
    };
  } catch (err) {
    if (signal?.aborted) throw err;
    return { ok: false, error: err instanceof Error ? err : new Error("状态接口请求失败") };
  } finally {
    attempt.cleanup();
  }
}

/**
 * Primary overview fetcher returning a plain serializable discriminated `OverviewResult`
 * so TanStack Query structural sharing preserves representation ("v3"|"v2"|"static") and
 * exact `(publishedSlot, revision)` across unlimited updates.
 */
export async function fetchOverviewResult(
  range: PeriodKey,
  signal?: AbortSignal,
  options?: { forceProbeV3?: boolean }
): Promise<OverviewResult> {
  throwIfAborted(signal);
  const now = Date.now();
  if (options?.forceProbeV3) {
    v3OverviewSupport = { state: "unknown", expiresAt: 0 };
    v3DetailSupport = { state: "unknown", expiresAt: 0 };
    cachedLegacyV2 = null;
  }

  let workerError: Error | null = null;
  const shouldTryV3 =
    v3OverviewSupport.state !== "unsupported" || now >= v3OverviewSupport.expiresAt;

  if (shouldTryV3) {
    const attempt = createTimedSignal(signal, API_TIMEOUT_MS);
    let unsupportedByOldWorker = false;
    try {
      const res = await fetch(`/api/overview?range=${encodeURIComponent(range)}`, {
        signal: attempt.signal,
        headers: { Accept: "application/json" },
      });

      if (res.status === 404 || res.status === 405 || res.status === 501) {
        await discardBody(res);
        unsupportedByOldWorker = true;
      } else if (res.ok && !isJsonResponse(res)) {
        await discardBody(res);
        unsupportedByOldWorker = true;
      } else if (res.ok && isJsonResponse(res)) {
        const json = await res.json();
        if (isValidV3OverviewPayload(json, range)) {
          const version: Version = {
            publishedSlot: json.publishedSlot,
            revision: json.revision,
          };
          acceptWorkerFreshness(version, json.lastCheckAt);
          v3OverviewSupport = { state: "supported", expiresAt: 0 };
          return {
            representation: "v3",
            version,
            data: hydrateOverviewV3(json),
          };
        }
        workerError = new Error("状态接口返回结构不符合 V3 契约");
      } else {
        await discardBody(res);
        workerError = new Error(`状态接口异常 (HTTP ${res.status})`);
      }
    } catch (err) {
      if (signal?.aborted) throw err;
      workerError = err instanceof Error ? err : new Error("状态接口请求失败");
    } finally {
      attempt.cleanup();
    }

    if (unsupportedByOldWorker) {
      v3OverviewSupport = { state: "unsupported", expiresAt: Date.now() + V3_UNSUPPORTED_TTL_MS };
      const legacy = await fetchLegacyWorkerStatus(signal, false);
      if (legacy.ok) return legacy.result;
      workerError = legacy.error;
    }
  } else {
    const legacy = await fetchLegacyWorkerStatus(signal, !options?.forceProbeV3);
    if (legacy.ok) return legacy.result;
    workerError = legacy.error;
  }

  return fetchStaticFallback(signal, workerError);
}

/**
 * Pure StatusResponseV2 convenience wrapper (retained for direct non-Query callers).
 */
export async function fetchOverview(
  range: PeriodKey,
  signal?: AbortSignal,
  options?: { forceProbeV3?: boolean }
): Promise<StatusResponseV2> {
  const res = await fetchOverviewResult(range, signal, options);
  return res.data;
}

/**
 * Legacy full V2 status fetcher preserved for backward compatibility.
 */
export async function fetchStatus(signal?: AbortSignal): Promise<StatusResponseV2> {
  throwIfAborted(signal);
  const legacy = await fetchLegacyWorkerStatus(signal, false);
  if (legacy.ok) return legacy.result.data;
  const fallback = await fetchStaticFallback(signal, legacy.error);
  return fallback.data;
}

/**
 * On-demand 9x36 recent heartbeats fetcher preserving strict (publishedSlot, revision) + generatedAt.
 */
export async function fetchHeartbeatsResult(
  signal?: AbortSignal
): Promise<Versioned<Record<string, HeartbeatSample[]>>> {
  throwIfAborted(signal);
  const attempt = createTimedSignal(signal, API_TIMEOUT_MS);
  try {
    const res = await fetch("/api/heartbeats", {
      signal: attempt.signal,
      headers: { Accept: "application/json" },
    });
    if (!res.ok || !isJsonResponse(res)) {
      await discardBody(res);
      throw new Error(`检测记录接口异常 (HTTP ${res.status})`);
    }
    const json = await res.json();
    if (!isValidHeartbeatsV3(json)) {
      throw new Error("检测记录返回结构异常");
    }
    return {
      version: { publishedSlot: json.publishedSlot, revision: json.revision },
      generatedAt: json.generatedAt,
      data: hydrateHeartbeatsV3(json),
    };
  } finally {
    attempt.cleanup();
  }
}

export async function fetchHeartbeats(
  signal?: AbortSignal
): Promise<Record<string, HeartbeatSample[]>> {
  const res = await fetchHeartbeatsResult(signal);
  return res.data;
}

/**
 * On-demand full incidents fetcher preserving top-level (publishedSlot, revision) + generatedAt
 * from the V2 `/api/incidents` endpoint.
 */
export async function fetchIncidentsResult(
  signal?: AbortSignal
): Promise<Versioned<IncidentV2[]>> {
  throwIfAborted(signal);
  const attempt = createTimedSignal(signal, API_TIMEOUT_MS);
  try {
    const res = await fetch("/api/incidents", {
      signal: attempt.signal,
      headers: { Accept: "application/json" },
    });
    if (!res.ok || !isJsonResponse(res)) {
      await discardBody(res);
      throw new Error(`事件记录接口异常 (HTTP ${res.status})`);
    }
    const json = await res.json();
    if (!isValidIncidentsV2(json)) {
      throw new Error("事件记录返回结构异常");
    }
    return {
      version: { publishedSlot: json.publishedSlot!, revision: json.revision! },
      generatedAt: json.generatedAt!,
      data: json.incidents,
    };
  } finally {
    attempt.cleanup();
  }
}

export async function fetchIncidents(signal?: AbortSignal): Promise<IncidentV2[]> {
  const res = await fetchIncidentsResult(signal);
  return res.data;
}

function hydrateV3DetailToService(raw: ServiceDetailResponseV3): StatusServiceV2 {
  const range = raw.range;
  const metrics: Record<PeriodKey, PeriodMetric> = {
    day: range === "day" ? raw.metric : emptyMetric(),
    week: range === "week" ? raw.metric : emptyMetric(),
    month: range === "month" ? raw.metric : emptyMetric(),
    year: range === "year" ? raw.metric : emptyMetric(),
    all: range === "all" ? raw.metric : emptyMetric(),
  };
  const timelines: Record<PeriodKey, TimelineBucket[]> = {
    day: range === "day" ? raw.timeline : [],
    week: range === "week" ? raw.timeline : [],
    month: range === "month" ? raw.timeline : [],
    year: range === "year" ? raw.timeline : [],
    all: range === "all" ? raw.timeline : [],
  };
  return normalizeEmbyIcon({
    ...raw.service,
    metrics,
    timelines,
    heartbeats: raw.series.slice(0, 36),
  });
}

/**
 * On-demand service detail fetcher supporting:
 * - V3 explicit lightweight detail `/api/v3/services/:slug?range=...` (preferred when overview is V3)
 * - Automatic 10m in-memory fallback to V2 `/api/services/:slug?range=...` when a known valid slug
 *   receives 404/405/501/HTML on V3 detail (e.g., intermediate Worker with V3 overview + V2 detail)
 * - Direct V2 `/api/services/:slug?range=...` when overview is V2 (zero wasted V3 404 probes)
 * - Strict version/type/slug/range validation (rejects unversioned detail when overview is versioned,
 *   never fakes 36 heartbeats as a 30d trend on Worker errors).
 */
export async function fetchServiceDetailResult(
  service: StatusServiceV2,
  range: PeriodKey,
  representation: Representation,
  overviewVersion: Version | null,
  signal?: AbortSignal,
  options?: { isKnownValidSlug?: boolean }
): Promise<ServiceDetailResult> {
  throwIfAborted(signal);

  if (representation === "static") {
    const allSeries = service.heartbeats || [];
    const latestMs = allSeries.length
      ? Date.parse(allSeries[0].checkedAt)
      : service.lastCheck.checkedAt
      ? Date.parse(service.lastCheck.checkedAt)
      : Date.now();
    const windowDurations: Record<PeriodKey, number | null> = {
      day: 24 * 3600_000,
      week: 7 * 86400_000,
      month: 30 * 86400_000,
      year: 365 * 86400_000,
      all: null,
    };
    const dur = windowDurations[range];
    const filteredSeries =
      dur === null
        ? allSeries
        : allSeries.filter((pt) => {
            const t = Date.parse(pt.checkedAt);
            return Number.isFinite(t) && t >= latestMs - dur;
          });

    const metric = service.metrics[range] || emptyMetric();
    const timeline = service.timelines[range] || [];
    return {
      representation: "static",
      version: null,
      generatedAt: new Date().toISOString(),
      slug: service.slug,
      range,
      service: {
        ...service,
        metrics: {
          day: service.metrics.day || emptyMetric(),
          week: service.metrics.week || emptyMetric(),
          month: service.metrics.month || emptyMetric(),
          year: service.metrics.year || emptyMetric(),
          all: service.metrics.all || emptyMetric(),
        },
      },
      metric,
      timeline,
      series: filteredSeries,
    };
  }

  const now = Date.now();
  const shouldTryV3Detail =
    representation === "v3" &&
    (v3DetailSupport.state !== "unsupported" || now >= v3DetailSupport.expiresAt);

  if (shouldTryV3Detail) {
    const attempt = createTimedSignal(signal, API_TIMEOUT_MS);
    let fallbackToV2Detail = false;
    try {
      const res = await fetch(
        `/api/v3/services/${encodeURIComponent(service.slug)}?range=${encodeURIComponent(range)}`,
        { signal: attempt.signal, headers: { Accept: "application/json" } }
      );
      if (
        (res.status === 404 || res.status === 405 || res.status === 501 || (res.ok && !isJsonResponse(res))) &&
        options?.isKnownValidSlug !== false
      ) {
        await discardBody(res);
        v3DetailSupport = { state: "unsupported", expiresAt: Date.now() + V3_UNSUPPORTED_TTL_MS };
        fallbackToV2Detail = true;
      } else if (!res.ok || !isJsonResponse(res)) {
        await discardBody(res);
        throw new Error(`服务详情接口异常 (HTTP ${res.status})`);
      } else {
        const json = await res.json();
        if (!isValidServiceDetailV3(json, service.slug, range)) {
          throw new Error("服务详情 V3 返回结构异常");
        }
        v3DetailSupport = { state: "supported", expiresAt: 0 };
        const hydratedSvc = hydrateV3DetailToService(json);
        return {
          representation: "v3",
          version: { publishedSlot: json.publishedSlot, revision: json.revision },
          generatedAt: json.generatedAt,
          slug: service.slug,
          range,
          service: hydratedSvc,
          metric: json.metric,
          timeline: json.timeline,
          series: json.series,
          trend: json.trend,
          incidents: json.incidents,
        };
      }
    } finally {
      attempt.cleanup();
    }
    if (!fallbackToV2Detail) {
      throw new Error("服务详情请求异常");
    }
  }

  // V2 detail path (used directly when overview is V2, or on V3-detail 404 compatibility fallback)
  throwIfAborted(signal);
  const v2Attempt = createTimedSignal(signal, API_TIMEOUT_MS);
  try {
    const res = await fetch(
      `/api/services/${encodeURIComponent(service.slug)}?range=${encodeURIComponent(range)}`,
      { signal: v2Attempt.signal, headers: { Accept: "application/json" } }
    );
    if (!res.ok || !isJsonResponse(res)) {
      await discardBody(res);
      throw new Error(`服务详情接口异常 (HTTP ${res.status})`);
    }
    const json = await res.json();
    if (!isValidServiceDetailV2(json, service.slug, range)) {
      throw new Error("服务详情 V2 返回结构异常");
    }
    const parsedVer = parseOptionalVersion(json.publishedSlot, json.revision);
    if (parsedVer === "invalid") {
      throw new Error("服务详情版本字段不完整");
    }
    // Versioned overview must never accept an unversioned detail payload
    if (overviewVersion !== null && parsedVer === null) {
      throw new Error("已版本化主视图拒绝未版本化服务详情");
    }
    const normalizedSvc = normalizeEmbyIcon(json.service);
    return {
      representation: "v2",
      version: parsedVer,
      generatedAt: json.generatedAt,
      slug: service.slug,
      range,
      service: normalizedSvc,
      metric: normalizedSvc.metrics[range],
      timeline: normalizedSvc.timelines[range],
      series: json.series,
      trend: json.trend,
      incidents: json.incidents,
    };
  } finally {
    v2Attempt.cleanup();
  }
}

/**
 * Legacy compatibility wrapper around fetchServiceDetailResult.
 */
export async function fetchServiceDetail(
  service: StatusServiceV2,
  range: PeriodKey,
  source: StatusResponseV2["source"],
  signal?: AbortSignal
): Promise<ServiceDetailResponseV2> {
  const rep: Representation = source === "static-snapshot" ? "static" : "v2";
  const res = await fetchServiceDetailResult(service, range, rep, null, signal);
  return {
    schemaVersion: 2,
    source,
    ...(res.version
      ? { publishedSlot: res.version.publishedSlot, revision: res.version.revision }
      : {}),
    generatedAt: res.generatedAt,
    range: res.range,
    service: res.service,
    series: res.series,
    ...(res.trend ? { trend: res.trend } : {}),
    ...(res.incidents ? { incidents: res.incidents } : {}),
  };
}
