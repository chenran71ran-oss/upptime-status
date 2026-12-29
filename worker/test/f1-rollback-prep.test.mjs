import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { startWorker } from "../local.mjs";
import { createCfRemoteD1Adapter, inspectRollbackReadiness } from "../prepare-rollback.mjs";
import { prepareRollbackSnapshot, validateCompleteV2Snapshot } from "../src/rollback.ts";
import { SLOT } from "../../shared/periods.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FAULT_WORKER_ENTRY = path.join(__dirname, "helpers", "fault-worker.mjs");
const CLI_PATH = path.resolve(__dirname, "..", "prepare-rollback.mjs");

const okOutbound = (req) => {
  const host = new URL(req.url).hostname.split(".")[0];
  return new Response(null, { status: host === "radar" ? 401 : host === "home" ? 302 : 200 });
};

async function createPublishedSingleSlotDb(t, slot) {
  const res = await startWorker({
    entryPoint: FAULT_WORKER_ENTRY,
    seedHistory: false,
    outboundService: okOutbound,
  });
  t.after(() => res.mf.dispose());
  await res.worker.fetch(`http://localhost/__test/set-clock?now=${slot + 10_000}`);
  const run = await res.worker.scheduled({ scheduledTime: slot, cron: "*/5 * * * *" });
  assert.equal(run.outcome, "ok");
  return res;
}

test("F1: initial write, idempotent already_synced, synced+uncommitted_tail (Counterexample B), and single lagging service", async (t) => {
  const slot = Date.UTC(2026, 11, 27, 12, 0, 0);
  const { db } = await createPublishedSingleSlotDb(t, slot);

  // 1) Initial write when snapshots(id=1) is absent
  const w1 = await prepareRollbackSnapshot(db);
  assert.equal(w1.status, "written");
  assert.equal(w1.written, true);
  assert.equal(w1.slot, slot);
  assert.equal(w1.revision, 1);
  assert.equal(w1.snapshotSlot, slot);
  assert.equal(w1.snapshotRevision, 1);
  assert.equal(w1.verifiedServices, 9);

  // 2) Idempotent re-run -> already_synced
  const w2 = await prepareRollbackSnapshot(db);
  assert.equal(w2.status, "already_synced");
  assert.equal(w2.written, false);
  assert.equal(w2.slot, slot);
  assert.equal(w2.revision, 1);
  assert.equal(w2.snapshotRevision, 1);

  // 3) Counterexample B: ALREADY synced at (S,1), then uncommitted tail appears -> MUST return uncommitted_tail (NOT already_synced!)
  await db.prepare("UPDATE service_state SET last_slot = last_slot + ?").bind(SLOT).run();
  const tailRes = await prepareRollbackSnapshot(db);
  assert.equal(tailRes.status, "uncommitted_tail");
  assert.equal(tailRes.written, false);
  assert.equal(tailRes.observedSlot, slot + SLOT);

  // 4) Single lagging service (8 at S, 1 at S - SLOT -> MAX is still S!): MUST return lagging_service!
  await db.prepare("UPDATE service_state SET last_slot = ?").bind(slot).run();
  await db.prepare("UPDATE service_state SET last_slot = ? WHERE slug='emby'").bind(slot - SLOT).run();
  const lagRes = await prepareRollbackSnapshot(db);
  assert.equal(lagRes.status, "lagging_service");
  assert.equal(lagRes.written, false);
  assert.equal(lagRes.observedSlot, slot - SLOT);
  assert.match(lagRes.reason, /emby/);
});

test("F1: Counterexample A same-slot revision 1->2 updates snapshot; mid-build 2->3 and B->C never overwrite newer state", async (t) => {
  const slot = Date.UTC(2026, 11, 27, 12, 0, 0);
  const { db } = await createPublishedSingleSlotDb(t, slot);

  // Initial sync at (S, 1)
  const w1 = await prepareRollbackSnapshot(db);
  assert.equal(w1.status, "written");
  assert.equal(w1.snapshotRevision, 1);

  // Counterexample A: published_state moves to (S, 2) -> MUST update snapshot to revision 2 (NOT already_synced!)
  await db.prepare("UPDATE published_state SET revision=2 WHERE id=1").run();
  const w2 = await prepareRollbackSnapshot(db);
  assert.equal(w2.status, "written");
  assert.equal(w2.written, true);
  assert.equal(w2.slot, slot);
  assert.equal(w2.revision, 2);
  assert.equal(w2.snapshotRevision, 2);
  const savedRow = await db
    .prepare(
      "SELECT p.revision AS live, json_extract(s.payload, '$.revision') AS saved FROM published_state p JOIN snapshots s ON s.id=p.id WHERE p.id=1",
    )
    .first();
  assert.equal(savedRow.live, 2);
  assert.equal(savedRow.saved, 2);

  // Mid-build contention: while building rev=3 (from saved rev=2), DB advances to rev=4 right before UPDATE!
  await db.prepare("UPDATE published_state SET revision=3 WHERE id=1").run();
  const origPrepare = db.prepare.bind(db);
  let bumpedMidWrite = false;
  const raceRevDb = {
    ...db,
    batch: db.batch.bind(db),
    exec: db.exec.bind(db),
    dump: db.dump.bind(db),
    prepare(sql) {
      const st = origPrepare(sql);
      if (!bumpedMidWrite && sql.includes("UPDATE snapshots")) {
        return {
          bind(...args) {
            const bound = st.bind(...args);
            return {
              ...bound,
              async run() {
                bumpedMidWrite = true;
                await db.prepare("UPDATE published_state SET revision=4 WHERE id=1").run();
                return bound.run();
              },
            };
          },
        };
      }
      return st;
    },
  };
  // With maxRetries=1: MUST abort_contention and leave rev=2 intact (never falsely write rev=3 when head is rev=4!)
  const contend1 = await prepareRollbackSnapshot(raceRevDb, { maxRetries: 1 });
  assert.equal(contend1.status, "aborted_contention");
  assert.equal(contend1.written, false);
  assert.equal(contend1.observedRevision, 4);
  const afterAbortRev = await db.prepare("SELECT json_extract(payload,'$.revision') AS r FROM snapshots WHERE id=1").first("r");
  assert.equal(afterAbortRev, 2, "stale rev=3 write must NOT land when head advanced to rev=4");

  // Retry cleanly with default retries -> writes rev=4!
  const w4 = await prepareRollbackSnapshot(db);
  assert.equal(w4.status, "written");
  assert.equal(w4.revision, 4);
  assert.equal(w4.snapshotRevision, 4);

  // Competitor writes first (before our UPDATE runs): CAS detects changed pre-state!
  // Simulate head=5, saved=4; right before UPDATE, competitor already writes valid complete rev=5!
  await db.prepare("UPDATE published_state SET revision=5 WHERE id=1").run();
  let competitorRan = false;
  const competitorDb = {
    ...db,
    batch: db.batch.bind(db),
    exec: db.exec.bind(db),
    dump: db.dump.bind(db),
    prepare(sql) {
      const st = origPrepare(sql);
      if (!competitorRan && sql.includes("UPDATE snapshots")) {
        return {
          bind(...args) {
            const bound = st.bind(...args);
            return {
              ...bound,
              async run() {
                competitorRan = true;
                const comp = await prepareRollbackSnapshot(db);
                assert.equal(comp.status, "written");
                assert.equal(comp.snapshotRevision, 5);
                return bound.run();
              },
            };
          },
        };
      }
      return st;
    },
  };
  const afterComp = await prepareRollbackSnapshot(competitorDb, { maxRetries: 1 });
  assert.equal(afterComp.status, "already_synced");
  assert.equal(afterComp.written, false);
  assert.equal(afterComp.snapshotRevision, 5);
});

test("F1: unversioned same-slot legacy snapshot aborts safely; corrupted snapshot repairs; newer snapshot C>B is never downgraded", async (t) => {
  const slot = Date.UTC(2026, 11, 27, 12, 0, 0);
  const { db } = await createPublishedSingleSlotDb(t, slot);

  // Write valid (S, 1) first to have a valid complete V2 payload template
  const w1 = await prepareRollbackSnapshot(db);
  assert.equal(w1.status, "written");
  const validBody = await db.prepare("SELECT payload FROM snapshots WHERE id=1").first("payload");

  // 1) Strip publishedSlot & revision to simulate unversioned 95581bb snapshot at the SAME slot S
  const unversioned = JSON.parse(validBody);
  delete unversioned.publishedSlot;
  delete unversioned.revision;
  await db.prepare("UPDATE snapshots SET payload=? WHERE id=1").bind(JSON.stringify(unversioned)).run();
  const ambig = await prepareRollbackSnapshot(db);
  assert.equal(ambig.status, "aborted_ambiguous_snapshot");
  assert.equal(ambig.written, false);

  // 2) Corrupted JSON at same slot S -> NOT already_synced, repairs cleanly to verified (S, 1)
  await db.prepare("UPDATE snapshots SET payload='{broken-json' WHERE id=1").run();
  const repairedJson = await prepareRollbackSnapshot(db);
  assert.equal(repairedJson.status, "written");
  assert.equal(repairedJson.written, true);
  assert.equal(repairedJson.snapshotRevision, 1);

  // 3) Duplicate slug / missing timeline at same slot S -> validateCompleteV2Snapshot rejects -> repairs cleanly
  const dupPayload = JSON.parse(validBody);
  dupPayload.services[1] = { ...dupPayload.services[0] }; // duplicate home-lab slug!
  assert.equal(validateCompleteV2Snapshot(dupPayload, { expectedSlot: slot }).ok, false);
  await db.prepare("UPDATE snapshots SET payload=? WHERE id=1").bind(JSON.stringify(dupPayload)).run();
  const repairedDup = await prepareRollbackSnapshot(db);
  assert.equal(repairedDup.status, "written");
  assert.equal(repairedDup.written, true);

  // 4) Newer snapshot C > B (e.g., old 95581bb ran during rollback and advanced snapshots to C = S + SLOT)
  await db.prepare("UPDATE snapshots SET slot=? WHERE id=1").bind(slot + SLOT).run();
  const newer = await prepareRollbackSnapshot(db);
  assert.equal(newer.status, "snapshot_newer_than_head");
  assert.equal(newer.written, false);
  assert.equal(newer.snapshotSlot, slot + SLOT);
  assert.equal(await db.prepare("SELECT slot FROM snapshots WHERE id=1").first("slot"), slot + SLOT);

  // 5) Same-slot higher revision in snapshots (rev=3 > published_state rev=1) -> NEVER downgrade!
  const newerRevPayload = JSON.parse(validBody);
  newerRevPayload.revision = 3;
  await db
    .prepare("UPDATE snapshots SET slot=?, payload=? WHERE id=1")
    .bind(slot, JSON.stringify(newerRevPayload))
    .run();
  const newerRev = await prepareRollbackSnapshot(db);
  assert.equal(newerRev.status, "snapshot_newer_than_head");
  assert.equal(newerRev.written, false);
  assert.equal(newerRev.snapshotRevision, 3);
});

test("F1 CLI: standalone prepare-rollback.mjs --local --persist-to executes check-only, write (exit 0), idempotent re-run (exit 0), and uncommitted_tail abort (exit 2)", async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "status-f1-cli-"));
  const persistPath = path.join(workDir, "d1-persist");
  t.after(() => {
    try {
      fs.rmSync(workDir, { recursive: true, force: true });
    } catch {
      // ignore Windows handle lag
    }
  });

  const slot = Date.UTC(2026, 11, 29, 12, 0, 0);
  {
    const { mf, worker } = await startWorker({
      entryPoint: FAULT_WORKER_ENTRY,
      persistPath,
      seedHistory: false,
      outboundService: okOutbound,
    });
    try {
      await worker.fetch(`http://localhost/__test/set-clock?now=${slot + 10_000}`);
      assert.equal((await worker.scheduled({ scheduledTime: slot, cron: "*/5 * * * *" })).outcome, "ok");
    } finally {
      await mf.dispose();
    }
  }

  // 1) --check-only before prep -> exit 0, syncedForCutover: false
  const checkPre = JSON.parse(
    execFileSync(process.execPath, [CLI_PATH, "--local", "--persist-to", persistPath, "--check-only"], {
      encoding: "utf8",
    }),
  );
  assert.equal(checkPre.mode, "check-only");
  assert.equal(checkPre.syncedForCutover, false);
  assert.equal(checkPre.serviceState.aligned, true);
  assert.equal(checkPre.publishedState.slot, slot);

  // 2) Execute prep -> exit 0, status: "written"
  const run1 = JSON.parse(
    execFileSync(process.execPath, [CLI_PATH, "--local", "--persist-to", persistPath], {
      encoding: "utf8",
    }),
  );
  assert.equal(run1.status, "written");
  assert.equal(run1.written, true);
  assert.equal(run1.slot, slot);
  assert.equal(run1.revision, 1);
  assert.equal(run1.verifiedServices, 9);

  // 3) --check-only after prep -> exit 0, syncedForCutover: true
  const checkPost = JSON.parse(
    execFileSync(process.execPath, [CLI_PATH, "--local", "--persist-to", persistPath, "--check-only"], {
      encoding: "utf8",
    }),
  );
  assert.equal(checkPost.syncedForCutover, true);
  assert.equal(checkPost.snapshot.ok, true);
  assert.equal(checkPost.snapshot.revision, 1);

  // 4) Idempotent second run -> exit 0, status: "already_synced"
  const run2 = JSON.parse(
    execFileSync(process.execPath, [CLI_PATH, "--local", "--persist-to", persistPath], {
      encoding: "utf8",
    }),
  );
  assert.equal(run2.status, "already_synced");
  assert.equal(run2.written, false);

  // 5) Inject uncommitted tail -> CLI MUST exit with code 2 (operational abort, DO NOT cut over!)
  {
    const { mf, db } = await startWorker({
      entryPoint: FAULT_WORKER_ENTRY,
      persistPath,
      applyMigrations: false,
      seedHistory: false,
      outboundService: okOutbound,
    });
    try {
      await db.prepare("UPDATE service_state SET last_slot = last_slot + ? WHERE slug = 'emby'").bind(SLOT).run();
    } finally {
      await mf.dispose();
    }
  }

  let abortErr = null;
  try {
    execFileSync(process.execPath, [CLI_PATH, "--local", "--persist-to", persistPath], {
      encoding: "utf8",
    });
  } catch (err) {
    abortErr = err;
  }
  assert.ok(abortErr, "CLI must exit non-zero on uncommitted_tail");
  assert.equal(abortErr.status, 2);
  const abortJson = JSON.parse(abortErr.stdout);
  assert.equal(abortJson.status, "uncommitted_tail");
  assert.equal(abortJson.written, false);
});

test("F1 CLI: createCfRemoteD1Adapter executes prepareRollbackSnapshot and inspectRollbackReadiness cleanly via mocked cf d1 query JSON transport (including REAL-coerced numeric params)", async (t) => {
  const slot = Date.UTC(2026, 11, 29, 13, 0, 0);
  const { db: realDb } = await createPublishedSingleSlotDb(t, slot);

  let batchCalls = 0;
  let singleCalls = 0;
  // Simulate Cloudflare D1 HTTP API transport (JSON round-trip of params + results)
  const mockRunner = async (_dbId, body) => {
    const wireBody = JSON.parse(JSON.stringify(body));
    if (Array.isArray(wireBody.batch)) {
      batchCalls++;
      const stmts = wireBody.batch.map((item) => {
        const s = realDb.prepare(item.sql);
        return Array.isArray(item.params) && item.params.length ? s.bind(...item.params) : s;
      });
      const res = await realDb.batch(stmts);
      return JSON.parse(JSON.stringify(res));
    }
    singleCalls++;
    const s = realDb.prepare(wireBody.sql);
    const bound = Array.isArray(wireBody.params) && wireBody.params.length ? s.bind(...wireBody.params) : s;
    const res = await bound.all();
    return JSON.parse(JSON.stringify([res]));
  };

  const remoteDb = createCfRemoteD1Adapter("7d0d4529-6469-4dac-9db7-dadc2d008c3d", { runner: mockRunner });

  const pre = await inspectRollbackReadiness(remoteDb);
  assert.equal(pre.syncedForCutover, false);
  assert.equal(pre.serviceState.aligned, true);

  const w1 = await prepareRollbackSnapshot(remoteDb);
  assert.equal(w1.status, "written");
  assert.equal(w1.written, true);
  assert.equal(w1.slot, slot);
  assert.equal(w1.revision, 1);

  const post = await inspectRollbackReadiness(remoteDb);
  assert.equal(post.syncedForCutover, true);
  assert.equal(post.snapshot.ok, true);

  const w2 = await prepareRollbackSnapshot(remoteDb);
  assert.equal(w2.status, "already_synced");
  assert.ok(batchCalls >= 4, `expected batch transport calls, got ${batchCalls}`);
  assert.ok(singleCalls >= 1, `expected single write call, got ${singleCalls}`);
});
