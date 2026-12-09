import { eq, inArray } from "drizzle-orm";
import type { AuditIngredient, Catalog, ModifierRule, RecipeLine } from "@/engine/inventory-audit";
import type { Db } from "../client";
import { ingredients, locations, modifierRules, posMenuItems, recipeLines } from "../schema";
import { NotFoundError } from "./errors";

/** A transaction or the root db: both expose the same query API. */
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type Executor = Db | Tx;

export async function loadLocation(
  x: Executor,
  locationId: string,
): Promise<{ organizationId: string; timezone: string }> {
  const [row] = await x
    .select({ organizationId: locations.organizationId, timezone: locations.timezone })
    .from(locations)
    .where(eq(locations.id, locationId));
  if (!row) throw new NotFoundError(`location ${locationId}`);
  return row;
}

export async function organizationIdOf(x: Executor, locationId: string): Promise<string> {
  return (await loadLocation(x, locationId)).organizationId;
}

export async function loadCatalog(x: Executor, organizationId: string): Promise<Catalog> {
  const items = await x
    .select({ id: posMenuItems.id, sku: posMenuItems.sku })
    .from(posMenuItems)
    .where(eq(posMenuItems.organizationId, organizationId));
  const recipes = new Map<string, RecipeLine[]>(items.map((i) => [i.sku, []]));
  if (items.length > 0) {
    const skuById = new Map(items.map((i) => [i.id, i.sku]));
    const lines = await x
      .select()
      .from(recipeLines)
      .where(inArray(recipeLines.menuItemId, items.map((i) => i.id)));
    for (const l of lines) {
      const sku = skuById.get(l.menuItemId);
      if (sku !== undefined) recipes.get(sku)?.push({ ingredientId: l.ingredientId, qtyMicro: l.qtyMicro });
    }
  }
  const rules = await x.select().from(modifierRules).where(eq(modifierRules.organizationId, organizationId));
  const modifiers = new Map<string, ModifierRule[]>();
  for (const r of rules) {
    const rule: ModifierRule =
      r.replacesIngredientId === null
        ? { action: r.action, ingredientId: r.ingredientId, qtyMicro: r.qtyMicro }
        : { action: r.action, ingredientId: r.ingredientId, replacesIngredientId: r.replacesIngredientId, qtyMicro: r.qtyMicro };
    const list = modifiers.get(r.modifierSku) ?? [];
    list.push(rule);
    modifiers.set(r.modifierSku, list);
  }
  return { recipes, modifiers };
}

export async function loadCosts(x: Executor, organizationId: string): Promise<Map<string, AuditIngredient>> {
  const rows = await x
    .select({ id: ingredients.id, costCents: ingredients.costCents, costPerMicroUnits: ingredients.costPerMicroUnits, toleranceBps: ingredients.toleranceBps })
    .from(ingredients)
    .where(eq(ingredients.organizationId, organizationId));
  return new Map(rows.map((r) => [r.id, { costCents: r.costCents, costPerMicroUnits: r.costPerMicroUnits, toleranceBps: r.toleranceBps }]));
}
