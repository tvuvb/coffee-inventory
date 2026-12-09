import { and, asc, eq, gte, inArray, lt, sql } from "drizzle-orm";
import {
  type AuditResult,
  type IngredientCost,
  type LedgerEntry,
  type PosRow,
  computeWeeklyAudit,
  depleteLine,
  ingestPosBatch,
} from "@/engine/inventory-audit";
import { localDateString } from "@/engine/dates";
import type { Db } from "../client";
import {
  importBatches,
  ingestedPosLines,
  inventoryLedger,
  physicalCountItems,
  physicalCountSessions,
  weeklyAuditLines,
  weeklyAudits,
} from "../schema";
import { type Executor, type Tx, loadCatalog, loadCosts, loadLocation, organizationIdOf } from "./catalog";
import {
  AuditAlreadyLockedError,
  AuditBlockedError,
  InvalidAuditWindowError,
  NotFoundError,
  StaleAuditError,
} from "./errors";

export interface BatchInput {
  fileHash: string;
  fileName?: string;
  templateId?: string;
  rows: readonly PosRow[];
}
export type PersistBatchResult =
  | { status: "rejected_duplicate_file"; fileHash: string }
  | { status: "processed"; batchId: string; applied: number; quarantined: number; duplicates: number; ledgerRows: number };

export interface ReplayResult {
  replayed: number;
  stillQuarantined: number;
}

type LedgerInsert = typeof inventoryLedger.$inferInsert;

function costOf(costs: ReadonlyMap<string, IngredientCost>, ingredientId: string): IngredientCost {
  const c = costs.get(ingredientId);
  if (!c) throw new NotFoundError(`ingredient ${ingredientId}`);
  return c;
}

interface Window {
  openingId: string;
  closingId: string;
  openingAt: Date;
  closingAt: Date;
}

async function loadWindow(x: Executor, locationId: string, openingId: string, closingId: string): Promise<Window> {
  if (openingId === closingId) throw new InvalidAuditWindowError("opening and closing sessions must differ");
  const rows = await x
    .select()
    .from(physicalCountSessions)
    .where(and(eq(physicalCountSessions.locationId, locationId), inArray(physicalCountSessions.id, [openingId, closingId])));
  const opening = rows.find((r) => r.id === openingId);
  const closing = rows.find((r) => r.id === closingId);
  if (!opening) throw new NotFoundError(`count session ${openingId}`);
  if (!closing) throw new NotFoundError(`count session ${closingId}`);
  if (closing.submittedAt.getTime() <= opening.submittedAt.getTime()) {
    throw new InvalidAuditWindowError("closing count must be submitted after the opening count");
  }
  return { openingId, closingId, openingAt: opening.submittedAt, closingAt: closing.submittedAt };
}

async function loadCounts(x: Executor, sessionId: string): Promise<Map<string, number>> {
  const rows = await x.select().from(physicalCountItems).where(eq(physicalCountItems.sessionId, sessionId));
  return new Map(rows.map((r) => [r.ingredientId, r.countedMicro]));
}

async function countQuarantinedInWindow(x: Executor, locationId: string, w: Window): Promise<number> {
  const [row] = await x
    .select({ n: sql<number>`count(*)::int` })
    .from(ingestedPosLines)
    .where(
      and(
        eq(ingestedPosLines.locationId, locationId),
        eq(ingestedPosLines.isQuarantined, true),
        gte(ingestedPosLines.soldAt, w.openingAt),
        lt(ingestedPosLines.soldAt, w.closingAt),
      ),
    );
  return row?.n ?? 0;
}

/** Computes the audit from the ledger strictly within [opening.submittedAt, closing.submittedAt). */
async function computeForWindow(x: Executor, locationId: string, organizationId: string, w: Window): Promise<AuditResult> {
  const rows = await x
    .select()
    .from(inventoryLedger)
    .where(
      and(
        eq(inventoryLedger.locationId, locationId),
        gte(inventoryLedger.occurredAt, w.openingAt),
        lt(inventoryLedger.occurredAt, w.closingAt),
      ),
    );
  const ledger: LedgerEntry[] = rows.map((r) => ({
    ingredientId: r.ingredientId,
    entryType: r.entryType,
    deltaMicro: r.deltaMicro,
    occurredAt: r.occurredAt.getTime(),
  }));
  return computeWeeklyAudit({
    opening: { countedAt: w.openingAt.getTime(), counts: await loadCounts(x, w.openingId) },
    closing: { countedAt: w.closingAt.getTime(), counts: await loadCounts(x, w.closingId) },
    ledger,
    costs: await loadCosts(x, organizationId),
  });
}

async function insertDepletion(
  tx: Tx,
  locationId: string,
  posLineId: string,
  soldAt: Date,
  usage: ReadonlyMap<string, number>,
  costs: ReadonlyMap<string, IngredientCost>,
): Promise<number> {
  const values: LedgerInsert[] = [];
  for (const [ingredientId, qty] of usage) {
    if (qty === 0) continue;
    const c = costOf(costs, ingredientId);
    values.push({
      locationId,
      ingredientId,
      entryType: "SALE_DEPLETION",
      deltaMicro: -qty,
      occurredAt: soldAt,
      posLineId,
      costCents: c.costCents,
      costPerMicroUnits: c.costPerMicroUnits,
    });
  }
  if (values.length === 0) return 0;
  const inserted = await tx.insert(inventoryLedger).values(values).onConflictDoNothing().returning({ id: inventoryLedger.id });
  return inserted.length;
}

export function createAuditRepository(db: Db) {
  async function persistPosBatch(locationId: string, input: BatchInput): Promise<PersistBatchResult> {
    return db.transaction(async (tx) => {
      const organizationId = await organizationIdOf(tx, locationId);
      const [batch] = await tx
        .insert(importBatches)
        .values({ locationId, templateId: input.templateId ?? null, fileHash: input.fileHash, fileName: input.fileName ?? null })
        .onConflictDoNothing()
        .returning({ id: importBatches.id });
      // Duplicate file: nothing has been written in this transaction.
      if (!batch) return { status: "rejected_duplicate_file", fileHash: input.fileHash } as const;

      const ids = input.rows.map((r) => r.externalLineId);
      const existing =
        ids.length === 0
          ? []
          : await tx
              .select({ id: ingestedPosLines.externalLineId })
              .from(ingestedPosLines)
              .where(and(eq(ingestedPosLines.locationId, locationId), inArray(ingestedPosLines.externalLineId, ids)));

      const catalog = await loadCatalog(tx, organizationId);
      const costs = await loadCosts(tx, organizationId);
      const res = ingestPosBatch(
        { fileHash: input.fileHash, rows: input.rows },
        { fileHashes: new Set(), externalLineIds: new Set(existing.map((e) => e.id)) },
        catalog,
      );
      if (res.status !== "processed") throw new Error("unreachable: file hash pre-checked by insert");

      const lineIdByExternal = new Map<string, string>();
      const toInsert = [
        ...res.applied.map((r) => ({ row: r, reason: null as string | null })),
        ...res.quarantined.map((q) => ({ row: q.row, reason: `${q.reason}: ${q.detail}` })),
      ];
      let raceDuplicates = 0;
      if (toInsert.length > 0) {
        const inserted = await tx
          .insert(ingestedPosLines)
          .values(
            toInsert.map(({ row, reason }) => ({
              batchId: batch.id,
              locationId,
              externalLineId: row.externalLineId,
              soldAt: new Date(row.soldAt),
              sku: row.sku,
              quantity: row.quantity,
              modifierSkus: [...row.modifierSkus],
              isQuarantined: reason !== null,
              quarantineReason: reason,
            })),
          )
          .onConflictDoNothing()
          .returning({ id: ingestedPosLines.id, ext: ingestedPosLines.externalLineId });
        for (const i of inserted) lineIdByExternal.set(i.ext, i.id);
        raceDuplicates = toInsert.length - inserted.length;
      }

      // Ledger rows only for applied lines this transaction actually inserted.
      const byLine = new Map<string, Map<string, number>>();
      for (const e of res.ledger) {
        if (e.externalLineId === undefined) continue;
        const m = byLine.get(e.externalLineId) ?? new Map<string, number>();
        m.set(e.ingredientId, (m.get(e.ingredientId) ?? 0) - e.deltaMicro);
        byLine.set(e.externalLineId, m);
      }
      let ledgerRows = 0;
      for (const row of res.applied) {
        const lineId = lineIdByExternal.get(row.externalLineId);
        const usage = byLine.get(row.externalLineId);
        if (lineId === undefined || usage === undefined) continue;
        ledgerRows += await insertDepletion(tx, locationId, lineId, new Date(row.soldAt), usage, costs);
      }

      await tx.update(importBatches).set({ rowCount: lineIdByExternal.size }).where(eq(importBatches.id, batch.id));
      return {
        status: "processed",
        batchId: batch.id,
        applied: res.applied.length,
        quarantined: res.quarantined.length,
        duplicates: res.duplicateLineIds.length + raceDuplicates,
        ledgerRows,
      } as const;
    });
  }

  async function replayQuarantinedLines(locationId: string, posSkuOrModifier: string): Promise<ReplayResult> {
    return db.transaction(async (tx) => {
      const organizationId = await organizationIdOf(tx, locationId);
      const lines = await tx
        .select()
        .from(ingestedPosLines)
        .where(
          and(
            eq(ingestedPosLines.locationId, locationId),
            eq(ingestedPosLines.isQuarantined, true),
            sql`(${ingestedPosLines.sku} = ${posSkuOrModifier} OR ${ingestedPosLines.modifierSkus} @> ${JSON.stringify([posSkuOrModifier])}::jsonb)`,
          ),
        )
        .orderBy(asc(ingestedPosLines.soldAt), asc(ingestedPosLines.externalLineId))
        .for("update");
      const catalog = await loadCatalog(tx, organizationId);
      const costs = await loadCosts(tx, organizationId);
      let replayed = 0;
      let stillQuarantined = 0;
      for (const line of lines) {
        const res = depleteLine({ sku: line.sku, quantity: line.quantity, modifierSkus: line.modifierSkus }, catalog);
        if (!res.ok) {
          stillQuarantined++;
          await tx
            .update(ingestedPosLines)
            .set({ quarantineReason: `${res.reason}: ${res.detail}` })
            .where(and(eq(ingestedPosLines.id, line.id), eq(ingestedPosLines.locationId, locationId)));
          continue;
        }
        await insertDepletion(tx, locationId, line.id, line.soldAt, res.usage, costs);
        await tx
          .update(ingestedPosLines)
          .set({ isQuarantined: false, quarantineReason: null })
          .where(and(eq(ingestedPosLines.id, line.id), eq(ingestedPosLines.locationId, locationId)));
        replayed++;
      }
      return { replayed, stillQuarantined };
    });
  }

  async function createDraftWeeklyAudit(locationId: string, openingSessionId: string, closingSessionId: string) {
    return db.transaction(async (tx) => {
      const { organizationId, timezone } = await loadLocation(tx, locationId);
      const w = await loadWindow(tx, locationId, openingSessionId, closingSessionId);
      // Calendar date of the opening count in the location's own timezone (not UTC).
      const weekStart = localDateString(w.openingAt, timezone);

      // Serialize concurrent drafts for the same week.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${locationId + ":" + weekStart}))`);
      const [existing] = await tx
        .select()
        .from(weeklyAudits)
        .where(and(eq(weeklyAudits.locationId, locationId), eq(weeklyAudits.weekStart, weekStart)))
        .for("update");
      if (existing?.status === "LOCKED") throw new AuditAlreadyLockedError(existing.id);

      const unresolved = await countQuarantinedInWindow(tx, locationId, w);
      const result = await computeForWindow(tx, locationId, organizationId, w);
      const status = unresolved > 0 ? ("BLOCKED_UNMAPPED" as const) : ("DRAFT" as const);

      let auditId: string;
      if (existing) {
        auditId = existing.id;
        await tx
          .update(weeklyAudits)
          .set({
            openingCountSessionId: openingSessionId,
            closingCountSessionId: closingSessionId,
            status,
            totalVarianceCents: result.totalVarianceCents,
          })
          .where(and(eq(weeklyAudits.id, auditId), eq(weeklyAudits.locationId, locationId)));
        await tx.delete(weeklyAuditLines).where(eq(weeklyAuditLines.auditId, auditId));
      } else {
        const [created] = await tx
          .insert(weeklyAudits)
          .values({
            locationId,
            weekStart,
            openingCountSessionId: openingSessionId,
            closingCountSessionId: closingSessionId,
            status,
            totalVarianceCents: result.totalVarianceCents,
          })
          .returning({ id: weeklyAudits.id });
        if (!created) throw new Error("failed to create audit");
        auditId = created.id;
      }
      if (result.lines.length > 0) {
        await tx.insert(weeklyAuditLines).values(
          result.lines.map((l) => ({
            auditId,
            ingredientId: l.ingredientId,
            openingMicro: l.openingMicro,
            deliveriesMicro: l.deliveriesMicro,
            theoreticalUsageMicro: l.theoreticalUsageMicro,
            expectedClosingMicro: l.expectedClosingMicro,
            actualClosingMicro: l.actualClosingMicro,
            varianceMicro: l.varianceMicro,
            varianceCents: l.varianceCents,
            status: l.status,
            rank: l.rank,
          })),
        );
      }
      return { auditId, status, unresolvedQuarantinedLines: unresolved, result };
    });
  }

  async function commitWeeklyAuditLock(locationId: string, auditId: string, lockedByUserId: string) {
    return db.transaction(async (tx) => {
      const organizationId = await organizationIdOf(tx, locationId);
      const [audit] = await tx
        .select()
        .from(weeklyAudits)
        .where(and(eq(weeklyAudits.id, auditId), eq(weeklyAudits.locationId, locationId)))
        .for("update");
      if (!audit) throw new NotFoundError(`audit ${auditId}`);
      if (audit.status === "LOCKED") throw new AuditAlreadyLockedError(auditId);

      const w = await loadWindow(tx, locationId, audit.openingCountSessionId, audit.closingCountSessionId);
      const unresolved = await countQuarantinedInWindow(tx, locationId, w);
      // Blocked either by recorded status or by lines quarantined since the draft; re-draft after replay.
      if (audit.status === "BLOCKED_UNMAPPED" || unresolved > 0) throw new AuditBlockedError(auditId, unresolved);

      // Recompute and make sure it still matches what the reviewer saw.
      const result = await computeForWindow(tx, locationId, organizationId, w);
      const stored = await tx.select().from(weeklyAuditLines).where(eq(weeklyAuditLines.auditId, auditId));
      const storedByIng = new Map(stored.map((l) => [l.ingredientId, l.varianceMicro]));
      const same =
        stored.length === result.lines.length && result.lines.every((l) => storedByIng.get(l.ingredientId) === l.varianceMicro);
      if (!same) throw new StaleAuditError(auditId);

      const costs = await loadCosts(tx, organizationId);
      const adjustments: LedgerInsert[] = result.lines
        .filter((l) => l.varianceMicro !== 0)
        .map((l) => {
          const c = costOf(costs, l.ingredientId);
          return {
            locationId,
            ingredientId: l.ingredientId,
            entryType: "AUDIT_ADJUSTMENT" as const,
            deltaMicro: l.varianceMicro, // actual - expected: brings book balance to the physical count
            occurredAt: w.closingAt,
            auditId,
            countSessionId: w.closingId,
            costCents: c.costCents,
            costPerMicroUnits: c.costPerMicroUnits,
            note: "weekly audit reconciliation",
          };
        });
      if (adjustments.length > 0) await tx.insert(inventoryLedger).values(adjustments);

      const lockedAt = new Date();
      await tx
        .update(weeklyAudits)
        .set({ status: "LOCKED", lockedAt, lockedByUserId })
        .where(and(eq(weeklyAudits.id, auditId), eq(weeklyAudits.locationId, locationId)));
      return { auditId, adjustments: adjustments.length, totalVarianceCents: result.totalVarianceCents };
    });
  }

  return { persistPosBatch, replayQuarantinedLines, createDraftWeeklyAudit, commitWeeklyAuditLock };
}

export type AuditRepository = ReturnType<typeof createAuditRepository>;
