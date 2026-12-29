/**
 * Standalone operational CLI for V2.2 -> 95581bb Worker rollback preparation.
 *
 * Calls the exact `prepareRollbackSnapshot()` logic from `./src/rollback.ts` directly
 * without exposing any public HTTP endpoint or running on Cron.
 *
 * Supports:
 *   - Remote Cloudflare D1 via project-local `cf` CLI (`cf d1 query <dbId> --body:file <tmp>`)
 *     using BOM-free UTF-8 temp files (avoids Windows 32 KB command-line length limits for ~330 KB payloads).
 *   - Local persisted Miniflare D1 (`--local --persist-to <dir>`) for offline rollback drills.
 *
 * Usage:
 *   node prepare-rollback.mjs --remote [--database-id <uuid>] [--check-only] [--max-retries <n>]
 *   node prepare-rollback.mjs --local --persist-to <dir> [--check-only] [--max-retries <n>]
 *
 * Exit codes:
 *   0 - Prepared (`written` or `already_synced`) or `--check-only` completed cleanly
 *   2 - Safe operational abort (`uncommitted_tail`, `lagging_service`, `snapshot_newer_than_head`,
 *       `aborted_ambiguous_snapshot`, `aborted_contention`, `no_published_state`) — DO NOT cut over!
 *   1 - Usage / runtime / D1 transport error
 */
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Miniflare } from "miniflare";
import { prepareRollbackSnapshot, validateCompleteV2Snapshot } from "./src/rollback.ts";
import { EXPECTED_SERVICE_COUNT, EXPECTED_SLUGS } from "./src/snapshot-validation.ts";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CF_CONFIG_PATH = path.join(__dirname, "cloudflare.config.ts");

function resolveCfBinary() {
  const localBin = path.join(
    __dirname,
    "node_modules",
    ".bin",
    process.platform === "win32" ? "cf.cmd" : "cf",
  );
  if (fs.existsSync(localBin)) return localBin;
  return process.platform === "win32" ? "cf.cmd" : "cf";
}

export function readDefaultDatabaseIdFromConfig(configPath = CF_CONFIG_PATH) {
  if (!fs.existsSync(configPath)) return null;
  const text = fs.readFileSync(configPath, "utf8");
  const match = /bindings\.d1\(\{[^}]*id\s*:\s*["']([0-9a-f-]{36})["']/i.exec(text);
  return match ? match[1] : null;
}

/**
 * Default runner invoking project-local `cf d1 query <databaseId> --body:file <tmpJsonPath>`.
 * Passes JSON bodies via a BOM-free UTF-8 temporary file so large (~330 KB) rollback payloads
 * never hit Windows CreateProcess command-line limits, and removes the file immediately in finally.
 */
async function defaultCfQueryRunner(databaseId, bodyObject, options = {}) {
  const cfBin = options.cfBinary ?? resolveCfBinary();
  const tmpFile = path.join(
    os.tmpdir(),
    `status-cf-d1-${process.pid}-${crypto.randomUUID()}.json`,
  );
  fs.writeFileSync(tmpFile, JSON.stringify(bodyObject), "utf8");
  try {
    const args = ["d1", "query", databaseId, "--body:file", tmpFile];
    if (options.profile) {
      args.push("--profile", options.profile);
    }
    const execOpts = {
      cwd: __dirname,
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
    };
    const { stdout, stderr } =
      process.platform === "win32" && /\.cmd$/i.test(cfBin)
        ? await execFileAsync("cmd.exe", ["/d", "/s", "/c", cfBin, ...args], execOpts)
        : await execFileAsync(cfBin, args, execOpts);
    const trimmed = stdout.trim();
    if (!trimmed) {
      throw new Error(`cf d1 query returned empty stdout${stderr ? `: ${stderr.trim()}` : ""}`);
    }
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      throw new Error(
        `Failed to parse cf d1 query JSON output: ${err instanceof Error ? err.message : String(err)} (stderr: ${stderr.trim()})`,
      );
    }
    if (!Array.isArray(parsed)) {
      if (parsed && typeof parsed === "object" && parsed.error) {
        throw new Error(`cf d1 query error: ${JSON.stringify(parsed.error)}`);
      }
      throw new Error(`Unexpected cf d1 query response shape: ${trimmed.slice(0, 240)}`);
    }
    return parsed;
  } finally {
    try {
      fs.unlinkSync(tmpFile);
    } catch {
      // ignore cleanup errors
    }
  }
}

/**
 * Lightweight D1Database adapter backed by Cloudflare's official `cf d1 query --body:file`
 * (supports both single queries and atomic D1 `batch` with bound params).
 */
export function createCfRemoteD1Adapter(databaseId, options = {}) {
  const runner = options.runner ?? defaultCfQueryRunner;
  const stmtState = new WeakMap();

  async function executeSingle(sql, params) {
    const body = params.length > 0 ? { sql, params } : { sql };
    const arr = await runner(databaseId, body, options);
    const res = arr[0];
    if (!res || res.success === false) {
      throw new Error(`Remote D1 statement failed: ${JSON.stringify(res ?? null)}`);
    }
    return {
      results: Array.isArray(res.results) ? res.results : [],
      success: true,
      meta: res.meta ?? { changes: 0 },
    };
  }

  function makeStatement(sql, params = []) {
    const stmt = {
      bind(...values) {
        return makeStatement(sql, values);
      },
      async all() {
        return executeSingle(sql, params);
      },
      async first(colName) {
        const res = await executeSingle(sql, params);
        const row = res.results[0];
        if (row === undefined) return null;
        if (colName !== undefined) {
          return Object.prototype.hasOwnProperty.call(row, colName) ? row[colName] : null;
        }
        return row;
      },
      async run() {
        return executeSingle(sql, params);
      },
      async raw(rawOpts) {
        const res = await executeSingle(sql, params);
        const rows = res.results;
        if (!rows.length) return [];
        const cols = Object.keys(rows[0]);
        const out = rows.map((r) => cols.map((c) => r[c]));
        if (rawOpts?.columnNames) return [cols, ...out];
        return out;
      },
    };
    stmtState.set(stmt, { sql, params });
    return stmt;
  }

  return {
    prepare(sql) {
      return makeStatement(sql, []);
    },
    async batch(stmts) {
      if (!stmts.length) return [];
      const batchBody = stmts.map((s) => {
        const info = stmtState.get(s);
        if (!info) {
          throw new Error("Foreign D1PreparedStatement passed to remote cf D1 batch()");
        }
        return info.params.length > 0
          ? { sql: info.sql, params: info.params }
          : { sql: info.sql };
      });
      const arr = await runner(databaseId, { batch: batchBody }, options);
      if (arr.length !== stmts.length) {
        throw new Error(`Remote D1 batch length mismatch: expected ${stmts.length}, got ${arr.length}`);
      }
      return arr.map((res) => {
        if (!res || res.success === false) {
          throw new Error(`Remote D1 batch item failed: ${JSON.stringify(res ?? null)}`);
        }
        return {
          results: Array.isArray(res.results) ? res.results : [],
          success: true,
          meta: res.meta ?? { changes: 0 },
        };
      });
    },
    async exec() {
      throw new Error("exec() is not supported by remote rollback D1 adapter");
    },
    async dump() {
      throw new Error("dump() is not supported by remote rollback D1 adapter");
    },
  };
}

/**
 * Pure read-only readiness inspection for pre-prep and post-prep / pre-cutover verification.
 */
export async function inspectRollbackReadiness(db) {
  const pre = await db.batch([
    db.prepare(
      "SELECT slot, revision, cutoff_ms, generated_at, last_check_at FROM published_state WHERE id=1",
    ),
    db.prepare("SELECT slug, last_slot FROM service_state ORDER BY slug"),
    db.prepare("SELECT slot, payload FROM snapshots WHERE id=1"),
    db.prepare(
      "SELECT coalesce((SELECT value_int FROM maintenance_state WHERE key='history_epoch'), 0) AS epoch",
    ),
  ]);

  const pub = pre[0].results[0] ?? null;
  const states = pre[1].results ?? [];
  const snap = pre[2].results[0] ?? null;
  const historyEpoch = pre[3].results[0]?.epoch ?? 0;

  let snapshotValidation = { present: false, ok: false, publishedSlot: null, revision: null, bytes: 0, reason: "absent" };
  if (snap) {
    const bytes = new TextEncoder().encode(snap.payload).byteLength;
    try {
      const parsed = JSON.parse(snap.payload);
      const v = validateCompleteV2Snapshot(parsed, { expectedSlot: snap.slot, requireVersionFields: false });
      snapshotValidation = v.ok
        ? {
            present: true,
            ok: true,
            publishedSlot: v.publishedSlot,
            revision: v.revision,
            bytes,
            reason: "valid_complete_v2",
          }
        : {
            present: true,
            ok: false,
            publishedSlot: null,
            revision: null,
            bytes,
            reason: v.reason,
          };
    } catch (err) {
      snapshotValidation = {
        present: true,
        ok: false,
        publishedSlot: null,
        revision: null,
        bytes,
        reason: err instanceof Error ? err.message : "invalid_json",
      };
    }
  }

  const aheadSlugs = [];
  const laggingSlugs = [];
  const extraSlugs = [];
  const presentSlugs = new Set();
  if (pub) {
    for (const row of states) {
      if (!EXPECTED_SLUGS.has(row.slug)) {
        extraSlugs.push(row.slug);
        continue;
      }
      presentSlugs.add(row.slug);
      if (row.last_slot > pub.slot) aheadSlugs.push(row.slug);
      else if (row.last_slot < pub.slot) laggingSlugs.push(row.slug);
    }
  }
  const missingSlugs = pub ? [...EXPECTED_SLUGS].filter((s) => !presentSlugs.has(s)) : [];
  const watermarksAligned =
    Boolean(pub) &&
    states.length === EXPECTED_SERVICE_COUNT &&
    aheadSlugs.length === 0 &&
    laggingSlugs.length === 0 &&
    missingSlugs.length === 0 &&
    extraSlugs.length === 0;

  const syncedForCutover =
    watermarksAligned &&
    Boolean(snap) &&
    snap.slot === pub.slot &&
    snapshotValidation.ok &&
    snapshotValidation.publishedSlot === pub.slot &&
    snapshotValidation.revision === pub.revision;

  return {
    mode: "check-only",
    publishedState: pub
      ? {
          slot: pub.slot,
          slotIso: new Date(pub.slot).toISOString(),
          revision: pub.revision,
          cutoffMs: pub.cutoff_ms,
          generatedAtIso: new Date(pub.generated_at).toISOString(),
          lastCheckAtIso: pub.last_check_at !== null ? new Date(pub.last_check_at).toISOString() : null,
        }
      : null,
    historyEpoch,
    serviceState: {
      count: states.length,
      expectedCount: EXPECTED_SERVICE_COUNT,
      aligned: watermarksAligned,
      aheadSlugs,
      laggingSlugs,
      missingSlugs,
      extraSlugs,
    },
    snapshot: snap
      ? {
          slot: snap.slot,
          slotIso: new Date(snap.slot).toISOString(),
          ...snapshotValidation,
        }
      : snapshotValidation,
    syncedForCutover,
  };
}

function parseCliArgs(argv) {
  const opts = {
    remote: false,
    local: false,
    persistTo: null,
    databaseId: null,
    profile: null,
    checkOnly: false,
    maxRetries: 2,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--remote") opts.remote = true;
    else if (arg === "--local") opts.local = true;
    else if (arg === "--check-only") opts.checkOnly = true;
    else if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg === "--persist-to") opts.persistTo = argv[++i] ?? null;
    else if (arg === "--database-id") opts.databaseId = argv[++i] ?? null;
    else if (arg === "--profile") opts.profile = argv[++i] ?? null;
    else if (arg === "--max-retries") opts.maxRetries = Number(argv[++i]);
    else throw new Error(`Unknown option: ${arg}`);
  }
  return opts;
}

function printUsage() {
  console.log(`Usage:
  node prepare-rollback.mjs --remote [--database-id <uuid>] [--profile <name>] [--check-only] [--max-retries <n>]
  node prepare-rollback.mjs --local --persist-to <dir> [--check-only] [--max-retries <n>]

Options:
  --remote               Target production Cloudflare D1 via project-local cf CLI (cf d1 query --body:file)
  --local                Target local persisted Miniflare D1 directory (offline, zero network)
  --persist-to <dir>     Required with --local: Miniflare resourcePersistencePath directory
  --database-id <uuid>   D1 UUID (defaults to cloudflare.config.ts binding id when --remote)
  --profile <name>       Optional cf auth profile name for --remote
  --check-only           Read-only pre-check / pre-cutover verification (writes nothing)
  --max-retries <n>      Max contention retries for prepareRollbackSnapshot (default: 2)
  -h, --help             Show this help

Exit codes:
  0  Prepared ('written' or 'already_synced') or --check-only completed
  2  Safe operational abort (uncommitted_tail, lagging_service, snapshot_newer_than_head, etc.)
  1  Usage or transport error`);
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    printUsage();
    process.exit(0);
  }
  if (opts.remote === opts.local) {
    console.error("Error: specify exactly one of --remote or --local.");
    printUsage();
    process.exit(1);
  }
  if (!Number.isInteger(opts.maxRetries) || opts.maxRetries < 1 || opts.maxRetries > 10) {
    console.error("Error: --max-retries must be an integer between 1 and 10.");
    process.exit(1);
  }

  let db;
  let cleanup = async () => {};
  let targetMeta;

  if (opts.local) {
    if (!opts.persistTo) {
      console.error("Error: --persist-to <dir> is required with --local.");
      process.exit(1);
    }
    const resolvedPersist = path.resolve(opts.persistTo);
    if (!fs.existsSync(resolvedPersist)) {
      console.error(`Error: local persist directory does not exist: ${resolvedPersist}`);
      process.exit(1);
    }
    const mf = new Miniflare({
      host: "127.0.0.1",
      cf: false,
      resourcePersistencePath: resolvedPersist,
      workers: [
        {
          config: {
            name: "rollback-prep-local",
            compatibilityDate: "2026-12-17",
            manifest: {
              mainModule: "noop.mjs",
              modulesRoot: __dirname,
              modules: {
                "noop.mjs": { type: "esm", contents: "export default { fetch() { return new Response('ok'); } };" },
              },
            },
            env: { DB: { type: "d1", id: "status-db" } },
          },
        },
      ],
    });
    db = await mf.getD1Database("DB");
    cleanup = () => mf.dispose();
    targetMeta = { target: "local", persistTo: resolvedPersist };
  } else {
    const dbId = opts.databaseId ?? readDefaultDatabaseIdFromConfig();
    if (!dbId) {
      console.error("Error: unable to determine D1 database UUID; pass --database-id <uuid>.");
      process.exit(1);
    }
    db = createCfRemoteD1Adapter(dbId, { profile: opts.profile ?? undefined });
    targetMeta = { target: "remote", databaseId: dbId };
  }

  let exitCode = 0;
  try {
    if (opts.checkOnly) {
      const report = await inspectRollbackReadiness(db);
      console.log(JSON.stringify({ ...targetMeta, ...report }, null, 2));
      exitCode = 0;
    } else {
      const result = await prepareRollbackSnapshot(db, { maxRetries: opts.maxRetries });
      console.log(JSON.stringify({ ...targetMeta, ...result }, null, 2));
      exitCode = result.status === "written" || result.status === "already_synced" ? 0 : 2;
    }
  } finally {
    await cleanup();
  }
  process.exitCode = exitCode;
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.stack || err.message : String(err));
    process.exit(1);
  });
}
