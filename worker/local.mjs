import { readFile } from "node:fs/promises";
import { build } from "esbuild";
import { Miniflare } from "miniflare";

export async function startWorker(options = {}) {
  const bundle = await build({ entryPoints: ["src/index.ts"], format: "esm", bundle: true, write: false });
  const mf = new Miniflare({
    host: "127.0.0.1", cf: false,
    workers: [{
      config: {
        name: "status-monitor",
        compatibilityDate: "2026-12-17",
        manifest: {
          mainModule: "index.mjs", modulesRoot: process.cwd(),
          modules: { "index.mjs": { type: "esm", contents: bundle.outputFiles[0].text } },
        },
        env: { DB: { type: "d1", id: "status-db" } },
      },
      dev: options.outboundService
        ? { outboundService: { type: "fetcher", handler: options.outboundService } }
        : {},
    }],
  });
  try {
    const db = await mf.getD1Database("DB");
    const migration = await readFile("migrations/0001_monitor.sql", "utf8");
    const statements = migration.split(/;\s*\n(?=CREATE |\s*-- Only new)/).filter(s => s.trim());
    await db.batch(statements.map(s => db.prepare(s)));
    return { mf, db, worker: await mf.getWorker() };
  } catch (e) {
    await mf.dispose();
    throw e;
  }
}
