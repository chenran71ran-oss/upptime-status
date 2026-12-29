import { test } from "node:test";
import assert from "node:assert/strict";
import { startWorker } from "../local.mjs";
import { SLOT } from "../../shared/periods.ts";

test("V2.2 end-to-end: overview V3, legacy status V2, heartbeats, incidents, detail ranges, failure confirmation, recovery, dedup, immutability", async (t) => {
  let embyMode = "ok"; // "ok" | "degraded" | "down"
  let calls = 0;
  let embyAttemptInSlot = 0;

  const { mf, db, worker } = await startWorker({
    async outboundService(request) {
      const host = new URL(request.url).hostname.split(".")[0];
      calls++;
      let code = 200;
      if (host === "radar") code = 401;
      else if (host === "home") code = 302;
      else if (host === "emby") {
        embyAttemptInSlot++;
        if (embyMode === "degraded") {
          // 1st probe fails (503), retry passes (200) -> degraded, no incident
          code = embyAttemptInSlot === 1 ? 503 : 200;
        } else if (embyMode === "down") {
          // 2 consecutive fails in the same slot (503, 503) -> down + open incident
          code = 503;
        }
      }
      return new Response(null, {
        status: code,
        headers: { "cf-ray": "9999999999999999-HKG" },
      });
    },
  });
  t.after(() => mf.dispose());

  const api = (path) => mf.dispatchFetch("http://localhost/api/" + path);

  // Cold start before first publish
  const coldStatus = await api("status");
  assert.equal(coldStatus.status, 503);
  assert.equal(coldStatus.headers.get("cache-control"), "no-store");
  assert.equal((await api("overview?range=month")).status, 503);
  assert.equal((await api("services/not-a-service")).status, 404);
  assert.equal((await api("services/emby?range=invalid")).status, 400);

  // Fixed UTC slot anchored at 10:00 UTC today so all 5 test slots stay within the same UTC hour/day
  const nowDay = Math.floor(Date.now() / 86_400_000) * 86_400_000;
  const baseSlot = nowDay + 10 * 3_600_000;

  async function runSlot(offset) {
    embyAttemptInSlot = 0;
    const slotTime = baseSlot + offset * SLOT;
    const res = await worker.scheduled({ scheduledTime: slotTime, cron: "*/5 * * * *" });
    assert.equal(res.outcome, "ok");
    return slotTime;
  }

  // Slot 0: all 9 services healthy
  const slot0 = await runSlot(0);
  assert.equal(calls, 9);

  // 1) V2.2 /api/overview?range=month contract + payload size <= 80,000 B + deduplicated axes
  const ovRes = await api("overview?range=month");
  assert.equal(ovRes.status, 200);
  assert.equal(ovRes.headers.get("cache-control"), "no-cache");
  const ovRaw = await ovRes.text();
  const ovBytes = Buffer.byteLength(ovRaw, "utf8");
  t.diagnostic(`overview?range=month UTF-8 bytes: ${ovBytes}`);
  assert.ok(ovBytes <= 80_000, `expected /api/overview?range=month <= 80000 B, got ${ovBytes} B`);

  const ov = JSON.parse(ovRaw);
  assert.equal(ov.schemaVersion, 3);
  assert.equal(ov.view, "overview");
  assert.equal(ov.source, "cloudflare-worker");
  assert.equal(ov.publishedSlot, slot0);
  assert.equal(ov.revision, 1);
  assert.equal(ov.range, "month");
  assert.equal(ov.services.length, 9);
  assert.equal(ov.axes.length, 1, "all 9 services on month should share 1 deduplicated UTC axis");
  assert.equal(ov.axes[0].length, 30);
  assert.equal(ov.openIncidentCount, 0);
  assert.deepEqual(ov.openIncidents, []);
  for (const svc of ov.services) {
    assert.equal(svc.status, "up");
    assert.equal(svc.axisIndex, 0);
    assert.equal(svc.buckets.length, 30);
    assert.equal(svc.metric.p75Ms, null);
    assert.equal(svc.metric.p95Ms, null);
  }

  // 2) Legacy /api/status full V2 compatibility
  const stRes = await api("status");
  assert.equal(stRes.status, 200);
  const stRaw = await stRes.text();
  t.diagnostic(`status (legacy V2) UTF-8 bytes: ${Buffer.byteLength(stRaw, "utf8")}`);
  const st = JSON.parse(stRaw);
  assert.equal(st.schemaVersion, 2);
  assert.equal(st.source, "cloudflare-worker");
  assert.equal(st.publishedSlot, slot0);
  assert.equal(st.services.length, 9);
  for (const svc of st.services) {
    assert.equal(svc.status, "up");
    assert.equal(svc.metrics.day.expectedSamples, 1);
    assert.equal(svc.heartbeats.length, 1);
    for (const r of ["day", "week", "month", "year", "all"]) {
      assert.ok(svc.metrics[r], `missing metrics.${r}`);
      assert.ok(Array.isArray(svc.timelines[r]), `missing timelines.${r}`);
    }
  }

  // 3) /api/heartbeats V3
  const hbRes = await api("heartbeats");
  assert.equal(hbRes.status, 200);
  const hb = await hbRes.json();
  assert.equal(hb.schemaVersion, 3);
  assert.equal(hb.view, "heartbeats");
  assert.equal(hb.publishedSlot, slot0);
  assert.equal(hb.limit, 36);
  assert.equal(Object.keys(hb.services).length, 9);
  assert.equal(hb.services.emby.length, 1);
  assert.equal(hb.services.emby[0][0], slot0);
  assert.equal(hb.services.emby[0][2], "up");

  // 4) /api/incidents V2
  const incRes = await api("incidents");
  assert.equal(incRes.status, 200);
  const inc = await incRes.json();
  assert.equal(inc.schemaVersion, 2);
  assert.equal(inc.publishedSlot, slot0);
  assert.equal(inc.incidents.filter((i) => i.state === "open").length, 0);

  // 5) Deduplication: re-running slot 0 performs 0 probes and inserts 0 duplicate checks
  await runSlot(0);
  assert.equal(calls, 9, "duplicate slot rerun must not re-probe");
  assert.equal(await db.prepare("SELECT count(*) FROM checks").first("count(*)"), 9);

  // 6) Failure confirmation:
  //    Slot 1: 1 fail + retry pass -> degraded, 0 open incidents
  embyMode = "degraded";
  const slot1 = await runSlot(1);
  assert.equal(calls, 9 + 9 + 1, "only emby should be retried once");
  const ovDegraded = await (await api("overview?range=month")).json();
  assert.equal(ovDegraded.publishedSlot, slot1);
  assert.equal(ovDegraded.services.find((s) => s.slug === "emby").status, "degraded");
  assert.equal(ovDegraded.openIncidentCount, 0);

  //    Slot 2: 2 consecutive fails in the same slot (initial + retry both 503) -> down + 1 open incident
  embyMode = "down";
  const slot2 = await runSlot(2);
  const ovDown = await (await api("overview?range=month")).json();
  assert.equal(ovDown.publishedSlot, slot2);
  assert.equal(ovDown.services.find((s) => s.slug === "emby").status, "down");
  assert.equal(ovDown.openIncidentCount, 1);
  assert.equal(ovDown.openIncidents[0].state, "open");
  assert.deepEqual(ovDown.openIncidents[0].affectedSlugs, ["emby"]);

  //    Slot 3 skipped (gap!) -> Slot 4: recovery (next pass -> closes incident)
  embyMode = "ok";
  const slot4 = await runSlot(4);
  const ovRecovered = await (await api("overview?range=month")).json();
  assert.equal(ovRecovered.publishedSlot, slot4);
  assert.equal(ovRecovered.services.find((s) => s.slug === "emby").status, "up");
  assert.equal(ovRecovered.openIncidentCount, 0);

  const incAfter = await (await api("incidents")).json();
  assert.equal(incAfter.publishedSlot, slot4);
  const embyInc = incAfter.incidents.find((i) => i.affectedSlugs?.includes("emby"));
  assert.ok(embyInc, "expected emby incident in /api/incidents");
  assert.equal(embyInc.state, "closed");
  assert.ok(embyInc.closedAt !== null);

  // 4 executed slots * 9 services = 36 check rows; 5 planned slots with 4 observed -> 80% coverage
  assert.equal(await db.prepare("SELECT count(*) FROM checks").first("count(*)"), 36);
  const stFinal = await (await api("status")).json();
  assert.equal(stFinal.publishedSlot, slot4);
  assert.equal(stFinal.services.find((s) => s.slug === "emby").metrics.day.coveragePct, 80);

  // 7) All 5 ranges on /api/services/emby?range=day|week|month|year|all
  for (const range of ["day", "week", "month", "year", "all"]) {
    const detRes = await api(`services/emby?range=${range}`);
    assert.equal(detRes.status, 200);
    assert.equal(detRes.headers.get("cache-control"), "no-cache");
    const detail = await detRes.json();
    assert.equal(detail.schemaVersion, 2);
    assert.equal(detail.publishedSlot, slot4);
    assert.equal(detail.range, range);
    assert.equal(detail.service.slug, "emby");
    assert.equal(detail.series.length, 4);
    if (range === "day" || range === "week") {
      assert.equal(typeof detail.service.metrics[range].p75Ms, "number");
      assert.equal(typeof detail.service.metrics[range].p95Ms, "number");
    }
    if (range === "month") {
      assert.equal(detail.trend.intervalSeconds, 86_400);
      assert.equal(
        detail.trend.points.length,
        detail.service.timelines.month.filter((b) => b.sampleCount > 0).length,
      );
    }
  }

  // 8) Immutability of cached overview & status after detail P75/P95 computation
  const ovDayAfter = await (await api("overview?range=day")).json();
  assert.equal(ovDayAfter.services.find((s) => s.slug === "emby").metric.p75Ms, null);
  assert.equal(ovDayAfter.services.find((s) => s.slug === "emby").metric.p95Ms, null);

  const ovMonthAfter = await (await api("overview?range=month")).json();
  assert.equal(ovMonthAfter.services.find((s) => s.slug === "emby").metric.p75Ms, null);
  assert.equal(ovMonthAfter.services.find((s) => s.slug === "emby").metric.p95Ms, null);

  const statusAfter = await (await api("status")).json();
  const embyStatusAfter = statusAfter.services.find((s) => s.slug === "emby");
  assert.equal(embyStatusAfter.metrics.day.p75Ms, null);
  assert.equal(embyStatusAfter.metrics.day.p95Ms, null);
  assert.equal(embyStatusAfter.metrics.week.p75Ms, null);
  assert.equal(embyStatusAfter.metrics.month.p75Ms, null);
});
