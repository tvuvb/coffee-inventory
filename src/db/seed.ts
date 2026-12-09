import "dotenv/config";
import { eq, sql } from "drizzle-orm";
import { toMicro } from "@/engine/money";
import { type Db, createAppDb } from "./client";
import {
  ingredients,
  locations,
  modifierRules,
  organizations,
  physicalCountItems,
  physicalCountSessions,
  posMenuItems,
  recipeLines,
  unitConversions,
} from "./schema";

export const DEMO_ORG_NAME = "Demo Roasters";
export const DEMO_LOCATION_NAME = "Demo Roasters - Main St";
export const DEMO_OPENING_AT = new Date("2026-01-05T06:00:00.000Z");

interface IngredientSeed {
  name: string;
  baseUnit: "g" | "ml" | "ea";
  /** Pack price in cents and the pack size in whole base units. */
  packCents: number;
  packSize: number;
  toleranceBps: number;
  conversions: { unitName: string; baseUnits: number }[];
  openingQty: number;
}

const INGREDIENTS: IngredientSeed[] = [
  { name: "House Espresso Beans", baseUnit: "g", packCents: 8500, packSize: 2268, toleranceBps: 300,
    conversions: [{ unitName: "5lb Bag", baseUnits: 2268 }], openingQty: 9072 },
  { name: "Whole Milk", baseUnit: "ml", packCents: 450, packSize: 3785, toleranceBps: 500,
    conversions: [{ unitName: "1 Gallon Jug", baseUnits: 3785 }], openingQty: 30280 },
  { name: "Barista Oat Milk", baseUnit: "ml", packCents: 5040, packSize: 11352, toleranceBps: 500,
    conversions: [{ unitName: "Case of 12 Cartons", baseUnits: 11352 }], openingQty: 11352 },
  { name: "Vanilla Syrup", baseUnit: "ml", packCents: 1100, packSize: 750, toleranceBps: 800,
    conversions: [{ unitName: "750ml Bottle", baseUnits: 750 }], openingQty: 2250 },
  { name: "12oz Hot Cup", baseUnit: "ea", packCents: 12000, packSize: 1000, toleranceBps: 200,
    conversions: [{ unitName: "Case of 1000", baseUnits: 1000 }], openingQty: 1000 },
];

export async function seedDemo(db: Db): Promise<{ seeded: boolean }> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('seed-demo-roasters'))`); // organizations.name is not unique
    const [existing] = await tx.select().from(organizations).where(eq(organizations.name, DEMO_ORG_NAME));
    if (existing) return { seeded: false };

    const [org] = await tx.insert(organizations).values({ name: DEMO_ORG_NAME }).returning();
    if (!org) throw new Error("org insert failed");
    const [loc] = await tx
      .insert(locations)
      .values({ organizationId: org.id, name: DEMO_LOCATION_NAME, timezone: "America/Los_Angeles" })
      .returning();
    if (!loc) throw new Error("location insert failed");

    const ingId = new Map<string, string>();
    const counts: { ingredientId: string; countedMicro: number }[] = [];
    for (const i of INGREDIENTS) {
      const [row] = await tx
        .insert(ingredients)
        .values({
          organizationId: org.id,
          name: i.name,
          baseUnit: i.baseUnit,
          costCents: i.packCents,
          costPerMicroUnits: toMicro(i.packSize),
          toleranceBps: i.toleranceBps,
        })
        .returning();
      if (!row) throw new Error("ingredient insert failed");
      ingId.set(i.name, row.id);
      counts.push({ ingredientId: row.id, countedMicro: toMicro(i.openingQty) });
      await tx.insert(unitConversions).values(
        i.conversions.map((c) => ({ ingredientId: row.id, unitName: c.unitName, microUnitsPerUnit: toMicro(c.baseUnits) })),
      );
    }
    const need = (name: string): string => {
      const v = ingId.get(name);
      if (!v) throw new Error(`missing ingredient ${name}`);
      return v;
    };
    const beans = need("House Espresso Beans");
    const milk = need("Whole Milk");
    const oat = need("Barista Oat Milk");
    const vanilla = need("Vanilla Syrup");
    const cup = need("12oz Hot Cup");

    const [latte] = await tx
      .insert(posMenuItems)
      .values({ organizationId: org.id, sku: "LATTE_12", name: "12oz Latte", priceCents: 475 })
      .returning();
    if (!latte) throw new Error("menu item insert failed");
    await tx.insert(recipeLines).values([
      { menuItemId: latte.id, ingredientId: beans, qtyMicro: toMicro(18) },
      { menuItemId: latte.id, ingredientId: milk, qtyMicro: toMicro(240) },
      { menuItemId: latte.id, ingredientId: cup, qtyMicro: toMicro(1) },
    ]);
    await tx.insert(modifierRules).values([
      { organizationId: org.id, modifierSku: "MOD_OAT_MILK", action: "REPLACE", ingredientId: oat, replacesIngredientId: milk, qtyMicro: toMicro(240) },
      { organizationId: org.id, modifierSku: "MOD_EXTRA_SHOT", action: "ADD", ingredientId: beans, qtyMicro: toMicro(18) },
      { organizationId: org.id, modifierSku: "MOD_VANILLA", action: "ADD", ingredientId: vanilla, qtyMicro: toMicro(15) },
    ]);

    const [session] = await tx
      .insert(physicalCountSessions)
      .values({ locationId: loc.id, submittedAt: DEMO_OPENING_AT, status: "closed" })
      .returning();
    if (!session) throw new Error("count session insert failed");
    await tx.insert(physicalCountItems).values(counts.map((c) => ({ sessionId: session.id, ...c })));
    return { seeded: true };
  });
}

async function main(): Promise<void> {
  const { db, close } = createAppDb();
  try {
    const { seeded } = await seedDemo(db);
    console.log(seeded ? `seeded "${DEMO_ORG_NAME}"` : `"${DEMO_ORG_NAME}" already present: skipped`);
  } finally {
    await close();
  }
}

if (process.argv[1] && /seed\.ts$/.test(process.argv[1])) {
  main().catch((e: unknown) => {
    console.error(e);
    process.exitCode = 1;
  });
}
