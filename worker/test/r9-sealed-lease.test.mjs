import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { seedHistoricalRollups, startWorker } from "../local.mjs";
import { DAY, SLOT } from "../../shared/periods.ts";
import config from "../src/targets.json" with { type: "json" };

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FAULT_WORKER_ENTRY = path.join(__dirname, "helpers", "fault-worker.mjs");

test("R9: 20 concurrent cold reads across 2 independent isolates perform ONLY 1 historical seal scan & 1 commit; stale lease cannot overwrite; history_epoch invalidates", async (t) => {
  // Barrier synchronization via outboundService (each of the 20 independent HTTP requests holds
  // 1 fetch, well within workerd's per-request limit) + 5s safety timeout.
  let arrived = 0;
  let releaseAll;
  const gate = new Promise((r) => {
    releaseAll = r;
  });
  const safetyTimer = setTimeout(() => releaseAll(), 5_000);
  t.after(() => clearTimeout(safetyTimer));

  const { mf, db, worker, secondaryWorker } = await startWorker({
    entryPoint: FAULT_WORKER_ENTRY,
    secondaryIsolate: true,
    seedHistory: false,
    async outboundService(req) {
      const url = new URL(req.url);
      if (url.hostname === "barrier.test") {
        arrived++;
        if (arrived >= 20) releaseAll();
        await gate;
        return new Response("go", { status: 200 });
      }
      const host = url.hostname.split(".")[0];
      return new Response(null, { status: host === "radar" ? 401 : host === "home" ? 302 : 200 });
    },
  });
  t.after(() => mf.dispose());

  // Seed 59 historic daily rollups (leaving today-35d as a gap for backfill test) x 9 slugs + publish today's live slot
  const today = Date.UTC(2026, 11, 29);
  const stmts = [];
  for (const target of config.targets) {
    for (let d = 60; d >= 1; d--) {
      if (d === 35) continue;
      stmts.push(
        db
          .prepare("INSERT INTO rollups VALUES (?, 'day', ?, 1, 0, 0, 1, 120, 120, 120, 200, 0)")
          .bind(target.slug, today - d * DAY),
      );
    }
  }
  await db.batch(stmts);

  const slot = today + 12 * 3600_000;
  await worker.fetch(`http://localhost/__test/set-clock?now=${slot + 10_000}`);
  await secondaryWorker.fetch(`http://localhost/__test/set-clock?now=${slot + 10_000}`);
  assert.equal((await worker.scheduled({ scheduledTime: slot, cron: "*/5 * * * *" })).outcome, "ok");

  // Confirm sealed_periods is completely empty before wave
  assert.equal(await db.prepare("SELECT count(*) FROM sealed_periods").first("count(*)"), 0);

  // Fire 20 concurrent cold GET /api/overview?range=all across BOTH isolates (10 primary + 10 secondary),
  // holding all 20 right after their first D1 batch (after seeing empty sealed_periods) so ALL 20 enter
  // getOrBuildSealedPeriod at the exact same instant!
  await Promise.all([
    worker.fetch("http://localhost/__test/seal-stats-reset"),
    secondaryWorker.fetch("http://localhost/__test/seal-stats-reset"),
  ]);
  const wave = await Promise.all(
    Array.from({ length: 20 }, (_, i) => {
      const targetWorker = i % 2 === 0 ? worker : secondaryWorker;
      return targetWorker
        .fetch("http://localhost/api/overview?range=all", {
          headers: {
            "x-test-pause-after-batch": "1",
            "x-test-count-seal": "1",
            "x-test-tag": `seal-${i}`,
          },
        })
        .then(async (r) => ({ status: r.status, body: await r.json() }));
    }),
  );

  // ALL 20 arrived simultaneously at barrier & succeeded with identical publishedSlot & metrics
  assert.equal(arrived, 20, "all 20 concurrent requests across both isolates must align at cold barrier");
  const [s1, s2] = await Promise.all([
    worker.fetch("http://localhost/__test/seal-stats").then((r) => r.json()),
    secondaryWorker.fetch("http://localhost/__test/seal-stats").then((r) => r.json()),
  ]);
  assert.equal(s1.sealFullScanCount + s2.sealFullScanCount, 1, "EXACTLY 1 historical full-table scan across all 20 concurrent requests");
  assert.equal(s1.sealCommitCount + s2.sealCommitCount, 1, "EXACTLY 1 successful sealed_periods commit across all 20 concurrent requests");

  // ALL 20 must succeed with 200 & identical publishedSlot & metrics
  for (const item of wave) {
    assert.equal(item.status, 200);
    assert.equal(item.body.publishedSlot, slot);
    assert.equal(item.body.services.length, 9);
    assert.equal(item.body.services[0].metric.avgMs, 120);
  }
  // Exact 1 sealed row stored and lease cleanly released!
  assert.equal(await db.prepare("SELECT count(*) FROM sealed_periods WHERE period_key='all'").first("count(*)"), 1);
  assert.equal(
    await db.prepare("SELECT count(*) FROM maintenance_state WHERE key LIKE 'seal_lease:%'").first("count(*)"),
    0,
    "completed lease must be deleted cleanly",
  );

  // Verify expired lease takeover & stalled owner protection:
  // Plant an already-expired lease owned by 'dead-owner' and clear sealed_periods -> reader takes over & succeeds!
  await db.batch([
    db.prepare("DELETE FROM sealed_periods WHERE period_key='all'"),
    db
      .prepare("INSERT OR REPLACE INTO maintenance_state(key, value_int, value_text, updated_at) VALUES (?, ?, 'dead-owner', ?)")
      .bind(`seal_lease:all:${today}`, slot - 5_000, slot - 20_000),
  ]);
  await worker.fetch("http://localhost/__test/cache-evict");
  const recovered = await worker.fetch("http://localhost/api/overview?range=all");
  assert.equal(recovered.status, 200);
  assert.equal((await recovered.json()).services[0].metric.avgMs, 120);
  assert.equal(await db.prepare("SELECT count(*) FROM sealed_periods WHERE period_key='all'").first("count(*)"), 1);

  // Verify history_epoch invalidation on offline historical backfill (seedHistoricalRollups):
  // Normal 5-min Cron does NOT change epoch; backfilling a missing day inside [firstDay, today) DOES bump history_epoch!
  const allUrl = "http://localhost/api/overview?range=all";
  const before = await worker.fetch(allUrl);
  assert.equal(before.status, 200);
  const oldTag = before.headers.get("etag");
  assert.ok(oldTag);
  const a = await before.json();
  assert.equal(a.services[0].metric.avgMs, 120);

  const beforeEpoch = (await db.prepare("SELECT value_int FROM maintenance_state WHERE key='history_epoch'").first("value_int")) ?? 0;
  const backfillGapDay = today - 35 * DAY;
  const inserted = await seedHistoricalRollups(db, {
    cutoverDayMs: today,
    history: [
      {
        slug: config.targets[0].slug,
        at: backfillGapDay,
        n: 1,
        down: 0,
        degraded: 0,
        timed: 1,
        sum: 900,
        min: 900,
        max: 900,
        code: 200,
        downMinutes: 0,
      },
    ],
  });
  assert.equal(inserted, 1);
  const afterEpoch = await db.prepare("SELECT value_int FROM maintenance_state WHERE key='history_epoch'").first("value_int");
  assert.equal(afterEpoch, beforeEpoch + 1, "historical backfill must bump history_epoch");

  // F2 main path BEFORE cache-evict: warm cache + If-None-Match oldTag MUST immediately serve 200, newTag, rev+1, 133ms & 304!
  const changed = await worker.fetch(allUrl, { headers: { "If-None-Match": oldTag } });
  assert.equal(changed.status, 200);
  const newTag = changed.headers.get("etag");
  assert.ok(newTag && newTag !== oldTag);
  const b = await changed.json();
  assert.equal(b.publishedSlot, a.publishedSlot);
  assert.ok(b.revision > a.revision);
  assert.equal(b.services[0].metric.avgMs, 133);
  const warm = await worker.fetch(allUrl);
  assert.equal(warm.status, 200);
  assert.equal(warm.headers.get("etag"), newTag);
  assert.deepEqual(await warm.json(), b);
  const hit = await worker.fetch(allUrl, { headers: { "If-None-Match": newTag } });
  assert.equal(hit.status, 304);
  assert.equal((await hit.arrayBuffer()).byteLength, 0);

  // Evict Edge Cache -> next read detects epoch mismatch, rebuilds sealed_periods with the new 900ms day!
  await worker.fetch("http://localhost/__test/cache-evict");
  const rebuilt = await (await worker.fetch("http://localhost/api/overview?range=all")).json();
  const sealedRowAfter = JSON.parse(
    await db.prepare("SELECT payload FROM sealed_periods WHERE period_key='all' AND utc_day=?").bind(today).first("payload"),
  );
  assert.equal(sealedRowAfter.epoch, afterEpoch);
  // 59 days at 120ms + 1 backfilled day at 900ms -> weighted avg = round((59*120 + 900)/60) = 133ms!
  assert.ok(rebuilt.services[0].metric.avgMs > 120, `expected backfilled 900ms day to raise avgMs above 120, got ${rebuilt.services[0].metric.avgMs}`);

  // Normal 5-min Cron MUST NOT invalidate sealed_periods (same utc_day, same history_epoch, same firstSig)
  const nextSlot = slot + SLOT;
  await worker.fetch(`http://localhost/__test/set-clock?now=${nextSlot + 10_000}`);
  assert.equal((await worker.scheduled({ scheduledTime: nextSlot, cron: "*/5 * * * *" })).outcome, "ok");
  await worker.fetch("http://localhost/__test/seal-stats-reset");
  const afterNextCron = await worker.fetch("http://localhost/api/overview?range=all", {
    headers: { "x-test-count-seal": "1" },
  });
  assert.equal(afterNextCron.status, 200);
  const statsAfterCron = await worker.fetch("http://localhost/__test/seal-stats").then((r) => r.json());
  assert.equal(statsAfterCron.sealFullScanCount, 0, "normal 5-min Cron must NOT invalidate sealed_periods");
});
