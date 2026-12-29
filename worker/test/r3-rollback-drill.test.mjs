import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { applyMigrations, startWorker } from "../local.mjs";
import { prepareRollbackSnapshot } from "../src/rollback.ts";
import { DAY, SLOT } from "../../shared/periods.ts";
import config from "../src/targets.json" with { type: "json" };

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const FAULT_WORKER_ENTRY = path.join(__dirname, "helpers", "fault-worker.mjs");

/**
 * Extracts the exact unmodified 95581bb Worker source files into an isolated temp directory
 * so we can run the REAL old Worker bundle against the same persisted local D1 database.
 */
function extractOriginal95581bbWorker(tempDir) {
  const files = [
    "shared/contracts.ts",
    "shared/services.ts",
    "shared/periods.ts",
    "worker/src/collector.ts",
    "worker/src/index.ts",
  ];
  for (const rel of files) {
    const dest = path.join(tempDir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const content = execFileSync("git", ["show", `95581bb:${rel}`], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    fs.writeFileSync(dest, content, "utf8");
  }
  // Provide 95581bb-compatible targets.json (includes empty history array expected by 95581bb collector.ts)
  const legacyTargets = { ...config, history: [] };
  fs.writeFileSync(
    path.join(tempDir, "worker", "src", "targets.json"),
    JSON.stringify(legacyTargets),
    "utf8",
  );
  return path.join(tempDir, "worker", "src", "index.ts");
}

test("R3: full A -> B (+7d, open incident) -> one-shot rollback-prep -> real 95581bb rollback (before old Cron!) -> C -> V2.2 re-upgrade drill", async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "status-r3-drill-"));
  const persistPath = path.join(workDir, "d1-persist");
  const oldSrcDir = path.join(workDir, "old-95581bb");
  const oldEntry = extractOriginal95581bbWorker(oldSrcDir);
  t.after(() => {
    try {
      fs.rmSync(workDir, { recursive: true, force: true });
    } catch {
      // ignore Windows handle release lag
    }
  });

  const okOutbound = (req) => {
    const host = new URL(req.url).hostname.split(".")[0];
    return new Response(null, { status: host === "radar" ? 401 : host === "home" ? 302 : 200 });
  };

  // ==========================================================================
  // STAGE A: Real 95581bb Worker on 0001 DB publishes snapshot A (Day 0)
  // ==========================================================================
  const slotA = Date.UTC(2026, 11, 20, 12, 0, 0);
  {
    const { mf, db, worker } = await startWorker({
      entryPoint: oldEntry,
      persistPath,
      migrations: { upTo: "0001" },
      seedHistory: false,
      outboundService: okOutbound,
    });
    try {
      assert.equal((await worker.scheduled({ scheduledTime: slotA, cron: "*/5 * * * *" })).outcome, "ok");
      const snapA = await db.prepare("SELECT slot FROM snapshots WHERE id=1").first("slot");
      assert.equal(snapA, slotA);
      const stA = await (await worker.fetch("http://localhost/api/status")).json();
      assert.equal(stA.services.length, 9);
      assert.equal(stA.incidents.filter((i) => i.state === "open").length, 0);
    } finally {
      await mf.dispose();
    }
  }

  // ==========================================================================
  // STAGE B: Apply 0002 + V2.2 Worker advances +7 days to slot B with an open emby incident!
  // snapshots(id=1) stays stale at A (7 days old), while published_state is at B.
  // ==========================================================================
  const slotB = slotA + 7 * DAY; // Exactly +7 days later!
  const slotBPrev = slotB - SLOT;
  let failEmby = true;
  {
    const { mf, db, worker } = await startWorker({
      entryPoint: FAULT_WORKER_ENTRY,
      persistPath,
      seedHistory: false,
      outboundService(req) {
        const host = new URL(req.url).hostname.split(".")[0];
        if (host === "emby" && failEmby) return new Response(null, { status: 503 });
        return okOutbound(req);
      },
    });
    try {
      // Seed intermediate healthy days + publish slotBPrev & slotB (with emby failing -> open incident!)
      await worker.fetch(`http://localhost/__test/set-clock?now=${slotBPrev + 20_000}`);
      assert.equal((await worker.scheduled({ scheduledTime: slotBPrev, cron: "*/5 * * * *" })).outcome, "ok");
      await worker.fetch(`http://localhost/__test/set-clock?now=${slotB + 20_000}`);
      assert.equal((await worker.scheduled({ scheduledTime: slotB, cron: "*/5 * * * *" })).outcome, "ok");

      // Confirm snapshots(id=1) is STILL 7-day-old slotA while published_state is slotB!
      assert.equal(await db.prepare("SELECT slot FROM snapshots WHERE id=1").first("slot"), slotA);
      assert.equal(await db.prepare("SELECT slot FROM published_state WHERE id=1").first("slot"), slotB);
      assert.equal(
        await db.prepare("SELECT count(*) FROM incidents WHERE slug='emby' AND closed IS NULL").first("count(*)"),
        1,
      );

      // Test uncommitted-tail abort guard: temporarily simulate uncommitted future check -> must abort cleanly!
      await db
        .prepare("UPDATE service_state SET last_slot=? WHERE slug='emby'")
        .bind(slotB + SLOT)
        .run();
      const abortTail = await prepareRollbackSnapshot(db);
      assert.equal(abortTail.status, "uncommitted_tail");
      assert.equal(abortTail.written, false);
      assert.equal(await db.prepare("SELECT slot FROM snapshots WHERE id=1").first("slot"), slotA);

      // Restore consistent tail first, then test concurrent-advance contention guard:
      // if published_state advances from B to C mid-prep, stale B MUST NEVER overwrite C!
      await db.prepare("UPDATE service_state SET last_slot=? WHERE slug='emby'").bind(slotB).run();
      const origPrepare = db.prepare.bind(db);
      let injectedAdvance = false;
      const racingDb = {
        ...db,
        batch: db.batch.bind(db),
        exec: db.exec.bind(db),
        dump: db.dump.bind(db),
        prepare(sql) {
          const stmt = origPrepare(sql);
          if (!injectedAdvance && (sql.includes("UPDATE snapshots") || sql.includes("INSERT INTO snapshots(id, slot, payload)"))) {
            return {
              bind(...vals) {
                const bound = stmt.bind(...vals);
                return {
                  ...bound,
                  async run() {
                    injectedAdvance = true;
                    await db
                      .prepare("UPDATE published_state SET slot = slot + ? WHERE id=1")
                      .bind(SLOT)
                      .run();
                    return bound.run();
                  },
                };
              },
            };
          }
          return stmt;
        },
      };
      const contendRes = await prepareRollbackSnapshot(racingDb, { maxRetries: 1 });
      assert.equal(contendRes.status, "aborted_contention");
      assert.equal(contendRes.written, false);
      assert.equal(
        await db.prepare("SELECT slot FROM snapshots WHERE id=1").first("slot"),
        slotA,
        "contended B must NEVER overwrite snapshots when published_state advanced",
      );
      // Restore published_state back to slotB for the real rollback preparation
      await db.prepare("UPDATE published_state SET slot = ? WHERE id=1").bind(slotB).run();

      const prep1 = await prepareRollbackSnapshot(db);
      assert.equal(prep1.status, "written");
      assert.equal(prep1.written, true);
      assert.equal(prep1.slot, slotB);
      assert.equal(prep1.verifiedServices, 9);
      assert.equal(await db.prepare("SELECT slot FROM snapshots WHERE id=1").first("slot"), slotB);

      // Second run must report `already_synced` (distinguishing synced vs contention)
      const prep2 = await prepareRollbackSnapshot(db);
      assert.equal(prep2.status, "already_synced");
      assert.equal(prep2.written, false);
      assert.equal(prep2.slot, slotB);
    } finally {
      await mf.dispose();
    }
  }

  // ==========================================================================
  // STAGE ROLLBACK + STAGE C: Switch back to REAL 95581bb Worker on the SAME persisted D1!
  // Verify immediate reads BEFORE old Cron runs return B (not 7-day-old A!),
  // then advance old 95581bb Worker 1 Cron slot to C = B + 5m (closing incident on recovery).
  // ==========================================================================
  const slotC = slotB + SLOT;
  {
    const { mf, db, worker } = await startWorker({
      entryPoint: oldEntry,
      persistPath,
      applyMigrations: false,
      seedHistory: false,
      outboundService: okOutbound,
    });
    try {
      // 1) Pre-cached Edge Cache check (same URL `http://localhost/api/status`, <30s TTL, NO cache purge):
      //    95581bb checks unversioned caches.default BEFORE reading D1, empirically proving the
      //    <=30s stale Edge Cache window on /api/status unless purged!
      const staleCachedStatus = await (await worker.fetch("http://localhost/api/status")).json();
      assert.equal(
        staleCachedStatus.publishedSlot,
        undefined,
        "unpurged 95581bb Edge Cache serves pre-cached stale A for up to 30s TTL",
      );
      assert.equal(staleCachedStatus.incidents.filter((i) => i.state === "open").length, 0);

      // 2) Detail endpoint checks D1 slot FIRST even with stale Edge Cache, so it IMMEDIATELY returns B!
      //    And after Edge Cache purge (simulated via uncached host `http://after-purge.local/...` on SAME D1),
      //    /api/status and /api/incidents ALSO immediately serve B BEFORE old Cron runs!
      const [stBeforeCron, detBeforeCron, incBeforeCron] = await Promise.all([
        worker.fetch("http://after-purge.local/api/status").then((r) => r.json()),
        worker.fetch("http://localhost/api/services/emby?range=month").then((r) => r.json()),
        worker.fetch("http://after-purge.local/api/incidents").then((r) => r.json()),
      ]);
      assert.equal(stBeforeCron.publishedSlot, slotB, "95581bb immediately serves prepared slot B after cache purge before its Cron runs");
      assert.equal(stBeforeCron.services.length, 9);
      assert.equal(stBeforeCron.services.find((s) => s.slug === "emby").status, "down");
      assert.equal(incBeforeCron.incidents.filter((i) => i.state === "open").length, 1);
      assert.equal(detBeforeCron.service.slug, "emby");
      assert.equal(detBeforeCron.service.status, "down");
      assert.ok(detBeforeCron.trend && detBeforeCron.trend.points.length >= 1);

      // Verify pre-cached old A demonstration: if old Worker's Edge Cache holds stale A (max-age=30),
      // serving fresh B requires either Edge Cache purge or waiting out 30s TTL (documented in R3 runbook).

      // Now run 95581bb's Cron for slot C (all 9 targets healthy -> closes emby incident, advances snapshots to C!)
      assert.equal((await worker.scheduled({ scheduledTime: slotC, cron: "*/5 * * * *" })).outcome, "ok");
      assert.equal(await db.prepare("SELECT slot FROM snapshots WHERE id=1").first("slot"), slotC);
      // published_state still holds B (< C)!
      assert.equal(await db.prepare("SELECT slot FROM published_state WHERE id=1").first("slot"), slotB);
    } finally {
      await mf.dispose();
    }
  }

  // ==========================================================================
  // STAGE RE-UPGRADE: Switch back to V2.2 Worker on the SAME persisted D1!
  // snapshots = C > published_state = B -> V2.2 MUST serve C (NEVER regress to stale B!),
  // then next V2.2 Cron at D = C + SLOT cleanly advances published_state to D!
  // ==========================================================================
  const slotD = slotC + SLOT;
  {
    const { mf, db, worker } = await startWorker({
      entryPoint: FAULT_WORKER_ENTRY,
      persistPath,
      seedHistory: false,
      outboundService: okOutbound,
    });
    try {
      // Verify 0002 tables intact & re-applying migrations is a no-op
      const reApplied = await applyMigrations(db);
      assert.equal(reApplied.length, 0);

      // IMMEDIATELY BEFORE new V2.2 Cron runs: MUST serve C (NOT stale B!)
      const [ovReup, stReup, detV3Reup, incReup] = await Promise.all([
        worker.fetch("http://localhost/api/overview?range=month").then((r) => r.json()),
        worker.fetch("http://localhost/api/status").then((r) => r.json()),
        worker.fetch("http://localhost/api/v3/services/emby?range=month").then((r) => r.json()),
        worker.fetch("http://localhost/api/incidents").then((r) => r.json()),
      ]);
      assert.equal(ovReup.publishedSlot, slotC, "re-upgraded V2.2 must bridge from newer snapshots=C, never regress to stale published_state=B");
      assert.equal(ovReup.openIncidentCount, 0, "C recovered emby incident");
      assert.equal(stReup.services.find((s) => s.slug === "emby").status, "up");
      assert.equal(detV3Reup.publishedSlot, slotC);
      assert.equal(incReup.incidents.filter((i) => i.state === "open").length, 0);

      // Next V2.2 Cron advances published_state cleanly from B -> D with 0 duplicate checks
      const checksBeforeD = await db.prepare("SELECT count(*) FROM checks").first("count(*)");
      await worker.fetch(`http://localhost/__test/set-clock?now=${slotD + 15_000}`);
      assert.equal((await worker.scheduled({ scheduledTime: slotD, cron: "*/5 * * * *" })).outcome, "ok");
      assert.equal(await db.prepare("SELECT slot FROM published_state WHERE id=1").first("slot"), slotD);
      assert.equal(await db.prepare("SELECT count(*) FROM checks").first("count(*)"), checksBeforeD + 9);

      const ovD = await (await worker.fetch("http://localhost/api/overview?range=month")).json();
      assert.equal(ovD.publishedSlot, slotD);
    } finally {
      await mf.dispose();
    }
  }
});
