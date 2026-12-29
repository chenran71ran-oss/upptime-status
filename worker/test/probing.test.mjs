import { test } from "node:test";
import assert from "node:assert/strict";
import { startWorker } from "../local.mjs";
import { SLOT } from "../../shared/periods.ts";

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// ============================================================================
// P1: Strict bounded concurrency === 5; slow target NEVER blocks targets #6..#9
// Zero setTimeout — purely controlled by explicit Promise deferred barriers!
// ============================================================================
test("P1: concurrency strictly peaks at 5 and slow target never blocks targets #6..#9", async (t) => {
  let inFlight = 0;
  let maxInFlight = 0;
  let startedCount = 0;
  let slowHost = null;
  let slowFinished = false;
  let target6StartedBeforeSlowFinished = false;
  let fastSecondBatchCompletedBeforeSlow = 0;

  const allFiveInFlight = deferred();
  const releaseBatch1Fast = deferred();
  const releaseSlowTarget = deferred();
  const allRestDone = deferred();

  const { mf, db, worker } = await startWorker({
    seedHistory: false,
    async outboundService(request) {
      const host = new URL(request.url).hostname.split(".")[0];
      const seq = ++startedCount;
      inFlight++;
      if (inFlight > maxInFlight) maxInFlight = inFlight;

      try {
        if (seq === 1) {
          slowHost = host;
          if (inFlight === 5) allFiveInFlight.resolve();
          await releaseSlowTarget.promise;
          slowFinished = true;
        } else if (seq <= 5) {
          if (inFlight === 5) allFiveInFlight.resolve();
          await releaseBatch1Fast.promise;
        } else {
          // Targets #6..#9 MUST start and finish while target #1 is still blocked!
          if (seq === 6 && !slowFinished) {
            target6StartedBeforeSlowFinished = true;
          }
          if (!slowFinished) {
            fastSecondBatchCompletedBeforeSlow++;
            if (fastSecondBatchCompletedBeforeSlow === 4) {
              allRestDone.resolve();
            }
          }
        }

        const code = host === "radar" ? 401 : host === "home" ? 302 : 200;
        return new Response(null, {
          status: code,
          headers: { "cf-ray": "9999999999999999-SIN" },
        });
      } finally {
        inFlight--;
      }
    },
  });
  t.after(() => mf.dispose());

  const slot0 = Date.UTC(2026, 11, 29, 10, 0, 0);
  const runPromise = worker.scheduled({ scheduledTime: slot0, cron: "*/5 * * * *" });

  // Wait until exactly 5 probes are simultaneously in flight
  await allFiveInFlight.promise;
  assert.equal(inFlight, 5, "exactly 5 probes must be simultaneously in-flight");
  assert.equal(maxInFlight, 5, "maxInFlight must never exceed 5");
  assert.equal(startedCount, 5, "targets #6..#9 must not start while 5 slots are occupied");

  // Release targets #2..#5 while keeping slow target #1 blocked
  releaseBatch1Fast.resolve();

  // Wait for targets #6..#9 to all start and finish WITHOUT waiting for slow target #1!
  await allRestDone.promise;
  assert.equal(target6StartedBeforeSlowFinished, true, "target #6 must start before slow target #1 finishes");
  assert.equal(fastSecondBatchCompletedBeforeSlow, 4, "all 4 remaining targets (#6..#9) must finish while target #1 is still blocked");
  assert.equal(slowFinished, false, "slow target #1 must still be blocked when #6..#9 finish");
  assert.equal(maxInFlight, 5, "maxInFlight must be strictly 5 throughout");

  // Now release slow target #1 and finish the slot
  releaseSlowTarget.resolve();
  const res = await runPromise;
  assert.equal(res.outcome, "ok");
  assert.equal(startedCount, 9);
  assert.equal(maxInFlight, 5);
  assert.ok(slowHost, "slowHost recorded");

  const checkCount = await db.prepare("SELECT count(*) FROM checks WHERE slot=?").bind(slot0).first("count(*)");
  assert.equal(checkCount, 9);
});

// ============================================================================
// P2:
// (a) All 9 succeed -> 9 calls, no retry
// (b) Partial failure / real 5s timeout on 2 targets where retry succeeds ->
//     ONLY 2 failed targets retried after 1 single 1.5s delay (total 11 calls),
//     status = "degraded", fast sites' checked < slow/retried sites' checked
// (c) 2 consecutive down slots -> 1 open incident, 3rd down slot -> still 1,
//     recovery -> closes that incident once
// (d) All 9 fail -> 9 + 9 = 18 total calls
// ============================================================================
test("P2: retries, real 5s timeout, per-site checkedAt ordering, incident lifecycle, and worst-case 18 calls", async (t) => {
  let mode = "all-ok";
  let slotCalls = 0;
  const hostCalls = new Map();
  const pendingHangs = [];
  let phase1EndWallMs = 0;
  let phase2StartWallMs = 0;

  const { mf, db, worker } = await startWorker({
    seedHistory: false,
    async outboundService(request) {
      const host = new URL(request.url).hostname.split(".")[0];
      slotCalls++;
      const attempt = (hostCalls.get(host) ?? 0) + 1;
      hostCalls.set(host, attempt);

      const okCode = host === "radar" ? 401 : host === "home" ? 302 : 200;

      if (mode === "all-ok") {
        return new Response(null, { status: okCode, headers: { "cf-ray": "111-HKG" } });
      }

      if (mode === "partial-timeout-and-503") {
        if (host === "emby" && attempt === 1) {
          // Hang until aborted so Worker's real 5s AbortController triggers TimeoutError
          const d = deferred();
          pendingHangs.push(d);
          request.signal?.addEventListener("abort", () => {
            phase1EndWallMs = Math.max(phase1EndWallMs, Date.now());
            d.resolve();
          });
          await d.promise;
          phase1EndWallMs = Math.max(phase1EndWallMs, Date.now());
          throw new DOMException("Aborted", "AbortError");
        }
        if (host === "paperless" && attempt === 1) {
          return new Response(null, { status: 503 });
        }
        if (attempt === 2) {
          if (phase2StartWallMs === 0) phase2StartWallMs = Date.now();
          return new Response(null, { status: okCode, headers: { "cf-ray": "222-HKG" } });
        }
        return new Response(null, { status: okCode, headers: { "cf-ray": "111-HKG" } });
      }

      if (mode === "emby-down") {
        if (host === "emby") return new Response(null, { status: 503 });
        return new Response(null, { status: okCode });
      }

      if (mode === "all-fail") {
        return new Response(null, { status: 503 });
      }

      return new Response(null, { status: okCode });
    },
  });
  t.after(async () => {
    for (const d of pendingHangs) d.resolve();
    await mf.dispose();
  });

  const baseSlot = Date.UTC(2026, 11, 29, 12, 0, 0);
  async function runSlot(offset, nextMode) {
    mode = nextMode;
    slotCalls = 0;
    hostCalls.clear();
    phase1EndWallMs = 0;
    phase2StartWallMs = 0;
    const s = baseSlot + offset * SLOT;
    const res = await worker.scheduled({ scheduledTime: s, cron: "*/5 * * * *" });
    assert.equal(res.outcome, "ok");
    return s;
  }

  // (a) All 9 succeed: 9 calls, 0 retries
  const slot0 = await runSlot(0, "all-ok");
  assert.equal(slotCalls, 9);
  for (const [, count] of hostCalls) assert.equal(count, 1);

  // (b) Partial failure: emby real 5s timeout + paperless 503, both succeed on retry
  const slot1 = await runSlot(1, "partial-timeout-and-503");
  assert.equal(slotCalls, 11, "only the 2 failed targets must be retried (9 + 2 = 11)");
  assert.equal(hostCalls.get("emby"), 2);
  assert.equal(hostCalls.get("paperless"), 2);
  for (const [h, c] of hostCalls) {
    if (h !== "emby" && h !== "paperless") {
      assert.equal(c, 1, `healthy host ${h} must not be retried`);
    }
  }
  // Confirm single ~1.5s retry delay (not 2 * 1.5s = 3s)
  if (phase1EndWallMs > 0 && phase2StartWallMs > 0) {
    const retryGap = phase2StartWallMs - phase1EndWallMs;
    assert.ok(retryGap >= 1300 && retryGap < 2800, `expected single ~1500ms retry delay, got ${retryGap}ms`);
  }

  const slot1Rows = (
    await db
      .prepare("SELECT slug, checked, code, ms, error, status, retry_code FROM checks WHERE slot=?")
      .bind(slot1)
      .all()
  ).results;
  const emby1 = slot1Rows.find((r) => r.slug === "emby");
  const paperless1 = slot1Rows.find((r) => r.slug === "paperless");
  assert.equal(emby1.status, "degraded");
  assert.equal(emby1.error, "TimeoutError");
  assert.equal(emby1.code, null);
  assert.equal(emby1.ms, null);
  assert.equal(emby1.retry_code, 200);
  assert.equal(paperless1.status, "degraded");
  assert.equal(paperless1.code, 503);
  assert.equal(paperless1.retry_code, 200);

  // Fast sites' checked timestamps must be strictly earlier than slow/retried sites' checked timestamps
  const fastRows = slot1Rows.filter((r) => r.slug !== "emby" && r.slug !== "paperless");
  assert.equal(fastRows.length, 7);
  for (const fast of fastRows) {
    assert.equal(fast.status, "up");
    assert.ok(
      fast.checked < emby1.checked,
      `fast site ${fast.slug} (${fast.checked}) must have checked < emby (${emby1.checked})`,
    );
    assert.ok(
      fast.checked < paperless1.checked,
      `fast site ${fast.slug} (${fast.checked}) must have checked < paperless (${paperless1.checked})`,
    );
  }
  // Degraded must NOT open an incident
  assert.equal(await db.prepare("SELECT count(*) FROM incidents").first("count(*)"), 0);

  // (c) 2 consecutive down slots -> 1 incident, 3rd down slot -> still 1 incident, recovery -> closed once
  await runSlot(2, "emby-down");
  assert.equal(slotCalls, 10);
  const incAfter1Down = (await db.prepare("SELECT id, slug, opened, closed FROM incidents").all()).results;
  assert.equal(incAfter1Down.length, 1);
  assert.equal(incAfter1Down[0].slug, "emby");
  assert.equal(incAfter1Down[0].closed, null);

  await runSlot(3, "emby-down");
  const incAfter2Down = (await db.prepare("SELECT id, slug, opened, closed FROM incidents").all()).results;
  assert.equal(incAfter2Down.length, 1, "2nd consecutive down slot must not open a 2nd incident");
  assert.equal(incAfter2Down[0].id, incAfter1Down[0].id);
  assert.equal(incAfter2Down[0].opened, incAfter1Down[0].opened);

  await runSlot(4, "emby-down");
  const incAfter3Down = (await db.prepare("SELECT id, slug, opened, closed FROM incidents").all()).results;
  assert.equal(incAfter3Down.length, 1, "3rd consecutive down slot must not open a 2nd incident");

  await runSlot(5, "all-ok");
  assert.equal(slotCalls, 9);
  const incAfterRecovery = (await db.prepare("SELECT id, slug, opened, closed FROM incidents").all()).results;
  assert.equal(incAfterRecovery.length, 1);
  assert.equal(incAfterRecovery[0].id, incAfter1Down[0].id);
  assert.ok(incAfterRecovery[0].closed !== null, "recovery must close the open incident");

  // (d) All 9 fail -> 9 + 9 = 18 total calls
  await runSlot(6, "all-fail");
  assert.equal(slotCalls, 18, "all 9 failing must make exactly 9 + 9 = 18 outbound calls");
  const openAfterAllFail = await db
    .prepare("SELECT count(*) FROM incidents WHERE closed IS NULL")
    .first("count(*)");
  assert.equal(openAfterAllFail, 9);
});

// ============================================================================
// P3:
// - Same slot serial rerun -> 0 probes, 0 duplicate checks
// - Concurrent double execution -> DB idempotency (exact 9 checks, +1 rollup n, 1 incident)
// - Crash after checks write before published_state -> same-slot retry publishes without re-probing
//   or duplicating stats; AND next-slot run recovers cleanly
// - Late older slot (slot - SLOT) does NOT overwrite newer state or published_state
// ============================================================================
test("P3: serial dedup, concurrent double execution DB idempotency, crash self-heal, and late-slot rejection", async (t) => {
  let totalCalls = 0;
  let concurrentGate = null;
  let concurrentArrivals = 0;
  let embyFail = false;

  const { mf, db, worker } = await startWorker({
    seedHistory: false,
    async outboundService(request) {
      totalCalls++;
      const host = new URL(request.url).hostname.split(".")[0];
      if (concurrentGate) {
        concurrentArrivals++;
        // Wait until both concurrent invocations have entered Phase 2 simultaneously
        if (concurrentArrivals >= 10) {
          concurrentGate.resolve();
        }
        await concurrentGate.promise;
      }
      const code =
        host === "emby" && embyFail ? 503 : host === "radar" ? 401 : host === "home" ? 302 : 200;
      return new Response(null, { status: code });
    },
  });
  t.after(() => mf.dispose());

  const baseSlot = Date.UTC(2026, 11, 29, 14, 0, 0);
  const slot0 = baseSlot;
  const slot1 = baseSlot + SLOT;
  const slot2 = baseSlot + 2 * SLOT;
  const slot3 = baseSlot + 3 * SLOT;
  const slot4 = baseSlot + 4 * SLOT;

  // 1) Same slot serial rerun -> 0 probes, 0 duplicate checks
  assert.equal((await worker.scheduled({ scheduledTime: slot0, cron: "*/5 * * * *" })).outcome, "ok");
  assert.equal(totalCalls, 9);
  assert.equal((await worker.scheduled({ scheduledTime: slot0, cron: "*/5 * * * *" })).outcome, "ok");
  assert.equal(totalCalls, 9, "serial rerun of published slot must perform 0 probes");
  assert.equal(await db.prepare("SELECT count(*) FROM checks WHERE slot=?").bind(slot0).first("count(*)"), 9);
  assert.equal(
    await db.prepare("SELECT n FROM rollups WHERE slug='emby' AND unit='hour'").first("n"),
    1,
  );

  // 2) Concurrent double execution of the SAME slot (synchronized barrier so both probe concurrently)
  // Accurately verifies DB idempotency: exactly 9 stored checks, rollup n += 1, 1 incident (not 2)
  embyFail = true;
  concurrentGate = deferred();
  concurrentArrivals = 0;
  const [cResA, cResB] = await Promise.all([
    worker.scheduled({ scheduledTime: slot1, cron: "*/5 * * * *" }),
    worker.scheduled({ scheduledTime: slot1, cron: "*/5 * * * *" }),
  ]);
  concurrentGate = null;
  embyFail = false;
  assert.equal(cResA.outcome, "ok");
  assert.equal(cResB.outcome, "ok");

  assert.equal(
    await db.prepare("SELECT count(*) FROM checks WHERE slot=?").bind(slot1).first("count(*)"),
    9,
    "concurrent double execution must store exactly 9 checks for slot1",
  );
  assert.equal(
    await db.prepare("SELECT n FROM rollups WHERE slug='emby' AND unit='hour'").first("n"),
    2,
    "concurrent double execution must increment rollup n by exactly 1",
  );
  assert.equal(
    await db.prepare("SELECT count(*) FROM incidents WHERE slug='emby' AND closed IS NULL").first("count(*)"),
    1,
    "concurrent double execution must open at most 1 incident",
  );
  assert.equal(
    await db.prepare("SELECT slot FROM published_state WHERE id=1").first("slot"),
    slot1,
  );

  // 3) Crash after checks write before published_state -> same-slot retry self-heals with 0 probes
  const allSlugs = (await db.prepare("SELECT slug FROM service_state ORDER BY slug").all()).results.map(
    (r) => r.slug,
  );
  assert.equal(allSlugs.length, 9);

  await db.batch(
    allSlugs.map((slug) =>
      db
        .prepare(
          `INSERT INTO checks(slug, slot, checked, code, ms, error, status, retry_code, retry_ms, retry_error)
           VALUES (?, ?, ?, 200, 35, NULL, 'up', NULL, NULL, NULL)`,
        )
        .bind(slug, slot2, slot2 + 25),
    ),
  );
  // published_state is still at slot1 while checks/rollups/service_state are at slot2
  assert.equal(await db.prepare("SELECT slot FROM published_state WHERE id=1").first("slot"), slot1);

  const callsBeforeSelfHeal = totalCalls;
  assert.equal((await worker.scheduled({ scheduledTime: slot2, cron: "*/5 * * * *" })).outcome, "ok");
  assert.equal(totalCalls, callsBeforeSelfHeal, "same-slot crash self-heal must make 0 probes");
  assert.equal(await db.prepare("SELECT slot FROM published_state WHERE id=1").first("slot"), slot2);
  assert.equal(await db.prepare("SELECT count(*) FROM checks WHERE slot=?").bind(slot2).first("count(*)"), 9);
  assert.equal(
    await db.prepare("SELECT n FROM rollups WHERE slug='emby' AND unit='hour'").first("n"),
    3,
    "same-slot self-heal must not double-count rollups",
  );
  // emby recovered on slot2 -> incident closed cleanly
  assert.equal(
    await db.prepare("SELECT count(*) FROM incidents WHERE slug='emby' AND closed IS NULL").first("count(*)"),
    0,
  );

  // 4) Crash after checks write at slot3 -> NEXT-slot (slot4) recovers cleanly
  await db.batch(
    allSlugs.map((slug) =>
      db
        .prepare(
          `INSERT INTO checks(slug, slot, checked, code, ms, error, status, retry_code, retry_ms, retry_error)
           VALUES (?, ?, ?, 200, 40, NULL, 'up', NULL, NULL, NULL)`,
        )
        .bind(slug, slot3, slot3 + 30),
    ),
  );
  assert.equal(await db.prepare("SELECT slot FROM published_state WHERE id=1").first("slot"), slot2);

  const callsBeforeNextSlot = totalCalls;
  assert.equal((await worker.scheduled({ scheduledTime: slot4, cron: "*/5 * * * *" })).outcome, "ok");
  assert.equal(totalCalls, callsBeforeNextSlot + 9, "next-slot recovery probes all 9 targets for slot4");
  assert.equal(await db.prepare("SELECT slot FROM published_state WHERE id=1").first("slot"), slot4);
  assert.equal(await db.prepare("SELECT count(*) FROM checks").first("count(*)"), 5 * 9);
  assert.equal(
    await db.prepare("SELECT n FROM rollups WHERE slug='emby' AND unit='hour'").first("n"),
    5,
  );

  // 5) Late older slot (slot4 - SLOT and slot0) must NOT overwrite newer state or published_state
  const callsBeforeLate = totalCalls;
  assert.equal((await worker.scheduled({ scheduledTime: slot4 - SLOT, cron: "*/5 * * * *" })).outcome, "ok");
  assert.equal((await worker.scheduled({ scheduledTime: slot0, cron: "*/5 * * * *" })).outcome, "ok");
  assert.equal(totalCalls, callsBeforeLate, "late older slots must perform 0 probes");
  assert.equal(await db.prepare("SELECT slot FROM published_state WHERE id=1").first("slot"), slot4);
  assert.equal(await db.prepare("SELECT max(last_slot) FROM service_state").first("max(last_slot)"), slot4);
  assert.equal(await db.prepare("SELECT count(*) FROM checks").first("count(*)"), 5 * 9);
});
