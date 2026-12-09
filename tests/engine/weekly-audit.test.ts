import { describe, expect, it } from "vitest";
import {
  type Catalog,
  type IngredientCost,
  type LedgerEntry,
  type PosRow,
  depleteLine,
  ingestPosBatch,
  computeWeeklyAudit,
} from "@/engine/inventory-audit";
import { mulDivRound, toMicro } from "@/engine/money";

const MILK = "milk";
const OAT = "oat";
const BEANS = "beans";
const SYRUP = "syrup";

const catalog: Catalog = {
  recipes: new Map([
    ["LATTE", [{ ingredientId: BEANS, qtyMicro: toMicro(18) }, { ingredientId: MILK, qtyMicro: toMicro(240) }]],
    ["DRIP", [{ ingredientId: BEANS, qtyMicro: toMicro(15) }]],
  ]),
  modifiers: new Map([
    ["OAT", [{ action: "REPLACE", ingredientId: OAT, replacesIngredientId: MILK, qtyMicro: toMicro(200) }]],
    ["VANILLA", [{ action: "ADD", ingredientId: SYRUP, qtyMicro: toMicro(15) }]],
  ]),
};
const emptyState = { fileHashes: new Set<string>(), externalLineIds: new Set<string>() };
const row = (id: string, sku: string, quantity = 1, modifierSkus: string[] = [], soldAt = 1000): PosRow => ({
  externalLineId: id, soldAt, sku, quantity, modifierSkus,
});

describe("money", () => {
  it("rounds half away from zero with integers", () => {
    expect(mulDivRound(1, 1, 2)).toBe(1);
    expect(mulDivRound(-1, 1, 2)).toBe(-1);
    expect(mulDivRound(1, 1, 3)).toBe(0);
    expect(mulDivRound(-7, 1, 3)).toBe(-2);
    expect(mulDivRound(7, -1, 3)).toBe(-2);
  });
  it("does not lose precision where float multiplication would", () => {
    expect(mulDivRound(9_007_199_254, 1_000_000, 1_000_000)).toBe(9_007_199_254);
  });
  it("rejects non-integers and division by zero", () => {
    expect(() => mulDivRound(1.5, 1, 1)).toThrow();
    expect(() => mulDivRound(1, 1, 0)).toThrow();
  });
});

describe("modifier depletion", () => {
  it("base recipe scales by quantity", () => {
    const r = depleteLine(row("1", "LATTE", 2), catalog);
    expect(r).toEqual({ ok: true, usage: new Map([[BEANS, toMicro(36)], [MILK, toMicro(480)]]) });
  });
  it("REPLACE removes the replaced ingredient and adds the replacement", () => {
    const r = depleteLine(row("1", "LATTE", 2, ["OAT"]), catalog);
    expect(r).toEqual({ ok: true, usage: new Map([[BEANS, toMicro(36)], [OAT, toMicro(400)]]) });
  });
  it("ADD keeps the recipe and adds extra", () => {
    const r = depleteLine(row("1", "LATTE", 1, ["VANILLA"]), catalog);
    expect(r).toEqual({
      ok: true,
      usage: new Map([[BEANS, toMicro(18)], [MILK, toMicro(240)], [SYRUP, toMicro(15)]]),
    });
  });
  it("REPLACE + ADD combine regardless of modifier order", () => {
    const a = depleteLine(row("1", "LATTE", 1, ["VANILLA", "OAT"]), catalog);
    const b = depleteLine(row("1", "LATTE", 1, ["OAT", "VANILLA"]), catalog);
    expect(a).toEqual(b);
    expect(a.ok && a.usage.get(MILK)).toBeFalsy();
  });
  it("REPLACE on a recipe lacking the replaced ingredient only adds", () => {
    const r = depleteLine(row("1", "DRIP", 1, ["OAT"]), catalog);
    expect(r).toEqual({ ok: true, usage: new Map([[BEANS, toMicro(15)], [OAT, toMicro(200)]]) });
  });
});

describe("ingestion", () => {
  it("rejects a duplicate file hash", () => {
    const state = { ...emptyState, fileHashes: new Set(["abc"]) };
    expect(ingestPosBatch({ fileHash: "abc", rows: [row("1", "DRIP")] }, state, catalog)).toEqual({
      status: "rejected_duplicate_file", fileHash: "abc",
    });
  });
  it("skips already-seen and in-file duplicate line ids without double depletion", () => {
    const state = { ...emptyState, externalLineIds: new Set(["old"]) };
    const res = ingestPosBatch(
      { fileHash: "h", rows: [row("old", "DRIP"), row("n1", "DRIP"), row("n1", "DRIP")] },
      state, catalog,
    );
    if (res.status !== "processed") throw new Error("expected processed");
    expect(res.duplicateLineIds).toEqual(["old", "n1"]);
    expect(res.applied).toHaveLength(1);
    expect(res.ledger).toEqual([
      { ingredientId: BEANS, entryType: "SALE_DEPLETION", deltaMicro: -toMicro(15), occurredAt: 1000, externalLineId: "n1" },
    ]);
  });
  it("quarantines unmapped SKUs/modifiers and bad quantities with no ledger impact", () => {
    const res = ingestPosBatch(
      { fileHash: "h", rows: [row("1", "MYSTERY"), row("2", "DRIP", 1, ["NOPE"]), row("3", "DRIP", 0), row("4", "DRIP", 1.5), row("5", "DRIP")] },
      emptyState, catalog,
    );
    if (res.status !== "processed") throw new Error("expected processed");
    expect(res.quarantined.map((q) => [q.row.externalLineId, q.reason])).toEqual([
      ["1", "unmapped_sku"], ["2", "unmapped_modifier"], ["3", "invalid_quantity"], ["4", "invalid_quantity"],
    ]);
    expect(res.applied.map((r) => r.externalLineId)).toEqual(["5"]);
    expect(res.ledger).toHaveLength(1);
  });
});

describe("weekly TvA audit", () => {
  const costs = new Map<string, IngredientCost>([
    [BEANS, { costCents: 2400, costPerMicroUnits: toMicro(1000) }], // $24/kg
    [MILK, { costCents: 120, costPerMicroUnits: toMicro(1000) }],   // $1.20/L
    [OAT, { costCents: 400, costPerMicroUnits: toMicro(1000) }],    // $4/L
  ]);
  const opening = { countedAt: 100, counts: new Map([[BEANS, toMicro(5000)], [MILK, toMicro(20000)], [OAT, toMicro(4000)]]) };
  const sale = (ing: string, g: number, at: number): LedgerEntry => ({
    ingredientId: ing, entryType: "SALE_DEPLETION", deltaMicro: -toMicro(g), occurredAt: at,
  });
  const delivery = (ing: string, g: number, at: number): LedgerEntry => ({
    ingredientId: ing, entryType: "INVOICE_RECEIPT", deltaMicro: toMicro(g), occurredAt: at,
  });

  it("computes expected vs actual and ranks by absolute dollar variance", () => {
    const res = computeWeeklyAudit({
      opening,
      closing: { countedAt: 200, counts: new Map([[BEANS, toMicro(3500)], [MILK, toMicro(15000)], [OAT, toMicro(3000)]]) },
      ledger: [sale(BEANS, 1000, 120), sale(MILK, 4000, 120), sale(OAT, 900, 120)],
      costs,
    });
    // beans: expected 4000 actual 3500 -> -500g = -$12.00; milk: expected 16000 actual 15000 -> -1000ml = -$1.20; oat: exp 3100 act 3000 -> -100ml = -$0.40
    expect(res.lines.map((l) => [l.ingredientId, l.varianceCents, l.rank])).toEqual([
      [BEANS, -1200, 1], [MILK, -120, 2], [OAT, -40, 3],
    ]);
    expect(res.totalVarianceCents).toBe(-1360);
    expect(res.totalAbsVarianceCents).toBe(1360);
  });

  it("ranks overage and shrink together by magnitude, not sign", () => {
    const res = computeWeeklyAudit({
      opening,
      closing: { countedAt: 200, counts: new Map([[BEANS, toMicro(5100)], [MILK, toMicro(10000)], [OAT, toMicro(4000)]]) },
      ledger: [],
      costs,
    });
    expect(res.lines.map((l) => [l.ingredientId, l.varianceCents])).toEqual([
      [BEANS, 240], [MILK, -1200], [OAT, 0],
    ].sort((a, b) => Math.abs(Number(b[1])) - Math.abs(Number(a[1]))));
    expect(res.lines[0]?.ingredientId).toBe(MILK);
  });

  it("mid-week delivery cutoffs: only deliveries inside [open, close) count", () => {
    const res = computeWeeklyAudit({
      opening: { countedAt: 100, counts: new Map([[BEANS, toMicro(1000)]]) },
      closing: { countedAt: 200, counts: new Map([[BEANS, toMicro(1500)]]) },
      ledger: [
        delivery(BEANS, 700, 99),   // before opening count: already in opening
        delivery(BEANS, 300, 100),  // at opening instant: in window
        delivery(BEANS, 500, 150),  // mid-week: in window
        delivery(BEANS, 900, 200),  // at closing instant: next week
        delivery(BEANS, 900, 250),  // after close: next week
        sale(BEANS, 300, 99),       // before window
        sale(BEANS, 200, 199),
        sale(BEANS, 400, 200),      // next week
      ],
      costs,
    });
    const l = res.lines[0];
    expect(l?.deliveriesMicro).toBe(toMicro(800));
    expect(l?.theoreticalUsageMicro).toBe(toMicro(200));
    expect(l?.expectedClosingMicro).toBe(toMicro(1600));
    expect(l?.varianceMicro).toBe(toMicro(-100));
    expect(l?.varianceCents).toBe(-240);
  });

  it("logged waste is expected loss, not variance", () => {
    const res = computeWeeklyAudit({
      opening: { countedAt: 100, counts: new Map([[MILK, toMicro(1000)]]) },
      closing: { countedAt: 200, counts: new Map([[MILK, toMicro(800)]]) },
      ledger: [{ ingredientId: MILK, entryType: "WASTE", deltaMicro: -toMicro(200), occurredAt: 150 }],
      costs,
    });
    expect(res.lines[0]?.varianceMicro).toBe(0);
  });

  it("flags ingredients with no closing count and rejects inverted windows", () => {
    const res = computeWeeklyAudit({
      opening, closing: { countedAt: 200, counts: new Map([[BEANS, toMicro(5000)]]) }, ledger: [], costs,
    });
    expect(res.uncounted.sort()).toEqual([MILK, OAT].sort());
    expect(() => computeWeeklyAudit({ opening, closing: { countedAt: 100, counts: new Map() }, ledger: [], costs })).toThrow();
  });

  it("end to end: ingested sales feed the audit", () => {
    const ing = ingestPosBatch(
      { fileHash: "w1", rows: [row("a", "LATTE", 10, ["OAT"], 150), row("b", "GHOST", 1, [], 150)] },
      emptyState, catalog,
    );
    if (ing.status !== "processed") throw new Error("expected processed");
    expect(ing.quarantined).toHaveLength(1);
    const res = computeWeeklyAudit({
      opening,
      closing: { countedAt: 200, counts: new Map([[BEANS, toMicro(4820)], [OAT, toMicro(2000)], [MILK, toMicro(20000)]]) },
      ledger: ing.ledger,
      costs,
    });
    expect(res.totalAbsVarianceCents).toBe(0);
  });
});
