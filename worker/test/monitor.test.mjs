import { test } from "node:test";
import assert from "node:assert/strict";
import { startWorker } from "../local.mjs";
import { SLOT } from "../../shared/periods.ts";

test("D1 migration, scheduling, failure confirmation, recovery, ranges and deduplication", async t => {
  let phase = "ok", calls = 0, inFlight = 0, maxInFlight = 0;
  const { mf, db, worker } = await startWorker({
    async outboundService(request) {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        const host = new URL(request.url).hostname.split(".")[0];
        calls++;
        const code = host === "radar" ? 401 : host === "home" ? 302 :
          host === "emby" && phase === "fail" ? 503 : 200;
        return new Response(null, { status: code, headers: { "cf-ray": "9999999999999999-HKG" } });
      } finally {
        inFlight--;
      }
    },
  });
  t.after(() => mf.dispose());
  const request = path => mf.dispatchFetch("http://localhost/api/" + path);
  assert.equal((await request("status")).status, 503);
  assert.equal((await request("services/not-a-service")).status, 404);
  assert.equal((await request("services/emby?range=invalid")).status, 400);
  const at = Math.floor(Date.now() / SLOT) * SLOT;
  async function run(offset) {
    const res = await worker.scheduled({ scheduledTime: at + offset * SLOT, cron: "*/5 * * * *" });
    assert.equal(res.outcome, "ok");
    return JSON.parse(await db.prepare("SELECT payload FROM snapshots").first("payload"));
  }
  const first = await run(0);
  assert.equal(first.services.length, 9);
  assert.ok(first.services.every(s => s.status === "up" && s.metrics.day.expectedSamples === 1));
  const initialDetail = await request("services/emby?range=day");
  assert.equal(initialDetail.headers.get("cache-control"), "no-cache");
  assert.equal((await initialDetail.json()).series.length, 1);
  await run(0);
  assert.equal(calls, 9);
  phase = "fail";
  await run(1);
  const failed = await run(2);
  assert.equal(failed.incidents.filter(i => i.state === "open").length, 1);
  phase = "ok";
  const last = await run(4);
  assert.equal(last.incidents[0].state, "closed");
  assert.equal(last.services.find(s => s.slug === "emby").metrics.day.coveragePct, 80);
  assert.equal(await db.prepare("SELECT count(*) FROM checks").first("count(*)"), 36);
  assert.equal((await (await request("status")).json()).source, "cloudflare-worker");
  for (const range of ["day","week","month","year","all"]) {
    const detail = await (await request("services/emby?range=" + range)).json();
    assert.equal(detail.range, range);
    assert.equal(detail.service.slug, "emby");
    assert.equal(detail.series.length, 4);
    if (range === "month") {
      assert.equal(detail.trend.intervalSeconds, 86400);
      assert.equal(detail.trend.points.length,
        detail.service.timelines.month.filter(b => b.sampleCount > 0).length);
    }
  }
  assert.ok(maxInFlight >= 1 && maxInFlight <= 5, `expected maxInFlight <= 5, got ${maxInFlight}`);
  // Repeated detail fetch must not mutate the isolate-cached overview snapshot.
  const detailAgain = await (await request("services/emby?range=day")).json();
  assert.equal(detailAgain.series.length, 4);
  const overviewAfter = await (await request("status")).json();
  assert.equal(overviewAfter.services.find(s => s.slug === "emby").metrics.day.p75Ms, null);
});
