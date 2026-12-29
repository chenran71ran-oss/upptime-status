import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { startWorker } from "../local.mjs";
import { DAY, HOUR, SLOT } from "../../shared/periods.ts";
import config from "../src/targets.json" with { type: "json" };

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FAULT_WORKER_ENTRY = path.join(__dirname, "helpers", "fault-worker.mjs");
const RANGES = ["day", "week", "month", "year", "all"];

test("R5: 9 slugs x 5 ranges V2 full detail matches /api/status value-for-value; V3 detail & ETag/304 coherence", async (t) => {
  const { mf, db, worker } = await startWorker({
    entryPoint: FAULT_WORKER_ENTRY,
    seedHistory: false,
    outboundService(req) {
      const host = new URL(req.url).hostname.split(".")[0];
      return new Response(null, { status: host === "radar" ? 401 : host === "home" ? 302 : 200 });
    },
  });
  t.after(() => mf.dispose());

  // Seed 10 historic days + 48h (576 slots? keep fast: 60 slots across 3 UTC days) for all 9 slugs
  const day0 = Date.UTC(2026, 11, 15);
  const liveDay0 = Date.UTC(2026, 11, 26); // 11 historic days before live cutover
  const stmts = [];
  for (const target of config.targets) {
    for (let d = 0; d < 11; d++) {
      const at = day0 + d * DAY;
      stmts.push(
        db
          .prepare("INSERT INTO rollups VALUES (?, 'day', ?, 1, 0, 0, 1, ?, ?, ?, 200, 0)")
          .bind(target.slug, at, 100 + d * 5, 100 + d * 5, 100 + d * 5),
      );
    }
    // 50 checks spanning 3 UTC days (day 0, day 1, day 2) with 1 incident on emby
    for (let i = 0; i < 48; i++) {
      const slot = liveDay0 + i * HOUR; // 1 check/hr across 48h -> crosses 2 UTC day boundaries
      const isDown = target.slug === "emby" && i === 20;
      const ms = isDown ? null : 50 + (i % 7) * 10;
      stmts.push(
        db
          .prepare("INSERT INTO checks VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL)")
          .bind(
            target.slug,
            slot,
            slot + 150,
            isDown ? null : target.expectedStatusCodes[0],
            ms,
            isDown ? "TimeoutError" : null,
            isDown ? "down" : "up",
          ),
      );
    }
  }
  await db.batch(stmts);

  // Publish final live slot via V2.2 Cron on UTC day 2
  const finalSlot = liveDay0 + 48 * HOUR;
  await worker.fetch(`http://localhost/__test/set-clock?now=${finalSlot + 45_000}`);
  assert.equal((await worker.scheduled({ scheduledTime: finalSlot, cron: "*/5 * * * *" })).outcome, "ok");

  // Default range checks + invalid route/method/range checks
  const defV2 = await worker.fetch("http://localhost/api/services/emby");
  assert.equal(defV2.status, 200);
  assert.equal((await defV2.json()).range, "day");
  const defV3 = await worker.fetch("http://localhost/api/v3/services/emby");
  assert.equal(defV3.status, 200);
  const defV3Json = await defV3.json();
  assert.equal(defV3Json.schemaVersion, 3);
  assert.equal(defV3Json.view, "service-detail");
  assert.equal(defV3Json.range, "day");
  assert.equal((await worker.fetch("http://localhost/api/v3/services/nope")).status, 404);
  assert.equal((await worker.fetch("http://localhost/api/v3/services/emby?range=bad")).status, 400);
  assert.equal((await worker.fetch("http://localhost/api/v3/services/emby", { method: "POST" })).status, 405);

  // Fetch canonical full V2 /api/status
  const statusJson = await (await worker.fetch("http://localhost/api/status")).json();
  assert.equal(statusJson.publishedSlot, finalSlot);
  assert.equal(statusJson.services.length, 9);
  const statusBySlug = new Map(statusJson.services.map((s) => [s.slug, s]));

  // Verify ALL 9 slugs x ALL 5 ranges!
  for (const target of config.targets) {
    const refSvc = statusBySlug.get(target.slug);
    assert.ok(refSvc);
    for (const range of RANGES) {
      const [resV2, resV3] = await Promise.all([
        worker.fetch(`http://localhost/api/services/${target.slug}?range=${range}`),
        worker.fetch(`http://localhost/api/v3/services/${target.slug}?range=${range}`),
      ]);
      assert.equal(resV2.status, 200);
      assert.equal(resV3.status, 200);
      assert.ok(resV2.headers.get("etag"), "V2 detail must emit strong ETag");
      assert.ok(resV3.headers.get("etag"), "V3 detail must emit strong ETag");
      assert.notEqual(resV2.headers.get("etag"), resV3.headers.get("etag"), "V2 and V3 must use distinct ETag namespaces");

      const detV2 = await resV2.json();
      const detV3 = await resV3.json();

      // V2 service must match /api/status VALUE-FOR-VALUE on ALL 5 timelines & ALL 5 metrics
      // (only the requested `range` metric may populate raw-sample p75Ms/p95Ms!)
      assert.equal(detV2.schemaVersion, 2);
      assert.equal(detV2.publishedSlot, finalSlot);
      assert.equal(detV2.range, range);
      assert.deepEqual(detV2.service.timelines, refSvc.timelines, `${target.slug}/${range}: all 5 timelines must equal /api/status`);
      assert.deepEqual(detV2.service.heartbeats, refSvc.heartbeats, `${target.slug}/${range}: heartbeats must equal /api/status`);
      for (const k of RANGES) {
        if (k === range) {
          const { p75Ms: _p75, p95Ms: _p95, ...v2Rest } = detV2.service.metrics[k];
          const { p75Ms: _r75, p95Ms: _r95, ...refRest } = refSvc.metrics[k];
          assert.deepEqual(v2Rest, refRest, `${target.slug}/${range}: selected metric base fields must match /api/status`);
        } else {
          assert.deepEqual(detV2.service.metrics[k], refSvc.metrics[k], `${target.slug}/${range}: non-selected metric[${k}] must equal /api/status`);
        }
      }

      // V3 detail matches V2 on selected range and carries ZERO empty placeholder arrays for other ranges
      assert.equal(detV3.schemaVersion, 3);
      assert.equal(detV3.view, "service-detail");
      assert.equal(detV3.publishedSlot, finalSlot);
      assert.equal(detV3.revision, 1);
      assert.equal(detV3.range, range);
      assert.equal("metrics" in detV3.service, false);
      assert.equal("timelines" in detV3.service, false);
      assert.deepEqual(detV3.metric, detV2.service.metrics[range]);
      assert.deepEqual(detV3.timeline, detV2.service.timelines[range]);
      assert.deepEqual(detV3.series, detV2.series);
    }
  }

  // Verify ETag / 304 coherence on same-slot revision bump (rev 1 -> rev 2 must NOT return stale 304!)
  const r1 = await worker.fetch("http://localhost/api/v3/services/emby?range=month");
  const etagRev1 = r1.headers.get("etag");
  const r304 = await worker.fetch("http://localhost/api/v3/services/emby?range=month", {
    headers: { "If-None-Match": etagRev1 },
  });
  assert.equal(r304.status, 304);

  // Bump revision to 2 on the exact same publishedSlot
  await db.prepare("UPDATE published_state SET revision=2 WHERE id=1").run();
  const rRev2 = await worker.fetch("http://localhost/api/v3/services/emby?range=month", {
    headers: { "If-None-Match": etagRev1 },
  });
  assert.equal(rRev2.status, 200, "same-slot revision bump MUST return 200, never stale 304");
  assert.notEqual(rRev2.headers.get("etag"), etagRev1);
  assert.equal((await rRev2.json()).revision, 2);
});

test("R5: 0002 applied before first V2.2 Cron bridges real D1 checks (>36) and month trend without leaking uncommitted slot B", async (t) => {
  const { mf, db, worker } = await startWorker({
    seedHistory: false,
    applyMigrations: true,
  });
  t.after(() => mf.dispose());

  // Construct an existing 0001 DB with 60 real 5-min checks (>36!) across 2 UTC days,
  // while snapshots(id=1) only stores 36 heartbeats (exactly like 95581bb Worker!)
  const day0 = Date.UTC(2026, 11, 26, 22, 0, 0); // 22:00Z -> crosses midnight into Dec 27!
  const legacySlot = day0 + 59 * SLOT; // 60 checks = 5 hours across 2 UTC days
  const stmts = [];
  for (let i = 0; i < 60; i++) {
    const s = day0 + i * SLOT;
    stmts.push(
      db
        .prepare("INSERT INTO checks VALUES ('emby', ?, ?, 200, ?, NULL, 'up', NULL, NULL, NULL)")
        .bind(s, s + 100, 100 + i),
    );
  }
  await db.batch(stmts);

  // Also add an uncommitted future slot B check (+5m, 999ms down!) after legacySlot
  const uncommittedB = legacySlot + SLOT;
  await db
    .prepare("INSERT INTO checks VALUES ('emby', ?, ?, 503, 999, NULL, 'down', 503, 999, NULL)")
    .bind(uncommittedB, uncommittedB + 50)
    .run();

  // Build legacy snapshots(id=1) anchored at legacySlot with ONLY 36 heartbeats
  const thirtySixHb = Array.from({ length: 36 }, (_, idx) => {
    const s = legacySlot - idx * SLOT;
    return { id: `emby-${s}`, checkedAt: new Date(s + 100).toISOString(), status: "up", code: 200, latencyMs: 159 - idx };
  });
  const dayStartIso = new Date(Date.UTC(2026, 11, 26)).toISOString();
  const makeBucket = (startMs, endMs) => ({
    id: `emby-${startMs}`, label: "", rangeLabel: "",
    startAt: new Date(startMs).toISOString(), endAt: new Date(endMs).toISOString(),
    status: "up", uptimePct: 100, coveragePct: 100, avgMs: 130, maxMs: 159, lastCode: 200, sampleCount: 30, expectedSamples: 30, downMinutes: 0,
  });
  const m = { uptimePct: 100, coveragePct: 100, avgMs: 130, minMs: 100, maxMs: 159, p75Ms: null, p95Ms: null, sampleCount: 60, expectedSamples: 60 };
  const legacySnapshot = {
    schemaVersion: 2,
    source: "cloudflare-worker",
    probeLabel: "Cloudflare",
    generatedAt: new Date(legacySlot + 200).toISOString(),
    lastCheckAt: new Date(legacySlot + 100).toISOString(),
    intervalSeconds: 300,
    repo: config.repo,
    site: config.site,
    services: config.targets.map((tgt) => ({
      ...tgt,
      groupId: "apps", groupLabel: "应用与媒体", description: "", iconFit: "contain",
      status: "up",
      lastCheck: { checkedAt: new Date(legacySlot + 100).toISOString(), latencyMs: 159, code: 200 },
      startTime: dayStartIso,
      metrics: { day: m, week: m, month: m, year: m, all: m },
      timelines: {
        day: [makeBucket(day0, legacySlot + SLOT)],
        week: [makeBucket(day0, legacySlot + SLOT)],
        month: [makeBucket(Date.UTC(2026, 11, 26), Date.UTC(2026, 11, 27)), makeBucket(Date.UTC(2026, 11, 27), Date.UTC(2026, 11, 28))],
        year: [makeBucket(Date.UTC(2026, 11, 26), Date.UTC(2026, 11, 28))],
        all: [makeBucket(Date.UTC(2026, 11, 26), Date.UTC(2026, 11, 28))],
      },
      heartbeats: tgt.slug === "emby" ? thirtySixHb : [],
    })),
    incidents: [],
  };
  await db
    .prepare("INSERT INTO snapshots(id, slot, payload) VALUES (1, ?, ?)")
    .bind(legacySlot, JSON.stringify(legacySnapshot))
    .run();

  // Confirm published_state is empty (first V2.2 Cron has NOT run yet)
  assert.equal(await db.prepare("SELECT count(*) FROM published_state").first("count(*)"), 0);

  // 1. 24h detail MUST return ALL 60 real D1 checks (NOT truncated 36 heartbeats!) and exclude uncommitted B!
  const detDay = await (await worker.fetch("http://localhost/api/services/emby?range=day")).json();
  assert.equal(detDay.publishedSlot, legacySlot);
  assert.equal(detDay.series.length, 60, "bridge must read all 60 real checks from D1, not truncate to 36");
  assert.ok(detDay.series.every((pt) => pt.latencyMs !== 999 && pt.status === "up"), "uncommitted slot B must not leak into bridge series");
  assert.equal(detDay.service.metrics.day.p75Ms, 144);
  assert.equal(detDay.service.metrics.day.p95Ms, 156);

  // 2. month detail MUST include real multi-day trend.points from D1 (NOT missing trend!), excluding uncommitted B's 999ms/down!
  const detMonthV2 = await (await worker.fetch("http://localhost/api/services/emby?range=month")).json();
  const detMonthV3 = await (await worker.fetch("http://localhost/api/v3/services/emby?range=month")).json();
  assert.ok(detMonthV2.trend && detMonthV2.trend.points.length === 2, "bridge must provide real 2-day month trend from D1 rollups");
  assert.ok(detMonthV2.trend.points.every((p) => p.status === "up" && p.latencyMs < 200), "uncommitted slot B must not pollute bridge trend");
  assert.equal(detMonthV2.incidents.filter((i) => i.state === "open").length, 0, "uncommitted slot B incident must not leak into bridge");
  assert.equal(detMonthV3.schemaVersion, 3);
  assert.equal(detMonthV3.trend.points.length, 2);
});
