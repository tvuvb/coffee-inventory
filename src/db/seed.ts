import { pathToFileURL } from 'node:url';
import { and, eq } from 'drizzle-orm';
import { createDb, type Database } from './client.js';
import {
  ingredients,
  locations,
  MICRO_UNITS_PER_BASE,
  modifierRules,
  posMenuItems,
  recipeLines,
} from './schema.js';

const LOCATION_NAME = 'Main Street Cafe';

const SEEDED_INGREDIENTS = [
  {
    name: 'Oat Milk',
    unit: 'ml' as const,
    // About $6 / 64 oz ≈ 0.32 cents per ml.
    costMicroCentsPerBaseUnit: 320_000n,
  },
  {
    name: 'Whole Milk',
    unit: 'ml' as const,
    // About $4.50 / gallon ≈ 0.12 cents per ml.
    costMicroCentsPerBaseUnit: 120_000n,
  },
  {
    name: 'Espresso Beans',
    unit: 'g' as const,
    // About $18 / 12 oz (340 g) ≈ 5.3 cents per gram.
    costMicroCentsPerBaseUnit: 5_300_000n,
  },
];

const LATTE = {
  name: 'Latte',
  sizeLabel: '12oz',
  priceCents: 550n,
};

/** 18 g espresso and 300 ml milk for one 12 oz latte. */
const LATTE_RECIPE = [
  { ingredientName: 'Espresso Beans', qtyMicro: 18n * MICRO_UNITS_PER_BASE },
  { ingredientName: 'Whole Milk', qtyMicro: 300n * MICRO_UNITS_PER_BASE },
];

const OAT_MILK_MODIFIER = {
  name: 'Oat Milk',
  action: 'REPLACE' as const,
};

export async function seed(db: Database): Promise<void> {
  await db.transaction(async (tx) => {
    await tx
      .insert(locations)
      .values({ name: LOCATION_NAME, timezone: 'America/Los_Angeles' })
      .onConflictDoNothing({ target: locations.name });

    const [location] = await tx
      .select()
      .from(locations)
      .where(eq(locations.name, LOCATION_NAME))
      .limit(1);
    if (!location) {
      throw new Error(`location ${LOCATION_NAME} missing after insert`);
    }

    await tx
      .insert(ingredients)
      .values(SEEDED_INGREDIENTS)
      .onConflictDoNothing({ target: ingredients.name });

    const ingredientRows = await tx.select().from(ingredients);
    const ingredientByName = new Map(ingredientRows.map((row) => [row.name, row]));
    for (const seeded of SEEDED_INGREDIENTS) {
      if (!ingredientByName.has(seeded.name)) {
        throw new Error(`ingredient ${seeded.name} missing after insert`);
      }
    }

    const wholeMilk = ingredientByName.get('Whole Milk');
    const oatMilk = ingredientByName.get('Oat Milk');
    if (!wholeMilk || !oatMilk) {
      throw new Error('milk ingredients missing after insert');
    }

    await tx
      .insert(posMenuItems)
      .values({
        locationId: location.id,
        name: LATTE.name,
        sizeLabel: LATTE.sizeLabel,
        priceCents: LATTE.priceCents,
        active: true,
      })
      .onConflictDoNothing({
        target: [posMenuItems.locationId, posMenuItems.name, posMenuItems.sizeLabel],
      });

    const [latte] = await tx
      .select()
      .from(posMenuItems)
      .where(
        and(
          eq(posMenuItems.locationId, location.id),
          eq(posMenuItems.name, LATTE.name),
          eq(posMenuItems.sizeLabel, LATTE.sizeLabel),
        ),
      )
      .limit(1);
    if (!latte) {
      throw new Error('12oz Latte missing after insert');
    }

    for (const line of LATTE_RECIPE) {
      const ingredient = ingredientByName.get(line.ingredientName);
      if (!ingredient) {
        throw new Error(`recipe ingredient ${line.ingredientName} missing`);
      }
      await tx
        .insert(recipeLines)
        .values({
          posMenuItemId: latte.id,
          ingredientId: ingredient.id,
          qtyMicro: line.qtyMicro,
        })
        .onConflictDoNothing({
          target: [recipeLines.posMenuItemId, recipeLines.ingredientId],
        });
    }

    await tx
      .insert(modifierRules)
      .values({
        locationId: location.id,
        posMenuItemId: null,
        name: OAT_MILK_MODIFIER.name,
        action: OAT_MILK_MODIFIER.action,
        fromIngredientId: wholeMilk.id,
        toIngredientId: oatMilk.id,
        qtyMicro: null,
      })
      .onConflictDoNothing({
        target: [modifierRules.locationId, modifierRules.name],
      });

    console.log('Seed complete (idempotent).');
    console.log(`  location: ${location.name}`);
    console.log(
      `  ingredients: ${SEEDED_INGREDIENTS.map((row) => row.name).join(', ')}`,
    );
    console.log(`  menu item: ${latte.name} ${latte.sizeLabel} ($${formatCents(latte.priceCents)})`);
    console.log(
      `  recipe: ${LATTE_RECIPE.map((line) => {
        const ingredient = ingredientByName.get(line.ingredientName);
        const unit = ingredient?.unit ?? '';
        return `${line.qtyMicro / MICRO_UNITS_PER_BASE}${unit} ${line.ingredientName}`;
      }).join(', ')}`,
    );
    console.log(
      `  modifier: ${OAT_MILK_MODIFIER.name} ${OAT_MILK_MODIFIER.action} replaces ${wholeMilk.name} with ${oatMilk.name} at the recipe quantity`,
    );
  });
}

function formatCents(cents: bigint): string {
  const whole = cents / 100n;
  const fraction = (cents % 100n).toString().padStart(2, '0');
  return `${whole}.${fraction}`;
}

const entry = process.argv[1];
const isDirectRun = entry !== undefined && import.meta.url === pathToFileURL(entry).href;

if (isDirectRun) {
  const { db, queryClient } = createDb();
  try {
    await seed(db);
  } finally {
    await queryClient.end({ timeout: 5 });
  }
}
