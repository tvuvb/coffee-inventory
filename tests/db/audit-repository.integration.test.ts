import "dotenv/config";
import { randomUUID } from "node:crypto";
import { count, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type DbHandle, createDb } from "@/db/client";
import {
  AuditAlreadyLockedError,
  AuditBlockedError,
} from "@/db/repositories/errors";
import { createAuditRepository } from "@/db/repositories/audit-repository";
import {
  importBatches,
  ingestedPosLines,
  ingredients,
  inventoryLedger,
  locations,
  modifierRules,
  organizations,
  physicalCountItems,
  physicalCountSessions,
  posMenuItems,
  recipeLines,
  weeklyAuditLines,
  weeklyAudits,
} from "@/db/schema";
import { DEMO_ORG_NAME, seedDemo } from "@/db/seed";
import type { PosRow } from "@/engine/inventory-audit";
import { toMicro } from "@/engine/money";

const url = process.env.DATABASE_URL_TEST;
if (!url) throw new Error("DATABASE_URL_TEST is not set (run npm run db:test:setup)");
if (!new URL(url).pathname.endsWith("_test")) throw new Error("refusing to run integration tests on a non-test database");

const OPEN = Date.UTC(2026, 0, 5, 6);
const CLOSE = Date.UTC(2026, 0, 12, 6);
const MID = Date.UTC(2026, 0, 8, 12);

let handle: DbHandle;
let repo: ReturnType<typeof createAuditRepository>;

beforeAll(() => {
  handle = createDb(url);
  repo = createAuditRepository(handle.db);
});
afterAll(async () => {
  await handle.close();
});

interface World {
  locationId: string;
  orgId: string;
  beans: string;
  milk: string;
  oat: string;
  openingSessionId: string;
  closingSessionId: string;
}

/** Fresh org + location per test: the append-only ledger can never be cleaned between tests. */
interface WorldOptions {
  closingBeans?: number;
  beansToleranceBps?: number;
  timezone?: string;
  openAt?: number;
  closeAt?: number;
}

async function makeWorld(opts: WorldOptions = {}): Promise<World> {
  const closingBeans = opts.closingBeans ?? toMicro(1000 - 18 * 3);
  const { db } = handle;
  const [org] = await db.insert(organizations).values({ name: `t-${randomUUID()}` }).returning();
  if (!org) throw new Error("org");
  const [loc] = await db.insert(locations).values({ organizationId: org.id, name: "main", timezone: opts.timezone ?? "UTC" }).returning();
  if (!loc) throw new Error("loc");
  const mk = async (name: string, cents: number, per: number, toleranceBps = 0) => {
    const [r] = await db
      .insert(ingredients)
      .values({ organizationId: org.id, name, baseUnit: "g", costCents: cents, costPerMicroUnits: toMicro(per), toleranceBps })
      .returning();
    if (!r) throw new Error("ing");
    return r.id;
  };
  const beans = await mk("beans", 2400, 1000, opts.beansToleranceBps ?? 500); // $24/kg
  const milk = await mk("milk", 120, 1000);
  const oat = await mk("oat", 400, 1000);
  const [latte] = await db.insert(posMenuItems).values({ organizationId: org.id, sku: "LATTE", name: "Latte" }).returning();
  if (!latte) throw new Error("latte");
  await db.insert(recipeLines).values([
    { menuItemId: latte.id, ingredientId: beans, qtyMicro: toMicro(18) },
    { menuItemId: latte.id, ingredientId: milk, qtyMicro: toMicro(240) },
  ]);
  await db.insert(modifierRules).values({
    organizationId: org.id, modifierSku: "OAT", action: "REPLACE", ingredientId: oat, replacesIngredientId: milk, qtyMicro: toMicro(240),
  });
  const session = async (at: number, counts: [string, number][]) => {
    const [s] = await db.insert(physicalCountSessions).values({ locationId: loc.id, submittedAt: new Date(at), status: "closed" }).returning();
    if (!s) throw new Error("session");
    await db.insert(physicalCountItems).values(counts.map(([ingredientId, countedMicro]) => ({ sessionId: s.id, ingredientId, countedMicro })));
    return s.id;
  };
  const openingSessionId = await session(opts.openAt ?? OPEN, [[beans, toMicro(1000)], [milk, toMicro(10000)], [oat, toMicro(5000)]]);
  const closingSessionId = await session(opts.closeAt ?? CLOSE, [[beans, closingBeans], [milk, toMicro(10000 - 240 * 2)], [oat, toMicro(5000 - 240)]]);
  return { locationId: loc.id, orgId: org.id, beans, milk, oat, openingSessionId, closingSessionId };
}

const line = (id: string, sku: string, soldAt = MID, quantity = 1, modifierSkus: string[] = []): PosRow => ({
  externalLineId: id, soldAt, sku, quantity, modifierSkus,
});

async function ledgerCount(locationId: string): Promise<number> {
  const [r] = await handle.db.select({ n: count() }).from(inventoryLedger).where(eq(inventoryLedger.locationId, locationId));
  return r?.n ?? 0;
}

/** Drizzle wraps driver errors in "Failed query"; the Postgres message is on `cause`. */
async function pgMessage(p: PromiseLike<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return e instanceof Error && e.cause instanceof Error ? e.cause.message : String(e);
  }
  throw new Error("expected the statement to be rejected");
}

describe("append-only ledger trigger", () => {
  it("rejects UPDATE and DELETE", async () => {
    const w = await makeWorld();
    await repo.persistPosBatch(w.locationId, { fileHash: "h", rows: [line("1", "LATTE")] });
    const [row] = await handle.db.select().from(inventoryLedger).where(eq(inventoryLedger.locationId, w.locationId));
    if (!row) throw new Error("expected ledger row");
    expect(await pgMessage(handle.db.update(inventoryLedger).set({ deltaMicro: -1 }).where(eq(inventoryLedger.id, row.id)))).toMatch(/append-only/);
    expect(await pgMessage(handle.db.delete(inventoryLedger).where(eq(inventoryLedger.id, row.id)))).toMatch(/append-only/);
  });
});

describe("persistPosBatch", () => {
  it("rejects a duplicate file_hash with no partial writes", async () => {
    const w = await makeWorld();
    const first = await repo.persistPosBatch(w.locationId, { fileHash: "same", rows: [line("a", "LATTE")] });
    expect(first.status).toBe("processed");
    const before = await ledgerCount(w.locationId);
    const second = await repo.persistPosBatch(w.locationId, { fileHash: "same", rows: [line("b", "LATTE"), line("c", "LATTE")] });
    expect(second).toEqual({ status: "rejected_duplicate_file", fileHash: "same" });
    expect(await ledgerCount(w.locationId)).toBe(before);
    const lines = await handle.db.select().from(ingestedPosLines).where(eq(ingestedPosLines.locationId, w.locationId));
    expect(lines.map((l) => l.externalLineId)).toEqual(["a"]);
    const batches = await handle.db.select().from(importBatches).where(eq(importBatches.locationId, w.locationId));
    expect(batches).toHaveLength(1);
  });

  it("rolls back everything when a batch fails mid-way", async () => {
    const w = await makeWorld();
    // quantity overflows the int column -> the line insert fails after the batch row was inserted
    await expect(
      repo.persistPosBatch(w.locationId, { fileHash: "boom", rows: [line("x", "LATTE", MID, 2_147_483_648)] }),
    ).rejects.toThrow();
    const batches = await handle.db.select().from(importBatches).where(eq(importBatches.locationId, w.locationId));
    expect(batches).toHaveLength(0);
    expect(await ledgerCount(w.locationId)).toBe(0);
  });

  it("skips overlapping external_line_ids across exports without double depletion", async () => {
    const w = await makeWorld();
    await repo.persistPosBatch(w.locationId, { fileHash: "f1", rows: [line("1", "LATTE"), line("2", "LATTE")] });
    const r = await repo.persistPosBatch(w.locationId, { fileHash: "f2", rows: [line("2", "LATTE"), line("3", "LATTE")] });
    expect(r).toMatchObject({ status: "processed", applied: 1, duplicates: 1 });
    expect(await ledgerCount(w.locationId)).toBe(6); // 3 lines x (beans, milk)
    const rows = await handle.db.select().from(inventoryLedger).where(eq(inventoryLedger.locationId, w.locationId));
    const beans = rows.filter((x) => x.ingredientId === w.beans).reduce((s, x) => s + x.deltaMicro, 0);
    expect(beans).toBe(-toMicro(54));
    expect(rows.every((x) => x.entryType === "SALE_DEPLETION" && x.costCents > 0)).toBe(true);
  });
});

describe("quarantine, replay, and audit lock", () => {
  it("blocks lock while a seasonal SKU is unmapped; replay + redraft then locks atomically", async () => {
    const w = await makeWorld();
    await repo.persistPosBatch(w.locationId, {
      fileHash: "wk", rows: [line("1", "LATTE"), line("2", "LATTE"), line("3", "LATTE", MID, 1, ["OAT"]), line("4", "PUMPKIN")],
    });
    const q = await handle.db.select().from(ingestedPosLines).where(eq(ingestedPosLines.locationId, w.locationId));
    const pumpkin = q.find((l) => l.externalLineId === "4");
    expect(pumpkin).toMatchObject({ isQuarantined: true });
    // quarantined line wrote zero ledger rows
    expect((await handle.db.select().from(inventoryLedger).where(eq(inventoryLedger.posLineId, pumpkin?.id ?? randomUUID())))).toHaveLength(0);

    const draft = await repo.createDraftWeeklyAudit(w.locationId, w.openingSessionId, w.closingSessionId);
    expect(draft.status).toBe("BLOCKED_UNMAPPED");
    await expect(repo.commitWeeklyAuditLock(w.locationId, draft.auditId, randomUUID())).rejects.toBeInstanceOf(AuditBlockedError);

    // Map the seasonal SKU (1 pumpkin latte = 18 g beans), replay, redraft.
    const [item] = await handle.db.insert(posMenuItems).values({ organizationId: w.orgId, sku: "PUMPKIN", name: "Pumpkin Latte" }).returning();
    if (!item) throw new Error("item");
    await handle.db.insert(recipeLines).values({ menuItemId: item.id, ingredientId: w.beans, qtyMicro: toMicro(18) });
    expect(await repo.replayQuarantinedLines(w.locationId, "PUMPKIN")).toEqual({ replayed: 1, stillQuarantined: 0 });
    expect(await repo.replayQuarantinedLines(w.locationId, "PUMPKIN")).toEqual({ replayed: 0, stillQuarantined: 0 }); // idempotent

    const redraft = await repo.createDraftWeeklyAudit(w.locationId, w.openingSessionId, w.closingSessionId);
    expect(redraft.auditId).toBe(draft.auditId);
    expect(redraft.status).toBe("DRAFT");
    // beans used: 4 x 18 g = 72 g; counted 1000-54 = 946 g -> expected 928 g, variance +18 g = +$0.43 (rounded)
    const beansLine = redraft.result.lines.find((l) => l.ingredientId === w.beans);
    expect(beansLine?.theoreticalUsageMicro).toBe(toMicro(72));
    expect(beansLine?.varianceMicro).toBe(toMicro(18));

    const before = await ledgerCount(w.locationId);
    const locked = await repo.commitWeeklyAuditLock(w.locationId, draft.auditId, randomUUID());
    expect(locked.adjustments).toBeGreaterThan(0);
    const rows = await handle.db.select().from(inventoryLedger).where(eq(inventoryLedger.locationId, w.locationId));
    expect(rows).toHaveLength(before + locked.adjustments);
    const adj = rows.filter((r) => r.entryType === "AUDIT_ADJUSTMENT");
    expect(adj.every((r) => r.auditId === draft.auditId)).toBe(true);
    // Book balance after adjustment equals the physical closing count (beans: 946 g).
    const book = rows.filter((r) => r.ingredientId === w.beans).reduce((s, r) => s + r.deltaMicro, toMicro(1000));
    expect(book).toBe(toMicro(946));
    const [audit] = await handle.db.select().from(weeklyAudits).where(eq(weeklyAudits.id, draft.auditId));
    expect(audit?.status).toBe("LOCKED");
    expect(audit?.lockedAt).toBeInstanceOf(Date);
    expect(audit?.lockedByUserId).not.toBeNull();
  });

  it("rejects locking twice and refuses to re-draft a locked week", async () => {
    const w = await makeWorld();
    await repo.persistPosBatch(w.locationId, { fileHash: "wk", rows: [line("1", "LATTE"), line("2", "LATTE"), line("3", "LATTE")] });
    const draft = await repo.createDraftWeeklyAudit(w.locationId, w.openingSessionId, w.closingSessionId);
    expect(draft.status).toBe("DRAFT");
    await repo.commitWeeklyAuditLock(w.locationId, draft.auditId, randomUUID());
    const before = await ledgerCount(w.locationId);
    await expect(repo.commitWeeklyAuditLock(w.locationId, draft.auditId, randomUUID())).rejects.toBeInstanceOf(AuditAlreadyLockedError);
    await expect(repo.createDraftWeeklyAudit(w.locationId, w.openingSessionId, w.closingSessionId)).rejects.toBeInstanceOf(AuditAlreadyLockedError);
    expect(await ledgerCount(w.locationId)).toBe(before);
  });

  it("is tenant scoped: another location cannot lock this audit", async () => {
    const a = await makeWorld();
    const b = await makeWorld();
    const draft = await repo.createDraftWeeklyAudit(a.locationId, a.openingSessionId, a.closingSessionId);
    await expect(repo.commitWeeklyAuditLock(b.locationId, draft.auditId, randomUUID())).rejects.toThrow(/not found/);
  });
});

describe("delivery cutoffs", () => {
  it("includes INVOICE_RECEIPT inside [opening, closing) and excludes at/after closing", async () => {
    const w = await makeWorld({ closingBeans: toMicro(1000 + 300) });
    const receipt = (grams: number, at: number) => ({
      locationId: w.locationId, ingredientId: w.beans, entryType: "INVOICE_RECEIPT" as const,
      deltaMicro: toMicro(grams), occurredAt: new Date(at), costCents: 2400, costPerMicroUnits: toMicro(1000),
    });
    await handle.db.insert(inventoryLedger).values([
      receipt(300, MID), // in window
      receipt(500, CLOSE), // at closing instant: next week
      receipt(700, CLOSE + 1000), // after
      receipt(900, OPEN - 1), // before opening
    ]);
    const draft = await repo.createDraftWeeklyAudit(w.locationId, w.openingSessionId, w.closingSessionId);
    const l = draft.result.lines.find((x) => x.ingredientId === w.beans);
    expect(l?.deliveriesMicro).toBe(toMicro(300));
    expect(l?.varianceMicro).toBe(0);
  });
});

describe("tolerance flagging", () => {
  // Beans 2500 bps (25%) with 4 lattes (72 g usage) -> threshold exactly 18 g. Oat: zero usage.
  async function statuses(closingBeansGrams: number) {
    const w = await makeWorld({ closingBeans: toMicro(closingBeansGrams), beansToleranceBps: 2500 });
    await repo.persistPosBatch(w.locationId, {
      fileHash: "t", rows: [line("1", "LATTE"), line("2", "LATTE"), line("3", "LATTE"), line("4", "LATTE")],
    });
    const draft = await repo.createDraftWeeklyAudit(w.locationId, w.openingSessionId, w.closingSessionId);
    const rows = await handle.db.select().from(weeklyAuditLines).where(eq(weeklyAuditLines.auditId, draft.auditId));
    const by = (id: string) => rows.find((r) => r.ingredientId === id);
    return { beans: by(w.beans), oat: by(w.oat), milk: by(w.milk) };
  }
  // expected closing beans = 1000 - 72 = 928 g
  it("persists WITHIN_TOLERANCE inside the tolerance", async () => {
    const r = await statuses(928 - 17);
    expect(r.beans).toMatchObject({ varianceMicro: -toMicro(17), status: "WITHIN_TOLERANCE" });
  });
  it("persists WITHIN_TOLERANCE exactly on the boundary (both signs)", async () => {
    expect((await statuses(928 - 18)).beans).toMatchObject({ varianceMicro: -toMicro(18), status: "WITHIN_TOLERANCE" });
    expect((await statuses(928 + 18)).beans).toMatchObject({ varianceMicro: toMicro(18), status: "WITHIN_TOLERANCE" });
  });
  it("persists FLAGGED beyond the tolerance", async () => {
    expect((await statuses(928 - 19)).beans).toMatchObject({ varianceMicro: -toMicro(19), status: "FLAGGED" });
    expect((await statuses(928 + 19)).beans).toMatchObject({ status: "FLAGGED" });
  });
  it("persists FLAGGED for zero theoretical usage with non-zero variance", async () => {
    // makeWorld's closing count has oat at 4760 vs opening 5000 and no oat sales
    const r = await statuses(928);
    expect(r.oat).toMatchObject({ theoreticalUsageMicro: 0, status: "FLAGGED" });
    expect(r.oat?.varianceMicro).not.toBe(0);
  });
});

describe("timezone-aware week_start", () => {
  it("keeps a Sunday 9 PM America/Chicago opening count on Sunday's date", async () => {
    const openAt = Date.UTC(2026, 0, 12, 3); // 2026-01-12T03:00:00Z = Sun 2026-01-11 21:00 CST
    const w = await makeWorld({ timezone: "America/Chicago", openAt, closeAt: openAt + 7 * 86_400_000 });
    const draft = await repo.createDraftWeeklyAudit(w.locationId, w.openingSessionId, w.closingSessionId);
    const [audit] = await handle.db.select().from(weeklyAudits).where(eq(weeklyAudits.id, draft.auditId));
    expect(audit?.weekStart).toBe("2026-01-11");
  });
  it("uses the UTC date for a UTC location", async () => {
    const openAt = Date.UTC(2026, 0, 12, 3);
    const w = await makeWorld({ timezone: "UTC", openAt, closeAt: openAt + 7 * 86_400_000 });
    const draft = await repo.createDraftWeeklyAudit(w.locationId, w.openingSessionId, w.closingSessionId);
    const [audit] = await handle.db.select().from(weeklyAudits).where(eq(weeklyAudits.id, draft.auditId));
    expect(audit?.weekStart).toBe("2026-01-12");
  });
});

describe("seed", () => {
  it("is idempotent", async () => {
    const before = await handle.db.select().from(organizations).where(eq(organizations.name, DEMO_ORG_NAME));
    await seedDemo(handle.db);
    const second = await seedDemo(handle.db);
    expect(second.seeded).toBe(false);
    const after = await handle.db.select().from(organizations).where(eq(organizations.name, DEMO_ORG_NAME));
    expect(after).toHaveLength(1);
    expect(before.length === 0 || before.length === 1).toBe(true);
  });
});
