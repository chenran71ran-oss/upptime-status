import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { DAY } from "../shared/periods.ts";
import { applyHistoricalBackfill } from "./src/backfill.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.join(__dirname, "migrations");
const SEED_HISTORY_PATH = path.join(__dirname, "seed-history.json");

/**
 * Lexical SQLite statement splitter that properly respects comments, quoted literals/identifiers,
 * and BEGIN ... END / CASE ... END blocks inside CREATE TRIGGER statements.
 */
export function splitSqlStatements(sql) {
  const statements = [];
  let current = "";
  let i = 0;
  let inTrigger = false;
  let blockDepth = 0;
  const n = sql.length;

  const readWord = (pos) => {
    let end = pos;
    while (end < n && /[A-Za-z0-9_]/.test(sql[end])) end++;
    return { word: sql.slice(pos, end).toUpperCase(), end };
  };

  while (i < n) {
    const ch = sql[i];
    const next = sql[i + 1];

    // Line comment --
    if (ch === "-" && next === "-") {
      const nl = sql.indexOf("\n", i + 2);
      const end = nl === -1 ? n : nl + 1;
      current += sql.slice(i, end);
      i = end;
      continue;
    }

    // Block comment /* ... */
    if (ch === "/" && next === "*") {
      const close = sql.indexOf("*/", i + 2);
      const end = close === -1 ? n : close + 2;
      current += sql.slice(i, end);
      i = end;
      continue;
    }

    // Quoted strings & identifiers
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      let j = i + 1;
      while (j < n) {
        if (sql[j] === quote) {
          if (sql[j + 1] === quote) {
            j += 2;
            continue;
          }
          j++;
          break;
        }
        j++;
      }
      current += sql.slice(i, j);
      i = j;
      continue;
    }

    if (ch === "[") {
      const close = sql.indexOf("]", i + 1);
      const end = close === -1 ? n : close + 1;
      current += sql.slice(i, end);
      i = end;
      continue;
    }

    // Track trigger BEGIN ... END blocks (and nested CASE ... END inside triggers)
    if (/[A-Za-z_]/.test(ch)) {
      const { word, end } = readWord(i);
      current += sql.slice(i, end);
      i = end;
      if (word === "TRIGGER") {
        inTrigger = true;
      } else if (inTrigger && (word === "BEGIN" || word === "CASE")) {
        blockDepth++;
      } else if (inTrigger && word === "END" && blockDepth > 0) {
        blockDepth--;
        if (blockDepth === 0) inTrigger = false;
      }
      continue;
    }

    if (ch === ";" && (!inTrigger || blockDepth === 0)) {
      const trimmed = current.trim();
      if (trimmed && trimmed.replace(/--[^\n]*\n?|\/\*[\s\S]*?\*\//g, "").trim()) {
        statements.push(trimmed);
      }
      current = "";
      i++;
      continue;
    }

    current += ch;
    i++;
  }

  const tail = current.trim();
  if (tail && tail.replace(/--[^\n]*\n?|\/\*[\s\S]*?\*\//g, "").trim()) {
    statements.push(tail);
  }
  return statements;
}

/**
 * Applies numbered migrations in worker/migrations/*.sql in strict lexicographical order,
 * tracking applied files in d1_migrations (matching `cf d1 migrations apply`).
 */
export async function applyMigrations(db, options = {}) {
  const { upTo } = options;
  await db.prepare(
    `CREATE TABLE IF NOT EXISTS d1_migrations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT UNIQUE,
      applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
    )`,
  ).run();

  const existing = await db.prepare("SELECT name FROM d1_migrations").all();
  const applied = new Set(existing.results.map((r) => r.name));

  const files = (await readdir(MIGRATIONS_DIR))
    .filter((f) => f.endsWith(".sql"))
    .sort();

  const newlyApplied = [];
  for (const file of files) {
    if (upTo && file.slice(0, upTo.length) > upTo) continue;
    if (applied.has(file)) continue;
    const raw = await readFile(path.join(MIGRATIONS_DIR, file), "utf8");
    const stmts = splitSqlStatements(raw);
    if (stmts.length) {
      await db.batch([
        ...stmts.map((s) => db.prepare(s)),
        db.prepare("INSERT INTO d1_migrations(name) VALUES (?)").bind(file),
      ]);
      newlyApplied.push(file);
    }
  }
  return newlyApplied;
}

/**
 * Explicitly seeds or backfills pre-cutover historical daily rollups from worker/seed-history.json
 * (or caller-provided rows) via the single authoritative `applyHistoricalBackfill` publisher.
 * - On 0001-only or pre-first-Cron 0002 DB: seeds historical rollups (+ bumps history_epoch on 0002).
 * - On active published 0002 DB: atomically publishes same-slot `(S, R+1)` with updated meta,
 *   overview:month, and history_epoch so HTTP ETag, Edge Cache, headCache, sealed_periods, and
 *   frontend Query all converge together.
 */
export async function seedHistoricalRollups(db, options = {}) {
  let rows = options.history;
  if (!rows) {
    if (!existsSync(SEED_HISTORY_PATH)) return 0;
    const raw = JSON.parse(await readFile(SEED_HISTORY_PATH, "utf8"));
    rows = raw.history ?? [];
  }
  const result = await applyHistoricalBackfill(db, {
    history: rows,
    cutoverDayMs: options.cutoverDayMs,
    batchSize: options.batchSize,
    maxRetries: options.maxRetries,
    clock: options.clock,
  });
  return result.inserted;
}

export async function startWorker(options = {}) {
  const entryPoint = options.entryPoint ?? path.join(__dirname, "src", "index.ts");
  const bundle = await build({
    entryPoints: [entryPoint],
    format: "esm",
    bundle: true,
    write: false,
    absWorkingDir: __dirname,
  });
  const code = bundle.outputFiles[0].text;

  const makeWorkerDef = (name) => {
    const env = { DB: { type: "d1", id: "status-db" } };
    return {
      config: {
        name,
        compatibilityDate: "2026-12-17",
        manifest: {
          mainModule: "index.mjs",
          modulesRoot: __dirname,
          modules: { "index.mjs": { type: "esm", contents: code } },
        },
        env,
      },
      dev: {
        ...(options.outboundService
          ? { outboundService: { type: "fetcher", handler: options.outboundService } }
          : {}),
      },
    };
  };

  const workers = [makeWorkerDef("status-monitor")];
  if (options.secondaryIsolate) {
    workers.push(makeWorkerDef("status-monitor-secondary"));
  }

  const mfOptions = {
    host: "127.0.0.1",
    cf: false,
    ...(options.inspectorPort !== undefined ? { inspectorPort: options.inspectorPort } : {}),
    ...(options.persistPath ? { resourcePersistencePath: options.persistPath } : {}),
    workers,
  };

  const mf = new Miniflare(mfOptions);
  try {
    const db = await mf.getD1Database("DB");
    if (options.applyMigrations !== false) {
      await applyMigrations(db, options.migrations ?? {});
    }
    if (options.seedHistory !== false && options.seedHistory !== undefined) {
      await seedHistoricalRollups(
        db,
        typeof options.seedHistory === "object" ? options.seedHistory : {},
      );
    } else if (options.seedHistory === undefined && options.applyMigrations !== false && !options.persistPath) {
      // Preserve existing test expectations (monitor.test.mjs expects historical rollups present on fresh local DB)
      await seedHistoricalRollups(db, {});
    }
    const worker = await mf.getWorker("status-monitor");
    const secondaryWorker = options.secondaryIsolate
      ? await mf.getWorker("status-monitor-secondary")
      : null;
    return { mf, db, worker, secondaryWorker };
  } catch (e) {
    await mf.dispose();
    throw e;
  }
}
