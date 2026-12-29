import { test } from "node:test";
import assert from "node:assert/strict";
import { applyMigrations, startWorker } from "../local.mjs";
import { DAY, SLOT, buildPeriods } from "../../shared/periods.ts";
import { getServicePresentationMeta } from "../../shared/services.ts";
import config from "../src/targets.json" with { type: "json" };

// ============================================================================
// Path A: Empty DB applying 0001_monitor.sql then 0002_v2_2_views.sql
// ============================================================================
test("Migrations Path A: empty DB applies 0001 -> 0002 cleanly, records d1_migrations, runs collect & API reads", async (t) => {
  const { mf, db, worker } = await startWorker({
    applyMigrations: false,
    seedHistory: false,
    async outboundService(request) {
      const host = new URL(request.url).hostname.split(".")[0];
      const code = host === "radar" ? 401 : host === "home" ? 302 : 200;
      return new Response(null, { status: code });
    },
  });
  t.after(() => mf.dispose());

  // Apply all migrations in order
  const applied = await applyMigrations(db);
  assert.deepEqual(applied, ["0001_monitor.sql", "0002_v2_2_views.sql"]);

  // Idempotent re-apply
  const reapplied = await applyMigrations(db);
  assert.deepEqual(reapplied, []);

  // Verify d1_migrations tracking table
  const migRows = (await db.prepare("SELECT name FROM d1_migrations ORDER BY name").all()).results;
  assert.deepEqual(
    migRows.map((r) => r.name),
    ["0001_monitor.sql", "0002_v2_2_views.sql"],
  );

  // Verify all expected tables, indexes, and triggers exist in sqlite_master
  const master = (await db.prepare("SELECT type, name FROM sqlite_master").all()).results;
  const tables = new Set(master.filter((r) => r.type === "table").map((r) => r.name));
  const indexes = new Set(master.filter((r) => r.type === "index").map((r) => r.name));
  const triggers = new Set(master.filter((r) => r.type === "trigger").map((r) => r.name));

  for (const tbl of [
    "checks",
    "service_state",
    "incidents",
    "rollups",
    "snapshots",
    "maintenance_state",
    "published_state",
    "published_views",
    "sealed_periods",
    "d1_migrations",
  ]) {
    assert.ok(tables.has(tbl), `expected table ${tbl}`);
  }
  for (const idx of ["checks_expiry", "one_open", "incidents_state_opened", "rollups_slug_unit_at"]) {
    assert.ok(indexes.has(idx), `expected index ${idx}`);
  }
  assert.ok(triggers.has("record_check"), "expected trigger record_check");

  // Run collect + verify V2.2 and legacy API reads
  const slot0 = Date.UTC(2026, 11, 29, 10, 0, 0);
  const res = await worker.scheduled({ scheduledTime: slot0, cron: "*/5 * * * *" });
  assert.equal(res.outcome, "ok");

  for (const endpoint of [
    "/api/overview?range=month",
    "/api/status",
    "/api/heartbeats",
    "/api/incidents",
    "/api/services/emby?range=day",
  ]) {
    const resp = await mf.dispatchFetch("http://localhost" + endpoint);
    assert.equal(resp.status, 200, `${endpoint} should return 200`);
    const body = await resp.json();
    assert.equal(body.publishedSlot, slot0, `${endpoint} publishedSlot mismatch`);
  }
});

// ============================================================================
// Path B: Pre-populated 0001_monitor.sql DB -> incremental upgrade to 0002_v2_2_views.sql
// Verifies:
// 1. Zero-downtime bridge BEFORE first V2.2 Cron (GET /api/status serves snapshots(id=1))
// 2. Row counts, historical rollups, open & closed incidents 100% preserved
// 3. First V2.2 Cron runs cleanly -> published_state & published_views populated,
//    historical rollups NOT double-counted, open incident preserved then closed accurately
// 4. Rollback safety: all 0001 tables intact & readable by Old Worker SQL queries
// ============================================================================
test("Migrations Path B: incremental upgrade from pre-populated 0001 DB -> 0002 with zero-downtime bridge & rollback safety", async (t) => {
  let embyFail = true;

  const { mf, db, worker } = await startWorker({
    applyMigrations: false,
    seedHistory: false,
    async outboundService(request) {
      const host = new URL(request.url).hostname.split(".")[0];
      const code =
        host === "emby" && embyFail ? 503 : host === "radar" ? 401 : host === "home" ? 302 : 200;
      return new Response(null, { status: code });
    },
  });
  t.after(() => mf.dispose());

  // Step 1: Apply ONLY 0001_monitor.sql
  const firstApplied = await applyMigrations(db, { upTo: "0001" });
  assert.deepEqual(firstApplied, ["0001_monitor.sql"]);

  const today = Date.UTC(2026, 11, 29);
  const slot0 = today + 10 * 3_600_000;
  const slot1 = slot0 + SLOT;
  const slot2 = slot0 + 2 * SLOT;
  const slot3 = slot0 + 3 * SLOT;
  const slot4 = slot0 + 4 * SLOT;

  // Seed 10 days of historical day rollups (< today) for all 9 targets
  const historicStmts = [];
  for (const target of config.targets) {
    for (let d = 10; d >= 1; d--) {
      const at = today - d * DAY;
      const downMinutes = target.slug === "emby" && d === 3 ? 30 : 0;
      historicStmts.push(
        db
          .prepare(
            `INSERT INTO rollups(slug, unit, at, n, down, degraded, timed, sum, min, max, code, downMinutes)
             VALUES (?, 'day', ?, 1, 0, 0, 1, 45, 45, 45, 200, ?)`,
          )
          .bind(target.slug, at, downMinutes),
      );
    }
  }
  await db.batch(historicStmts);

  // Seed 3 live slots into checks (triggering 0001 record_check -> service_state, rollups, incidents):
  // - slot0: paperless down (opens incident #1)
  // - slot1: paperless up (closes incident #1 -> 1 closed incident!)
  // - slot2: emby down (opens incident #2 -> 1 open incident!)
  const liveInsertStmts = [];
  for (const s of [slot0, slot1, slot2]) {
    for (const target of config.targets) {
      let status = "up";
      let code = target.slug === "github-radar" ? 401 : target.slug === "home-lab" ? 302 : 200;
      let ms = 25;
      if (s === slot0 && target.slug === "paperless") {
        status = "down";
        code = 503;
        ms = 300;
      } else if (s === slot2 && target.slug === "emby") {
        status = "down";
        code = 503;
        ms = 400;
      }
      liveInsertStmts.push(
        db
          .prepare(
            `INSERT INTO checks(slug, slot, checked, code, ms, error, status, retry_code, retry_ms, retry_error)
             VALUES (?, ?, ?, ?, ?, NULL, ?, NULL, NULL, NULL)`,
          )
          .bind(target.slug, s, s + 50, code, ms, status),
      );
    }
  }
  await db.batch(liveInsertStmts);

  // Build and store a valid 0001 V2 snapshots(id=1) row matching slot2
  const legacyServices = config.targets.map((target) => {
    const pres = getServicePresentationMeta(target.slug);
    const isEmby = target.slug === "emby";
    const status = isEmby ? "down" : "up";
    const checkedIso = new Date(slot2 + 50).toISOString();
    const first = today - 10 * DAY;
    const periods = buildPeriods({
      slug: target.slug,
      first,
      liveStart: slot0,
      latestSlot: slot2,
      end: slot2 + 50,
      days: [
        { at: today - DAY, n: 1, down: 0, degraded: 0, timed: 1, sum: 45, min: 45, max: 45, code: 200, downMinutes: 0 },
        { at: today, n: 3, down: isEmby ? 1 : 0, degraded: 0, timed: 3, sum: isEmby ? 450 : 75, min: 25, max: isEmby ? 400 : 25, code: isEmby ? 503 : 200, downMinutes: 0 },
      ],
      hours: [
        { at: today + 10 * 3_600_000, n: 3, down: isEmby ? 1 : 0, degraded: 0, timed: 3, sum: isEmby ? 450 : 75, min: 25, max: isEmby ? 400 : 25, code: isEmby ? 503 : 200, downMinutes: 0 },
      ],
    });
    return {
      ...target,
      ...pres,
      status,
      lastCheck: { checkedAt: checkedIso, latencyMs: isEmby ? 400 : 25, code: isEmby ? 503 : 200 },
      startTime: new Date(first).toISOString(),
      heartbeats: [
        { id: `${target.slug}-${slot2}`, checkedAt: checkedIso, status, code: isEmby ? 503 : 200, latencyMs: isEmby ? 400 : 25, errorType: null },
      ],
      ...periods,
    };
  });

  const legacySnapshotPayload = JSON.stringify({
    schemaVersion: 2,
    source: "cloudflare-worker",
    probeLabel: "Cloudflare",
    generatedAt: new Date(slot2 + 100).toISOString(),
    lastCheckAt: new Date(slot2 + 50).toISOString(),
    intervalSeconds: 300,
    repo: config.repo,
    site: config.site,
    services: legacyServices,
    incidents: [
      {
        number: -2,
        affectedSlugs: ["emby"],
        title: "emby 服务中断",
        state: "open",
        createdAt: new Date(slot2 + 50).toISOString(),
        updatedAt: new Date(slot2 + 50).toISOString(),
        closedAt: null,
        comments: 0,
        htmlUrl: "",
        labels: [],
        bodyPreview: "连续两次检测未通过，正在持续检测。",
      },
      {
        number: -1,
        affectedSlugs: ["paperless"],
        title: "PaperLess 服务中断",
        state: "closed",
        createdAt: new Date(slot0 + 50).toISOString(),
        updatedAt: new Date(slot1 + 50).toISOString(),
        closedAt: new Date(slot1 + 50).toISOString(),
        comments: 0,
        htmlUrl: "",
        labels: [],
        bodyPreview: "检测已恢复正常。",
      },
    ],
  });
  await db
    .prepare("INSERT INTO snapshots(id, slot, payload) VALUES (1, ?, ?)")
    .bind(slot2, legacySnapshotPayload)
    .run();

  // Capture exact pre-upgrade baseline
  const preChecks = await db.prepare("SELECT count(*) FROM checks").first("count(*)");
  const preRollups = await db.prepare("SELECT count(*) FROM rollups").first("count(*)");
  const preHistoricRows = (
    await db.prepare("SELECT * FROM rollups WHERE unit='day' AND at<? ORDER BY slug, at").bind(today).all()
  ).results;
  const preIncidents = (await db.prepare("SELECT * FROM incidents ORDER BY id").all()).results;
  assert.equal(preChecks, 27);
  assert.equal(preHistoricRows.length, 90);
  assert.equal(preIncidents.length, 2);
  assert.equal(preIncidents.filter((i) => i.closed === null).length, 1);
  assert.equal(preIncidents.filter((i) => i.closed !== null).length, 1);

  // Step 2: Incrementally apply 0002_v2_2_views.sql
  const secondApplied = await applyMigrations(db);
  assert.deepEqual(secondApplied, ["0002_v2_2_views.sql"]);

  // Verification 1: Zero-downtime bridge BEFORE first V2.2 Cron
  assert.equal(
    await db.prepare("SELECT count(*) FROM published_state").first("count(*)"),
    0,
    "published_state must be empty before first V2.2 Cron",
  );
  const bridgeStatusRes = await mf.dispatchFetch("http://localhost/api/status");
  assert.equal(bridgeStatusRes.status, 200);
  assert.equal(await bridgeStatusRes.text(), legacySnapshotPayload, "GET /api/status must serve snapshots(id=1) verbatim");

  const bridgeOverviewRes = await mf.dispatchFetch("http://localhost/api/overview?range=month");
  assert.equal(bridgeOverviewRes.status, 200);
  const bridgeOverview = await bridgeOverviewRes.json();
  assert.equal(bridgeOverview.schemaVersion, 3);
  assert.equal(bridgeOverview.publishedSlot, slot2);
  assert.equal(bridgeOverview.openIncidentCount, 1);

  // Verification 2: Row counts, historical rollups, open & closed incidents 100% preserved
  assert.equal(await db.prepare("SELECT count(*) FROM checks").first("count(*)"), preChecks);
  assert.equal(await db.prepare("SELECT count(*) FROM rollups").first("count(*)"), preRollups);
  const postMigHistoric = (
    await db.prepare("SELECT * FROM rollups WHERE unit='day' AND at<? ORDER BY slug, at").bind(today).all()
  ).results;
  assert.deepEqual(postMigHistoric, preHistoricRows);
  const postMigIncidents = (await db.prepare("SELECT * FROM incidents ORDER BY id").all()).results;
  assert.deepEqual(postMigIncidents, preIncidents);

  // Verification 3: First V2.2 Cron runs cleanly (emby still down -> open incident preserved, not duplicated)
  embyFail = true;
  assert.equal((await worker.scheduled({ scheduledTime: slot3, cron: "*/5 * * * *" })).outcome, "ok");

  const pubState3 = await db.prepare("SELECT slot, revision FROM published_state WHERE id=1").first();
  assert.equal(pubState3.slot, slot3);
  assert.equal(pubState3.revision, 1);
  const pubView3 = await db
    .prepare("SELECT slot, payload FROM published_views WHERE view_key='overview:month'")
    .first();
  assert.equal(pubView3.slot, slot3);
  const ov3 = JSON.parse(pubView3.payload);
  assert.equal(ov3.openIncidentCount, 1);
  assert.equal(ov3.services.find((s) => s.slug === "emby").status, "down");

  // Historical rollups (< today) must NOT be double-counted or modified
  const historicAfterCron = (
    await db.prepare("SELECT * FROM rollups WHERE unit='day' AND at<? ORDER BY slug, at").bind(today).all()
  ).results;
  assert.deepEqual(historicAfterCron, preHistoricRows, "historical rollups must be untouched after V2.2 Cron");

  // Open incident preserved with exact original id & opened timestamp
  const incidentsAfterSlot3 = (await db.prepare("SELECT * FROM incidents ORDER BY id").all()).results;
  assert.deepEqual(incidentsAfterSlot3, preIncidents);

  // Next V2.2 Cron recovers emby -> pre-existing open incident closed accurately
  embyFail = false;
  assert.equal((await worker.scheduled({ scheduledTime: slot4, cron: "*/5 * * * *" })).outcome, "ok");
  const incidentsAfterSlot4 = (await db.prepare("SELECT * FROM incidents ORDER BY id").all()).results;
  assert.equal(incidentsAfterSlot4.length, 2);
  assert.equal(incidentsAfterSlot4[0].id, preIncidents[0].id);
  assert.equal(incidentsAfterSlot4[0].closed, preIncidents[0].closed);
  assert.equal(incidentsAfterSlot4[1].id, preIncidents[1].id);
  assert.equal(incidentsAfterSlot4[1].opened, preIncidents[1].opened);
  assert.ok(incidentsAfterSlot4[1].closed !== null, "pre-existing open incident must close cleanly on recovery");

  // Verification 4: Rollback safety — all 0001 tables & Old Worker SQL queries remain intact & readable
  const snapRow = await db.prepare("SELECT slot, payload FROM snapshots WHERE id=1").first();
  assert.equal(snapRow.slot, slot2);
  assert.equal(JSON.parse(snapRow.payload).schemaVersion, 2);

  const oldWorkerStates = (await db.prepare("SELECT slug, first_slot, last_slot FROM service_state").all()).results;
  assert.equal(oldWorkerStates.length, 9);
  assert.ok(oldWorkerStates.every((s) => s.first_slot === slot0 && s.last_slot === slot4));

  const oldWorkerChecks = await db.prepare("SELECT count(*) FROM checks").first("count(*)");
  assert.equal(oldWorkerChecks, 5 * 9);

  const oldWorkerRollups = (
    await db.prepare("SELECT slug, unit, at, n, down, degraded, timed, sum, min, max, code, downMinutes FROM rollups WHERE unit='day' ORDER BY at").all()
  ).results;
  assert.equal(oldWorkerRollups.length, 99); // 90 historical + 9 today

  const oldWorkerIncidents = (
    await db
      .prepare("SELECT id, slug, opened, closed FROM incidents ORDER BY closed IS NOT NULL, opened DESC LIMIT 50")
      .all()
  ).results;
  assert.equal(oldWorkerIncidents.length, 2);
  assert.ok(oldWorkerIncidents.every((i) => i.closed !== null));

  const triggerStillExists = await db
    .prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name='record_check'")
    .first("name");
  assert.equal(triggerStillExists, "record_check");
});
