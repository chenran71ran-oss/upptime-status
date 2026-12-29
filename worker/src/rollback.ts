import type { StatusResponseV2 } from "../../shared/contracts.ts";
import { computeLegacyStatusV2ForRollback, type PublishedHead } from "./index.ts";
import {
  EXPECTED_SERVICE_COUNT as EXPECTED_COUNT,
  EXPECTED_SLUGS,
  validateCompleteV2Snapshot,
} from "./snapshot-validation.ts";

export { validateCompleteV2Snapshot };

export type RollbackPrepStatus =
  | "written"
  | "already_synced"
  | "uncommitted_tail"
  | "lagging_service"
  | "snapshot_newer_than_head"
  | "aborted_ambiguous_snapshot"
  | "aborted_contention"
  | "no_published_state";

export interface RollbackPrepResult {
  status: RollbackPrepStatus;
  slot: number | null;
  revision: number | null;
  written: boolean;
  bytes?: number;
  verifiedServices?: number;
  observedSlot: number | null;
  observedRevision: number | null;
  snapshotSlot: number | null;
  snapshotRevision: number | null;
  attempts: number;
  reason: string;
}

type PublishedStatePreRow = {
  slot: number;
  revision: number;
  cutoff_ms: number;
  generated_at: number;
  last_check_at: number | null;
  meta_json: string;
};

type ServiceStatePreRow = {
  slug: string;
  last_slot: number;
};

type SnapshotPreRow = {
  slot: number;
  payload: string;
};

function checkServiceWatermarks(
  stateRows: ServiceStatePreRow[],
  expectedSlot: number,
):
  | { ok: true }
  | { ok: false; status: "uncommitted_tail" | "lagging_service"; observedSlot: number | null; reason: string } {
  const bySlug = new Map<string, number>();
  let maxAhead: number | null = null;
  let minBehind: number | null = null;
  const aheadSlugs: string[] = [];
  const laggingSlugs: string[] = [];
  const extraSlugs: string[] = [];

  for (const row of stateRows) {
    if (!EXPECTED_SLUGS.has(row.slug)) {
      extraSlugs.push(row.slug);
      continue;
    }
    bySlug.set(row.slug, row.last_slot);
    if (row.last_slot > expectedSlot) {
      aheadSlugs.push(row.slug);
      maxAhead = maxAhead === null ? row.last_slot : Math.max(maxAhead, row.last_slot);
    } else if (row.last_slot < expectedSlot) {
      laggingSlugs.push(row.slug);
      minBehind = minBehind === null ? row.last_slot : Math.min(minBehind, row.last_slot);
    }
  }

  if (aheadSlugs.length > 0) {
    return {
      ok: false,
      status: "uncommitted_tail",
      observedSlot: maxAhead,
      reason: `uncommitted tail detected ahead of published slot ${expectedSlot}: ${aheadSlugs.join(",")}`,
    };
  }

  const missingSlugs: string[] = [];
  for (const slug of EXPECTED_SLUGS) {
    if (!bySlug.has(slug)) missingSlugs.push(slug);
  }

  if (missingSlugs.length > 0 || laggingSlugs.length > 0 || extraSlugs.length > 0) {
    const parts: string[] = [];
    if (laggingSlugs.length > 0) parts.push(`lagging=${laggingSlugs.join(",")}`);
    if (missingSlugs.length > 0) parts.push(`missing=${missingSlugs.join(",")}`);
    if (extraSlugs.length > 0) parts.push(`unexpected=${extraSlugs.join(",")}`);
    return {
      ok: false,
      status: "lagging_service",
      observedSlot: minBehind,
      reason: `service_state watermark mismatch vs published slot ${expectedSlot} (${parts.join("; ")})`,
    };
  }

  return { ok: true };
}

type InspectedSnapshot =
  | { kind: "absent" }
  | { kind: "newer_slot"; slot: number; revision: number | null; reason: string }
  | { kind: "older_slot"; slot: number; revision: number | null }
  | { kind: "same_slot_valid"; slot: number; revision: number }
  | { kind: "same_slot_unversioned_legacy"; slot: number; reason: string }
  | { kind: "same_slot_corrupted"; slot: number; revision: number | null; reason: string };

function inspectExistingSnapshot(
  snapRow: SnapshotPreRow | undefined,
  pubSlot: number,
): InspectedSnapshot {
  if (!snapRow) return { kind: "absent" };

  let parsed: unknown = null;
  let jsonOk = false;
  try {
    parsed = JSON.parse(snapRow.payload);
    jsonOk = true;
  } catch {
    jsonOk = false;
  }

  const rawRev =
    jsonOk &&
    parsed &&
    typeof parsed === "object" &&
    typeof (parsed as Record<string, unknown>).revision === "number" &&
    Number.isSafeInteger((parsed as Record<string, unknown>).revision)
      ? ((parsed as Record<string, unknown>).revision as number)
      : null;

  if (snapRow.slot > pubSlot) {
    return {
      kind: "newer_slot",
      slot: snapRow.slot,
      revision: rawRev,
      reason: `snapshots(id=1) slot ${snapRow.slot} is newer than published_state slot ${pubSlot}; preserve newer rollback/C state and use V2.2 re-upgrade bridge`,
    };
  }

  if (snapRow.slot < pubSlot) {
    return { kind: "older_slot", slot: snapRow.slot, revision: rawRev };
  }

  // Same slot (snapRow.slot === pubSlot): inspect full integrity & version fields
  if (!jsonOk) {
    return {
      kind: "same_slot_corrupted",
      slot: snapRow.slot,
      revision: null,
      reason: "same-slot snapshots.payload is invalid JSON",
    };
  }

  const check = validateCompleteV2Snapshot(parsed, {
    expectedSlot: snapRow.slot,
    requireVersionFields: false,
  });
  if (!check.ok) {
    return {
      kind: "same_slot_corrupted",
      slot: snapRow.slot,
      revision: rawRev,
      reason: `same-slot snapshots.payload failed integrity validation: ${check.reason}`,
    };
  }

  if (check.publishedSlot === null || check.revision === null) {
    return {
      kind: "same_slot_unversioned_legacy",
      slot: snapRow.slot,
      reason:
        "same-slot snapshots.payload lacks publishedSlot/revision (legacy 95581bb format); cannot prove ordering against V2.2 published_state",
    };
  }

  return { kind: "same_slot_valid", slot: snapRow.slot, revision: check.revision };
}

/**
 * One-shot conditional rollback preparation for Status V2.2 / V2.2.1 -> 95581bb Worker rollback.
 * - Never runs on Cron and is never exposed as a public HTTP endpoint.
 * - Verifies ALL 9 unique service_state watermarks BEFORE evaluating already_synced.
 * - Compares full (slot, revision) lexicographically + full V2 snapshot payload integrity.
 * - Protects newer snapshot C > B and same-slot unversioned legacy snapshots whose ordering cannot be proven.
 * - Atomically writes via single conditional SQL statement binding pre-read (S, R, expectedCount) AND
 *   exact old snapshot pre-state (absent vs exact (oldSlot, oldPayload)), then verifies post-write DB state.
 */
export async function prepareRollbackSnapshot(
  db: D1Database,
  options: { maxRetries?: number } = {},
): Promise<RollbackPrepResult> {
  const maxRetries = Math.max(1, options.maxRetries ?? 2);

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    const pre = await db.batch([
      db.prepare(
        "SELECT slot, revision, cutoff_ms, generated_at, last_check_at, meta_json FROM published_state WHERE id=1",
      ),
      db.prepare("SELECT slug, last_slot FROM service_state"),
      db.prepare("SELECT slot, payload FROM snapshots WHERE id=1"),
    ]);

    const pubRow = pre[0].results[0] as PublishedStatePreRow | undefined;
    const stateRows = pre[1].results as ServiceStatePreRow[];
    const oldSnapRow = pre[2].results[0] as SnapshotPreRow | undefined;

    if (!pubRow) {
      return {
        status: "no_published_state",
        slot: null,
        revision: null,
        written: false,
        observedSlot: null,
        observedRevision: null,
        snapshotSlot: oldSnapRow?.slot ?? null,
        snapshotRevision: null,
        attempts: attempt,
        reason: "published_state(id=1) is empty",
      };
    }

    const inspected = inspectExistingSnapshot(oldSnapRow, pubRow.slot);

    // 1) Never downgrade a newer rollback snapshot C > B
    if (inspected.kind === "newer_slot") {
      return {
        status: "snapshot_newer_than_head",
        slot: pubRow.slot,
        revision: pubRow.revision,
        written: false,
        observedSlot: pubRow.slot,
        observedRevision: pubRow.revision,
        snapshotSlot: inspected.slot,
        snapshotRevision: inspected.revision,
        attempts: attempt,
        reason: inspected.reason,
      };
    }

    // 2) ALWAYS verify ALL 9 unique service_state watermarks BEFORE already_synced!
    const wm = checkServiceWatermarks(stateRows, pubRow.slot);
    if (!wm.ok) {
      const snapRev =
        inspected.kind === "same_slot_valid" || inspected.kind === "older_slot" || inspected.kind === "same_slot_corrupted"
          ? inspected.revision
          : null;
      return {
        status: wm.status,
        slot: pubRow.slot,
        revision: pubRow.revision,
        written: false,
        observedSlot: wm.observedSlot,
        observedRevision: pubRow.revision,
        snapshotSlot: oldSnapRow?.slot ?? null,
        snapshotRevision: snapRev,
        attempts: attempt,
        reason: wm.reason,
      };
    }

    // 3) Evaluate same-slot existing snapshot version & integrity
    if (inspected.kind === "same_slot_unversioned_legacy") {
      return {
        status: "aborted_ambiguous_snapshot",
        slot: pubRow.slot,
        revision: pubRow.revision,
        written: false,
        observedSlot: pubRow.slot,
        observedRevision: pubRow.revision,
        snapshotSlot: inspected.slot,
        snapshotRevision: null,
        attempts: attempt,
        reason: inspected.reason,
      };
    }

    if (inspected.kind === "same_slot_valid") {
      if (inspected.revision === pubRow.revision) {
        return {
          status: "already_synced",
          slot: pubRow.slot,
          revision: pubRow.revision,
          written: false,
          observedSlot: pubRow.slot,
          observedRevision: pubRow.revision,
          snapshotSlot: inspected.slot,
          snapshotRevision: inspected.revision,
          attempts: attempt,
          reason: `snapshots(id=1) already holds verified complete V2 snapshot for (${pubRow.slot}, rev=${pubRow.revision})`,
        };
      }
      if (inspected.revision > pubRow.revision) {
        return {
          status: "snapshot_newer_than_head",
          slot: pubRow.slot,
          revision: pubRow.revision,
          written: false,
          observedSlot: pubRow.slot,
          observedRevision: pubRow.revision,
          snapshotSlot: inspected.slot,
          snapshotRevision: inspected.revision,
          attempts: attempt,
          reason: `snapshots(id=1) same-slot revision (${inspected.revision}) is newer than published_state revision (${pubRow.revision})`,
        };
      }
      // inspected.revision < pubRow.revision -> proceed to update to (S, pubRow.revision)
    }

    const head: PublishedHead = {
      slot: pubRow.slot,
      revision: pubRow.revision,
      cutoffMs: pubRow.cutoff_ms,
      generatedAt: pubRow.generated_at,
      lastCheckAt: pubRow.last_check_at,
      meta: JSON.parse(pubRow.meta_json),
    };

    const built = await computeLegacyStatusV2ForRollback(db, head);
    if (!built) {
      return {
        status: "no_published_state",
        slot: pubRow.slot,
        revision: pubRow.revision,
        written: false,
        observedSlot: pubRow.slot,
        observedRevision: pubRow.revision,
        snapshotSlot: oldSnapRow?.slot ?? null,
        snapshotRevision: null,
        attempts: attempt,
        reason: "unable to assemble V2 rollback snapshot for current head",
      };
    }
    if ("mismatchHead" in built) {
      // Published head advanced to (S, R+1) or (C, 1) mid-build -> retry on newer head
      if (attempt < maxRetries) continue;
      return {
        status: "aborted_contention",
        slot: pubRow.slot,
        revision: pubRow.revision,
        written: false,
        observedSlot: built.mismatchHead.slot,
        observedRevision: built.mismatchHead.revision,
        snapshotSlot: oldSnapRow?.slot ?? null,
        snapshotRevision: null,
        attempts: attempt,
        reason: `published_state advanced mid-build from (${pubRow.slot}, rev=${pubRow.revision}) to (${built.mismatchHead.slot}, rev=${built.mismatchHead.revision})`,
      };
    }

    const parsedBuilt = JSON.parse(built.body) as StatusResponseV2;
    const builtValid = validateCompleteV2Snapshot(parsedBuilt, {
      expectedSlot: pubRow.slot,
      expectedRevision: pubRow.revision,
      requireVersionFields: true,
    });
    if (!builtValid.ok) {
      throw new Error(`Constructed rollback snapshot failed validation: ${builtValid.reason}`);
    }

    // 4) Single conditional CAS SQL statement binding pre-read (S, R, EXPECTED_COUNT) AND exact old snapshot pre-state.
    // Covers BOTH absent->INSERT and existing->UPDATE without trusting JS pre-check alone.
    const writeRes = oldSnapRow
      ? await db
          .prepare(
            `UPDATE snapshots
             SET slot = CAST(?1 AS INTEGER), payload = ?2
             WHERE id = 1
               AND slot = CAST(?5 AS INTEGER)
               AND payload = ?6
               AND EXISTS (
                 SELECT 1 FROM published_state
                 WHERE id = 1 AND slot = CAST(?1 AS INTEGER) AND revision = CAST(?3 AS INTEGER)
               )
               AND (SELECT COUNT(*) FROM service_state) = CAST(?4 AS INTEGER)
               AND NOT EXISTS (SELECT 1 FROM service_state WHERE last_slot IS NOT CAST(?1 AS INTEGER))`,
          )
          .bind(pubRow.slot, built.body, pubRow.revision, EXPECTED_COUNT, oldSnapRow.slot, oldSnapRow.payload)
          .run()
      : await db
          .prepare(
            `INSERT INTO snapshots(id, slot, payload)
             SELECT 1, CAST(?1 AS INTEGER), ?2
             WHERE NOT EXISTS (SELECT 1 FROM snapshots WHERE id = 1)
               AND EXISTS (
                 SELECT 1 FROM published_state
                 WHERE id = 1 AND slot = CAST(?1 AS INTEGER) AND revision = CAST(?3 AS INTEGER)
               )
               AND (SELECT COUNT(*) FROM service_state) = CAST(?4 AS INTEGER)
               AND NOT EXISTS (SELECT 1 FROM service_state WHERE last_slot IS NOT CAST(?1 AS INTEGER))`,
          )
          .bind(pubRow.slot, built.body, pubRow.revision, EXPECTED_COUNT)
          .run();

    const changes = writeRes.meta?.changes ?? 0;

    // 5) Post-write verification against DB head, watermarks, and persisted (slot, revision)
    const post = await db.batch([
      db.prepare("SELECT slot, revision FROM published_state WHERE id=1"),
      db.prepare("SELECT slug, last_slot FROM service_state"),
      db.prepare("SELECT slot, payload FROM snapshots WHERE id=1"),
    ]);
    const postPub = post[0].results[0] as { slot: number; revision: number } | undefined;
    const postStates = post[1].results as ServiceStatePreRow[];
    const postSnap = post[2].results[0] as SnapshotPreRow | undefined;

    if (changes > 0) {
      const postInspected = postSnap ? inspectExistingSnapshot(postSnap, pubRow.slot) : { kind: "absent" as const };
      const verifiedPersisted =
        postInspected.kind === "same_slot_valid" &&
        postInspected.slot === pubRow.slot &&
        postInspected.revision === pubRow.revision;
      if (!verifiedPersisted) {
        return {
          status: "aborted_contention",
          slot: pubRow.slot,
          revision: pubRow.revision,
          written: false,
          observedSlot: postPub?.slot ?? null,
          observedRevision: postPub?.revision ?? null,
          snapshotSlot: postSnap?.slot ?? null,
          snapshotRevision: postInspected.kind === "same_slot_valid" ? postInspected.revision : null,
          attempts: attempt,
          reason: "post-write verification detected snapshot mutation immediately after write",
        };
      }
      return {
        status: "written",
        slot: pubRow.slot,
        revision: pubRow.revision,
        written: true,
        bytes: new TextEncoder().encode(built.body).byteLength,
        verifiedServices: EXPECTED_COUNT,
        observedSlot: postPub?.slot ?? pubRow.slot,
        observedRevision: postPub?.revision ?? pubRow.revision,
        snapshotSlot: pubRow.slot,
        snapshotRevision: pubRow.revision,
        attempts: attempt,
        reason: `wrote and verified complete V2 rollback snapshot for (${pubRow.slot}, rev=${pubRow.revision})`,
      };
    }

    // changes === 0: NEVER claim success via postSnap >= built.slot! Diagnose exact contention cause.
    if (!postPub) {
      return {
        status: "no_published_state",
        slot: null,
        revision: null,
        written: false,
        observedSlot: null,
        observedRevision: null,
        snapshotSlot: postSnap?.slot ?? null,
        snapshotRevision: null,
        attempts: attempt,
        reason: "published_state disappeared during write",
      };
    }

    const headMoved = postPub.slot !== pubRow.slot || postPub.revision !== pubRow.revision;
    if (headMoved) {
      if (attempt < maxRetries) {
        continue;
      }
      return {
        status: "aborted_contention",
        slot: pubRow.slot,
        revision: pubRow.revision,
        written: false,
        observedSlot: postPub.slot,
        observedRevision: postPub.revision,
        snapshotSlot: postSnap?.slot ?? null,
        snapshotRevision: null,
        attempts: attempt,
        reason: `CAS aborted: published_state moved from (${pubRow.slot}, rev=${pubRow.revision}) to (${postPub.slot}, rev=${postPub.revision})`,
      };
    }

    const postWm = checkServiceWatermarks(postStates, postPub.slot);
    if (!postWm.ok) {
      return {
        status: postWm.status,
        slot: postPub.slot,
        revision: postPub.revision,
        written: false,
        observedSlot: postWm.observedSlot,
        observedRevision: postPub.revision,
        snapshotSlot: postSnap?.slot ?? null,
        snapshotRevision: null,
        attempts: attempt,
        reason: `CAS aborted because ${postWm.reason}`,
      };
    }

    const postInspected = inspectExistingSnapshot(postSnap, postPub.slot);
    if (postInspected.kind === "newer_slot") {
      return {
        status: "snapshot_newer_than_head",
        slot: postPub.slot,
        revision: postPub.revision,
        written: false,
        observedSlot: postPub.slot,
        observedRevision: postPub.revision,
        snapshotSlot: postInspected.slot,
        snapshotRevision: postInspected.revision,
        attempts: attempt,
        reason: postInspected.reason,
      };
    }

    if (postInspected.kind === "same_slot_valid" && postInspected.revision === postPub.revision) {
      return {
        status: "already_synced",
        slot: postPub.slot,
        revision: postPub.revision,
        written: false,
        observedSlot: postPub.slot,
        observedRevision: postPub.revision,
        snapshotSlot: postInspected.slot,
        snapshotRevision: postInspected.revision,
        attempts: attempt,
        reason: `concurrent writer already synchronized verified complete V2 snapshot for (${postPub.slot}, rev=${postPub.revision})`,
      };
    }

    return {
      status: "aborted_contention",
      slot: pubRow.slot,
      revision: pubRow.revision,
      written: false,
      observedSlot: postPub.slot,
      observedRevision: postPub.revision,
      snapshotSlot: postSnap?.slot ?? null,
      snapshotRevision: postInspected.kind === "same_slot_valid" ? postInspected.revision : null,
      attempts: attempt,
      reason: "CAS aborted: concurrent writer modified snapshots(id=1) before commit",
    };
  }

  return {
    status: "aborted_contention",
    slot: null,
    revision: null,
    written: false,
    observedSlot: null,
    observedRevision: null,
    snapshotSlot: null,
    snapshotRevision: null,
    attempts: maxRetries,
    reason: `exhausted ${maxRetries} attempts under concurrent contention`,
  };
}
