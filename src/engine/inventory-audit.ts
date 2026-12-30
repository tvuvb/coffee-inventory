import { assertSafeInt, costCentsOf } from "./money";

// ---------- Catalog ----------

export interface RecipeLine {
  ingredientId: string;
  qtyMicro: number;
}
export interface ModifierRule {
  action: "REPLACE" | "ADD";
  ingredientId: string;
  /** REPLACE: ingredient whose recipe quantity is removed (per sold unit). */
  replacesIngredientId?: string;
  qtyMicro: number;
}
export interface Catalog {
  /** sku -> recipe lines */
  recipes: ReadonlyMap<string, readonly RecipeLine[]>;
  /** modifier sku -> rules */
  modifiers: ReadonlyMap<string, readonly ModifierRule[]>;
}
export interface IngredientCost {
  costCents: number;
  costPerMicroUnits: number;
}
export interface AuditIngredient extends IngredientCost {
  /** Acceptable unexplained variance as basis points of theoretical usage (100 = 1%). */
  toleranceBps: number;
}
export type LineStatus = "WITHIN_TOLERANCE" | "FLAGGED";

/**
 * Flags unexplained variance against tolerance using BigInt cross-multiplication (no floats).
 * usage == 0: within only if variance == 0.
 * otherwise: FLAGGED iff |variance| * 10000 > usage * toleranceBps (equality is within).
 */
export function classifyVariance(varianceMicro: number, theoreticalUsageMicro: number, toleranceBps: number): LineStatus {
  assertSafeInt(varianceMicro, "variance");
  assertSafeInt(theoreticalUsageMicro, "usage");
  if (!Number.isInteger(toleranceBps) || toleranceBps < 0 || toleranceBps > 10000) {
    throw new RangeError(`toleranceBps must be an integer in 0..10000, got ${toleranceBps}`);
  }
  if (theoreticalUsageMicro < 0) throw new RangeError("theoretical usage cannot be negative");
  const v = BigInt(varianceMicro);
  const absV = v < BigInt(0) ? -v : v;
  if (theoreticalUsageMicro === 0) return absV === BigInt(0) ? "WITHIN_TOLERANCE" : "FLAGGED";
  return absV * BigInt(10000) > BigInt(theoreticalUsageMicro) * BigInt(toleranceBps) ? "FLAGGED" : "WITHIN_TOLERANCE";
}

// ---------- Depletion ----------

export type Usage = Map<string, number>;
export type DepletionResult =
  | { ok: true; usage: Usage }
  | { ok: false; reason: "unmapped_sku" | "unmapped_modifier" | "invalid_quantity"; detail: string };

function add(m: Usage, k: string, v: number): void {
  m.set(k, (m.get(k) ?? 0) + v);
}

/**
 * Ingredient usage (positive micro-units) for one POS line.
 * Per sold unit: start from recipe; apply all REPLACE rules (remove replaced ingredient's
 * recipe qty, add replacement), then all ADD rules. Multiply by quantity.
 */
export function depleteLine(
  line: { sku: string; quantity: number; modifierSkus: readonly string[] },
  catalog: Catalog,
): DepletionResult {
  if (!Number.isSafeInteger(line.quantity) || line.quantity <= 0) {
    return { ok: false, reason: "invalid_quantity", detail: String(line.quantity) };
  }
  const recipe = catalog.recipes.get(line.sku);
  if (!recipe) return { ok: false, reason: "unmapped_sku", detail: line.sku };

  const rules: ModifierRule[] = [];
  for (const m of line.modifierSkus) {
    const r = catalog.modifiers.get(m);
    if (!r) return { ok: false, reason: "unmapped_modifier", detail: m };
    rules.push(...r);
  }

  const perUnit: Usage = new Map();
  for (const l of recipe) add(perUnit, l.ingredientId, l.qtyMicro);
  for (const r of rules) {
    if (r.action !== "REPLACE") continue;
    if (r.replacesIngredientId !== undefined) perUnit.delete(r.replacesIngredientId);
    add(perUnit, r.ingredientId, r.qtyMicro);
  }
  for (const r of rules) {
    if (r.action === "ADD") add(perUnit, r.ingredientId, r.qtyMicro);
  }

  const usage: Usage = new Map();
  for (const [ing, q] of perUnit) usage.set(ing, assertSafeInt(q * line.quantity, "usage"));
  return { ok: true, usage };
}

// ---------- Ingestion ----------

export interface PosRow {
  externalLineId: string;
  soldAt: number; // epoch ms
  sku: string;
  quantity: number;
  modifierSkus: readonly string[];
}
export interface LedgerEntry {
  ingredientId: string;
  entryType: "OPENING" | "INVOICE_RECEIPT" | "SALE_DEPLETION" | "WASTE" | "AUDIT_ADJUSTMENT";
  deltaMicro: number;
  occurredAt: number; // epoch ms
  externalLineId?: string;
}
export interface QuarantinedLine {
  row: PosRow;
  reason: Exclude<DepletionResult, { ok: true }>["reason"];
  detail: string;
}
export interface IngestState {
  fileHashes: ReadonlySet<string>;
  externalLineIds: ReadonlySet<string>;
}
export type IngestResult =
  | { status: "rejected_duplicate_file"; fileHash: string }
  | {
      status: "processed";
      fileHash: string;
      applied: PosRow[];
      quarantined: QuarantinedLine[];
      duplicateLineIds: string[];
      ledger: LedgerEntry[];
    };

/** Pure: caller persists the result (unique indexes enforce the same rules in the DB). */
export function ingestPosBatch(
  input: { fileHash: string; rows: readonly PosRow[] },
  state: IngestState,
  catalog: Catalog,
): IngestResult {
  if (state.fileHashes.has(input.fileHash)) {
    return { status: "rejected_duplicate_file", fileHash: input.fileHash };
  }
  const seen = new Set(state.externalLineIds);
  const applied: PosRow[] = [];
  const quarantined: QuarantinedLine[] = [];
  const duplicateLineIds: string[] = [];
  const ledger: LedgerEntry[] = [];

  for (const row of input.rows) {
    if (seen.has(row.externalLineId)) {
      duplicateLineIds.push(row.externalLineId);
      continue;
    }
    seen.add(row.externalLineId);
    const res = depleteLine(row, catalog);
    if (!res.ok) {
      quarantined.push({ row, reason: res.reason, detail: res.detail });
      continue;
    }
    applied.push(row);
    for (const [ingredientId, qty] of res.usage) {
      if (qty === 0) continue;
      ledger.push({
        ingredientId,
        entryType: "SALE_DEPLETION",
        deltaMicro: -qty,
        occurredAt: row.soldAt,
        externalLineId: row.externalLineId,
      });
    }
  }
  return { status: "processed", fileHash: input.fileHash, applied, quarantined, duplicateLineIds, ledger };
}

// ---------- Weekly TvA audit ----------

export interface CountSnapshot {
  countedAt: number; // epoch ms
  counts: ReadonlyMap<string, number>; // ingredientId -> micro-units
}
export interface AuditLine {
  ingredientId: string;
  openingMicro: number;
  deliveriesMicro: number;
  wasteMicro: number;
  theoreticalUsageMicro: number;
  expectedClosingMicro: number;
  actualClosingMicro: number;
  /** actual - expected; negative = loss. */
  varianceMicro: number;
  varianceCents: number;
  status: LineStatus;
  rank: number;
}
export interface AuditResult {
  lines: AuditLine[];
  totalVarianceCents: number;
  totalAbsVarianceCents: number;
  /** Ingredients missing either boundary count (not audited). */
  uncounted: string[];
}

/**
 * Cutoff convention: a count at time T reflects everything strictly before T, so the audit
 * window is [opening.countedAt, closing.countedAt). Deliveries/sales at or after the closing
 * count belong to the next week; those before the opening count are already in the opening count.
 *
 * expected = opening + deliveries - waste - theoretical usage
 * Ranked by absolute dollar variance, descending (ties: abs micro variance, then ingredientId).
 */
export function computeWeeklyAudit(input: {
  opening: CountSnapshot;
  closing: CountSnapshot;
  ledger: readonly LedgerEntry[];
  costs: ReadonlyMap<string, AuditIngredient>;
}): AuditResult {
  const { opening, closing, ledger, costs } = input;
  if (closing.countedAt <= opening.countedAt) throw new RangeError("closing count must be after opening count");

  const deliveries: Usage = new Map();
  const waste: Usage = new Map();
  const usage: Usage = new Map();
  const touched = new Set<string>();
  for (const e of ledger) {
    if (e.occurredAt < opening.countedAt || e.occurredAt >= closing.countedAt) continue;
    touched.add(e.ingredientId);
    if (e.entryType === "INVOICE_RECEIPT") add(deliveries, e.ingredientId, e.deltaMicro);
    else if (e.entryType === "WASTE") add(waste, e.ingredientId, -e.deltaMicro);
    else if (e.entryType === "SALE_DEPLETION") add(usage, e.ingredientId, -e.deltaMicro);
  }

  const ids = new Set<string>([...opening.counts.keys(), ...closing.counts.keys(), ...touched]);
  const uncounted: string[] = [];
  const unranked: Omit<AuditLine, "rank">[] = [];
  for (const ingredientId of [...ids].sort()) {
    const actual = closing.counts.get(ingredientId);
    const o = opening.counts.get(ingredientId);
    if (actual === undefined || o === undefined) {
      uncounted.push(ingredientId);
      continue;
    }
    const cost = costs.get(ingredientId);
    if (!cost) throw new Error(`missing cost for ingredient ${ingredientId}`);
    const d = deliveries.get(ingredientId) ?? 0;
    const w = waste.get(ingredientId) ?? 0;
    const u = usage.get(ingredientId) ?? 0;
    const expected = o + d - w - u;
    const variance = assertSafeInt(actual - expected, "variance");
    unranked.push({
      ingredientId,
      openingMicro: o,
      deliveriesMicro: d,
      wasteMicro: w,
      theoreticalUsageMicro: u,
      expectedClosingMicro: expected,
      actualClosingMicro: actual,
      varianceMicro: variance,
      varianceCents: costCentsOf(variance, cost.costCents, cost.costPerMicroUnits),
      status: classifyVariance(variance, u, cost.toleranceBps),
    });
  }

  unranked.sort(
    (a, b) =>
      Math.abs(b.varianceCents) - Math.abs(a.varianceCents) ||
      Math.abs(b.varianceMicro) - Math.abs(a.varianceMicro) ||
      (a.ingredientId < b.ingredientId ? -1 : a.ingredientId > b.ingredientId ? 1 : 0),
  );
  const lines = unranked.map((l, i) => ({ ...l, rank: i + 1 }));
  return {
    lines,
    totalVarianceCents: lines.reduce((s, l) => s + l.varianceCents, 0),
    totalAbsVarianceCents: lines.reduce((s, l) => s + Math.abs(l.varianceCents), 0),
    uncounted,
  };
}
