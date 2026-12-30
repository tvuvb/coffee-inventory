import { expect, it } from "vitest";
import { review } from "@/engine/review";
import { computeWeeklyAudit } from "@/engine/inventory-audit";

const milk = "Oat\tct\t12\t24\t1\t25\t8\t4.50";

it("separates logged waste, ranks both directions and preserves fractional units", () => {
  const r = review(milk + "\nBeans\tkg\t0\t10\t0\t5\t5.5\t20");
  expect(r.flagged.map(l => l.varianceCents)).toEqual([1000, -900]);
});
it("rejects missing inputs, duplicates and invalid money without hiding good rows", () => {
  const r = review([milk, milk, "bad", "Tea\tkg\t1\t0\t0\t\t1\t2", "Cup\tea\t1\t0\t0\t1\t0\t0.125",
    "Lid\tea\t20\t0\t0\t20\t1\t0.10"].join("\n"));
  expect(r.issues).toHaveLength(5);
  expect(r.lines).toHaveLength(1);
  expect(r.flagged).toEqual([]);
});
it("never ranks an absent opening count as zero", () => {
  const r = computeWeeklyAudit({
    opening: { countedAt: 1, counts: new Map() },
    closing: { countedAt: 2, counts: new Map([["tea", 123]]) },
    ledger: [], costs: new Map(),
  });
  expect(r.uncounted).toEqual(["tea"]);
  expect(r.lines).toEqual([]);
});
