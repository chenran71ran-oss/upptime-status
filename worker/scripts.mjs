// Derive both the allowlist and cutover history from the same Pages build.
import { readFileSync, writeFileSync } from "node:fs";
import { dailyHistory } from "../shared/periods.ts";
import { parseSimpleUpptimeRc, parseExpectedCodes } from "../custom-site/build.mjs";

const read = path => readFileSync(new URL(path, import.meta.url), "utf8");
const rc = parseSimpleUpptimeRc(read("../.upptimerc.yml"));
const snapshot = JSON.parse(read("../custom-site/public/data/status.json"));
const summary = JSON.parse(read("../history/summary.json"));
const targets = rc.sites.map(site => {
  const service = snapshot.services.find(s => s.slug === site.slug);
  const url = new URL(site.url);
  if (!service || service.monitorUrl !== site.url || service.name !== site.name ||
      url.protocol !== "https:" || url.username || url.password || url.search || url.hash ||
      site.maxRedirects !== "0" || !/^[a-z0-9-]+$/.test(site.slug)) {
    throw new Error("Check service rules and rebuild the Pages snapshot: " + site.slug);
  }
  const codes = parseExpectedCodes(site.expectedStatusCodes);
  if (!codes.length || codes.some(c => !Number.isInteger(c) || c < 100 || c > 599))
    throw new Error("Invalid expected codes: " + site.slug);
  const { name, slug, hostname, monitorUrl, visitUrl, iconUrl } = service;
  return { name, slug, hostname, monitorUrl, visitUrl, iconUrl, expectedStatusCodes: codes };
});
if (!targets.length || new Set(targets.map(t => t.slug)).size !== targets.length)
  throw new Error("Empty or duplicate monitor list");

const history = targets.flatMap(({slug}) => {
  const s = snapshot.services.find(service => service.slug === slug);
  const down = summary.find(row => row.slug === slug)?.dailyMinutesDown;
  return dailyHistory(s.heartbeats, down ?? {}).map(row => ({ slug, ...row }));
});
const { repo, site, incidents } = snapshot;
writeFileSync(new URL("src/targets.json", import.meta.url), JSON.stringify({
  targets, history, repo, site, incidents,
}));
console.log("Configured", targets.length, "services and", history.length, "historical days across services");
