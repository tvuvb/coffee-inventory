import { computeWeeklyAudit, type AuditIngredient, type LedgerEntry } from "./inventory-audit";
import { MICRO, assertSafeInt } from "./money";

function decimal(raw: string, places: number, field: string) {
  if (!raw) throw Error("Missing " + field);
  const [whole, fraction = ""] = raw.split(".");
  if (!/^\d+(\.\d+)?$/.test(raw) || fraction.length > places) throw Error("Check " + field);
  return assertSafeInt(Number(whole + fraction.padEnd(places, "0")), field);
}

// One pre-aggregated period. These sequence numbers never enter the durable ledger.
export function review(sheet: string) {
  const opening = new Map<string, number>();
  const closing = new Map<string, number>();
  const costs = new Map<string, AuditIngredient>();
  const units = new Map<string, string>();
  const ledger: LedgerEntry[] = [];
  const issues: string[] = [];
  const rows = sheet.split(/\r?\n/).filter(s => s.trim()).map(s => s.split("\t").map(v => v.trim()));
  const names = rows.map(row => row[0]?.toLowerCase());
  rows.forEach((row, i) => {
    const [item, unit, start="", received="", waste="", usage="", end="", price=""] = row;
    try {
      if (row.length !== 8) throw Error("Expected eight columns");
      if (!item || !unit) throw Error("Missing item or unit");
      if (names.indexOf(names[i]) !== names.lastIndexOf(names[i])) throw Error("Combine duplicate items");
      const a = decimal(start, 6, "opening count");
      const b = decimal(received, 6, "receipts");
      const c = decimal(waste, 6, "waste");
      const d = decimal(usage, 6, "recipe usage");
      const e = decimal(end, 6, "closing count");
      const costCents = decimal(price, 2, "unit cost");
      if (!costCents) throw Error("Check unit cost");
      assertSafeInt(a + b + c + d + e, "quantity");
      opening.set(item, a);
      closing.set(item, e);
      units.set(item, unit);
      costs.set(item, { costCents, costPerMicroUnits: MICRO, toleranceBps: 500 });
      ledger.push(
        { ingredientId: item, occurredAt: 1, entryType: "INVOICE_RECEIPT", deltaMicro: b },
        { ingredientId: item, occurredAt: 1, entryType: "WASTE", deltaMicro: -c },
        { ingredientId: item, occurredAt: 1, entryType: "SALE_DEPLETION", deltaMicro: -d },
      );
    } catch (error) {
      issues.push((item || "Row " + (i+1)) + " — " + (error instanceof Error ? error.message : "Check row"));
    }
  });
  const { lines } = computeWeeklyAudit({
    opening: { countedAt: 0, counts: opening }, closing: { countedAt: 2, counts: closing }, ledger, costs,
  });
  const flagged = lines.filter(l => l.status === "FLAGGED");
  return { lines, units, issues, flagged };
}
