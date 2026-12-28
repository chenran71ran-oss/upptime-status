export type ServiceStatus = "up" | "degraded" | "down" | "unknown";

export type BucketStatus = "up" | "degraded" | "down" | "unmonitored" | "gap";

export type DataFreshnessLevel = "fresh" | "stale" | "unavailable";

export type PeriodKey = "day" | "week" | "month" | "year" | "all";

export type BarMode = PeriodKey | "heartbeat";

export type DataSourceKind = "cloudflare-worker" | "static-snapshot";

export interface DataFreshness {
  /** When the status payload / snapshot was generated */
  generatedAt: string;
  /** Latest actual service probe completion timestamp */
  lastCheckAt: string | null;
  /** When the browser last received this payload */
  fetchedAt: string;
  level: DataFreshnessLevel;
  ageMinutes: number | null;
  expectedIntervalSeconds: number;
}

export interface PeriodMetric {
  uptimePct: number | null;
  coveragePct: number | null;
  avgMs: number | null;
  minMs: number | null;
  maxMs: number | null;
  p75Ms: number | null;
  p95Ms: number | null;
  sampleCount: number;
  expectedSamples: number;
}

export interface TimelineBucket {
  id: string;
  label: string;
  rangeLabel: string;
  startAt: string;
  endAt: string;
  status: BucketStatus;
  uptimePct: number | null;
  coveragePct: number | null;
  avgMs: number | null;
  maxMs: number | null;
  lastCode: number | null;
  sampleCount: number;
  expectedSamples: number;
  downMinutes: number;
}

export interface HeartbeatSample {
  id: string;
  checkedAt: string;
  status: ServiceStatus;
  code: number | null;
  latencyMs: number | null;
  colo?: string | null;
  hash?: string | null;
  errorType?: string | null;
}

export interface LastCheckSummary {
  code: number | null;
  latencyMs: number | null;
  checkedAt: string | null;
  colo?: string | null;
}

export interface StatusServiceV2 {
  slug: string;
  name: string;
  groupId: string;
  groupLabel: string;
  description: string;
  iconUrl: string | null;
  iconFit: "cover" | "contain";
  hostname: string;
  visitUrl: string;
  monitorUrl: string;
  expectedStatusCodes: number[];
  status: ServiceStatus;
  lastCheck: LastCheckSummary;
  startTime: string | null;
  metrics: Record<PeriodKey, PeriodMetric>;
  timelines: Record<PeriodKey, TimelineBucket[]>;
  heartbeats: HeartbeatSample[];
}

export interface IncidentV2 {
  number: number;
  title: string;
  state: "open" | "closed";
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  comments: number;
  htmlUrl: string;
  labels: string[];
  bodyPreview: string;
  affectedSlugs?: string[];
}

export interface RepoMetadata {
  owner: string;
  name: string;
  url: string;
  issuesUrl: string;
}

export interface SiteMetadata {
  cname: string;
  name: string;
  introTitle: string;
  introMessage: string;
}

export interface StatusResponseV2 {
  schemaVersion: 2;
  source: DataSourceKind;
  probeLabel: string;
  generatedAt: string;
  lastCheckAt: string | null;
  intervalSeconds: number;
  repo: RepoMetadata;
  site: SiteMetadata;
  services: StatusServiceV2[];
  incidents: IncidentV2[];
}

export interface ServiceDetailResponseV2 {
  schemaVersion: 2;
  source: DataSourceKind;
  generatedAt: string;
  range: PeriodKey;
  service: StatusServiceV2;
  series: HeartbeatSample[];
  /** Optional aggregate chart, separate from the recent individual probes. */
  trend?: { intervalSeconds: number; points: HeartbeatSample[] };
}
