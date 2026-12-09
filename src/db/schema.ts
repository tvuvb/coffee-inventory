/**
 * Cafe inventory schema.
 *
 * Quantities are BIGINT micro-units: 1 g, 1 ml, or 1 ea = 1_000_000.
 * Money is BIGINT cents. Unit costs that are fractions of a cent are BIGINT
 * micro-cents (1 cent = 1_000_000). No float or numeric columns.
 *
 * inventory_ledger is append-only. Drizzle Kit does not emit triggers, so the
 * trigger that rejects UPDATE, DELETE, and TRUNCATE is in the custom SQL
 * migration `drizzle/0001_inventory_ledger_append_only.sql`.
 *
 * Imported POS lines live on inventory_ledger (one row per ingredient
 * movement), not on import_batches. import_batches is one row per file and
 * is deduped by file_hash. A latte sale posts several ledger rows that share
 * one external_line_id and differ by ingredient, so the duplicate-import
 * guard is the unique index on (location_id, external_line_id, ingredient_id).
 * A two-column unique on (location_id, external_line_id) would reject the
 * second ingredient. Non-POS movements leave external_line_id null;
 * PostgreSQL unique indexes treat those nulls as distinct.
 */
import { relations, sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  date,
  index,
  integer,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

/** 1 g, 1 ml, or 1 ea, stored as micro-units. */
export const MICRO_UNITS_PER_BASE = 1_000_000n;

/** 1 cent of ingredient cost, stored as micro-cents. */
export const MICRO_CENTS_PER_CENT = 1_000_000n;

export const ingredientUnit = pgEnum('ingredient_unit', ['g', 'ml', 'ea']);

export const modifierAction = pgEnum('modifier_action', [
  'REPLACE',
  'ADD',
  'REMOVE',
]);

export const importBatchStatus = pgEnum('import_batch_status', [
  'pending',
  'applied',
  'failed',
]);

export const ledgerMovementType = pgEnum('ledger_movement_type', [
  'purchase',
  'sale',
  'waste',
  'adjustment',
  'audit_adjustment',
]);

export const weeklyAuditStatus = pgEnum('weekly_audit_status', [
  'open',
  'counted',
  'posted',
]);

export const locations = pgTable(
  'locations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    timezone: text('timezone').notNull().default('America/Los_Angeles'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex('locations_name_uq').on(table.name)],
);

export const ingredients = pgTable(
  'ingredients',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    unit: ingredientUnit('unit').notNull(),
    /** Micro-cents per 1 base unit (1 g, 1 ml, or 1 ea). */
    costMicroCentsPerBaseUnit: bigint('cost_micro_cents_per_base_unit', {
      mode: 'bigint',
    }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('ingredients_name_uq').on(table.name),
    check(
      'ingredients_cost_nonnegative',
      sql`${table.costMicroCentsPerBaseUnit} >= 0`,
    ),
  ],
);

export const posMenuItems = pgTable(
  'pos_menu_items',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    locationId: uuid('location_id')
      .notNull()
      .references(() => locations.id, { onDelete: 'restrict' }),
    name: text('name').notNull(),
    sizeLabel: text('size_label').notNull(),
    priceCents: bigint('price_cents', { mode: 'bigint' }).notNull(),
    active: boolean('active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('pos_menu_items_location_name_size_uq').on(
      table.locationId,
      table.name,
      table.sizeLabel,
    ),
    check('pos_menu_items_price_nonnegative', sql`${table.priceCents} >= 0`),
  ],
);

export const recipeLines = pgTable(
  'recipe_lines',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    posMenuItemId: uuid('pos_menu_item_id')
      .notNull()
      .references(() => posMenuItems.id, { onDelete: 'cascade' }),
    ingredientId: uuid('ingredient_id')
      .notNull()
      .references(() => ingredients.id, { onDelete: 'restrict' }),
    qtyMicro: bigint('qty_micro', { mode: 'bigint' }).notNull(),
  },
  (table) => [
    uniqueIndex('recipe_lines_item_ingredient_uq').on(
      table.posMenuItemId,
      table.ingredientId,
    ),
    check('recipe_lines_qty_positive', sql`${table.qtyMicro} > 0`),
  ],
);

export const modifierRules = pgTable(
  'modifier_rules',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    locationId: uuid('location_id')
      .notNull()
      .references(() => locations.id, { onDelete: 'restrict' }),
    /**
     * Null applies the rule to every menu item at the location whose recipe
     * contains from_ingredient_id. Set it to limit the rule to one item.
     */
    posMenuItemId: uuid('pos_menu_item_id').references(() => posMenuItems.id, {
      onDelete: 'restrict',
    }),
    name: text('name').notNull(),
    action: modifierAction('action').notNull(),
    fromIngredientId: uuid('from_ingredient_id').references(() => ingredients.id, {
      onDelete: 'restrict',
    }),
    toIngredientId: uuid('to_ingredient_id').references(() => ingredients.id, {
      onDelete: 'restrict',
    }),
    /**
     * Override quantity in micro-units. Null on REPLACE means "use the
     * replaced recipe line's quantity" (1:1). Null on REMOVE means remove
     * the whole recipe line. ADD requires a positive quantity.
     */
    qtyMicro: bigint('qty_micro', { mode: 'bigint' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('modifier_rules_location_name_uq').on(table.locationId, table.name),
    check(
      'modifier_rules_action_shape',
      sql`(
        ${table.action} = 'REPLACE'
        AND ${table.fromIngredientId} IS NOT NULL
        AND ${table.toIngredientId} IS NOT NULL
        AND ${table.fromIngredientId} <> ${table.toIngredientId}
        AND (${table.qtyMicro} IS NULL OR ${table.qtyMicro} > 0)
      ) OR (
        ${table.action} = 'ADD'
        AND ${table.fromIngredientId} IS NULL
        AND ${table.toIngredientId} IS NOT NULL
        AND ${table.qtyMicro} IS NOT NULL
        AND ${table.qtyMicro} > 0
      ) OR (
        ${table.action} = 'REMOVE'
        AND ${table.fromIngredientId} IS NOT NULL
        AND ${table.toIngredientId} IS NULL
        AND (${table.qtyMicro} IS NULL OR ${table.qtyMicro} > 0)
      )`,
    ),
  ],
);

export const importBatches = pgTable(
  'import_batches',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    locationId: uuid('location_id')
      .notNull()
      .references(() => locations.id, { onDelete: 'restrict' }),
    fileName: text('file_name').notNull(),
    fileHash: text('file_hash').notNull(),
    status: importBatchStatus('status').notNull().default('pending'),
    rowCount: integer('row_count'),
    importedAt: timestamp('imported_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('import_batches_file_hash_uq').on(table.fileHash),
    check(
      'import_batches_row_count_nonnegative',
      sql`${table.rowCount} IS NULL OR ${table.rowCount} >= 0`,
    ),
  ],
);

export const weeklyAudits = pgTable(
  'weekly_audits',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    locationId: uuid('location_id')
      .notNull()
      .references(() => locations.id, { onDelete: 'restrict' }),
    /** Monday (or the shop's week start) in the location's local calendar. */
    weekStart: date('week_start').notNull(),
    status: weeklyAuditStatus('status').notNull().default('open'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    postedAt: timestamp('posted_at', { withTimezone: true }),
  },
  (table) => [
    uniqueIndex('weekly_audits_location_week_uq').on(table.locationId, table.weekStart),
  ],
);

export const weeklyAuditLines = pgTable(
  'weekly_audit_lines',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    weeklyAuditId: uuid('weekly_audit_id')
      .notNull()
      .references(() => weeklyAudits.id, { onDelete: 'cascade' }),
    ingredientId: uuid('ingredient_id')
      .notNull()
      .references(() => ingredients.id, { onDelete: 'restrict' }),
    expectedQtyMicro: bigint('expected_qty_micro', { mode: 'bigint' }).notNull(),
    countedQtyMicro: bigint('counted_qty_micro', { mode: 'bigint' }).notNull(),
    /** counted_qty_micro - expected_qty_micro. Negative means shrinkage. */
    varianceQtyMicro: bigint('variance_qty_micro', { mode: 'bigint' }).notNull(),
    /** Snapshot of the ingredient's micro-cents per base unit at audit time. */
    unitCostMicroCents: bigint('unit_cost_micro_cents', { mode: 'bigint' }).notNull(),
    /**
     * Whole cents. Writers should set this to the rounded value of
     * variance_qty_micro * unit_cost_micro_cents / 1e6 / 1e6.
     */
    varianceCents: bigint('variance_cents', { mode: 'bigint' }).notNull(),
  },
  (table) => [
    uniqueIndex('weekly_audit_lines_audit_ingredient_uq').on(
      table.weeklyAuditId,
      table.ingredientId,
    ),
    check(
      'weekly_audit_lines_counted_nonnegative',
      sql`${table.countedQtyMicro} >= 0`,
    ),
    check(
      'weekly_audit_lines_variance_qty_identity',
      sql`${table.varianceQtyMicro} = ${table.countedQtyMicro} - ${table.expectedQtyMicro}`,
    ),
    check(
      'weekly_audit_lines_unit_cost_nonnegative',
      sql`${table.unitCostMicroCents} >= 0`,
    ),
  ],
);

export const inventoryLedger = pgTable(
  'inventory_ledger',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    locationId: uuid('location_id')
      .notNull()
      .references(() => locations.id, { onDelete: 'restrict' }),
    ingredientId: uuid('ingredient_id')
      .notNull()
      .references(() => ingredients.id, { onDelete: 'restrict' }),
    /**
     * Signed micro-units. Positive receives stock, negative consumes it.
     * Sales are negative.
     */
    qtyMicro: bigint('qty_micro', { mode: 'bigint' }).notNull(),
    movementType: ledgerMovementType('movement_type').notNull(),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
    importBatchId: uuid('import_batch_id').references(() => importBatches.id, {
      onDelete: 'restrict',
    }),
    /**
     * POS line id from the source system. Required for sales. Shared across
     * the ingredient rows exploded from that one line.
     */
    externalLineId: text('external_line_id'),
    posMenuItemId: uuid('pos_menu_item_id').references(() => posMenuItems.id, {
      onDelete: 'restrict',
    }),
    weeklyAuditId: uuid('weekly_audit_id').references(() => weeklyAudits.id, {
      onDelete: 'restrict',
    }),
    note: text('note'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('inventory_ledger_location_external_line_ingredient_uq').on(
      table.locationId,
      table.externalLineId,
      table.ingredientId,
    ),
    index('inventory_ledger_location_ingredient_occurred_idx').on(
      table.locationId,
      table.ingredientId,
      table.occurredAt,
    ),
    check('inventory_ledger_qty_nonzero', sql`${table.qtyMicro} <> 0`),
    check(
      'inventory_ledger_external_line_nonempty',
      sql`${table.externalLineId} IS NULL OR length(${table.externalLineId}) > 0`,
    ),
    check(
      'inventory_ledger_sale_requires_external_line',
      sql`${table.movementType} <> 'sale' OR ${table.externalLineId} IS NOT NULL`,
    ),
    check(
      'inventory_ledger_external_line_requires_batch',
      sql`(
        ${table.externalLineId} IS NULL AND ${table.importBatchId} IS NULL
      ) OR (
        ${table.externalLineId} IS NOT NULL AND ${table.importBatchId} IS NOT NULL
      )`,
    ),
  ],
);

export const locationsRelations = relations(locations, ({ many }) => ({
  menuItems: many(posMenuItems),
  modifierRules: many(modifierRules),
  importBatches: many(importBatches),
  weeklyAudits: many(weeklyAudits),
  ledgerEntries: many(inventoryLedger),
}));

export const ingredientsRelations = relations(ingredients, ({ many }) => ({
  recipeLines: many(recipeLines),
  ledgerEntries: many(inventoryLedger),
  auditLines: many(weeklyAuditLines),
}));

export const posMenuItemsRelations = relations(posMenuItems, ({ one, many }) => ({
  location: one(locations, {
    fields: [posMenuItems.locationId],
    references: [locations.id],
  }),
  recipeLines: many(recipeLines),
  modifierRules: many(modifierRules),
}));

export const recipeLinesRelations = relations(recipeLines, ({ one }) => ({
  menuItem: one(posMenuItems, {
    fields: [recipeLines.posMenuItemId],
    references: [posMenuItems.id],
  }),
  ingredient: one(ingredients, {
    fields: [recipeLines.ingredientId],
    references: [ingredients.id],
  }),
}));

export const modifierRulesRelations = relations(modifierRules, ({ one }) => ({
  location: one(locations, {
    fields: [modifierRules.locationId],
    references: [locations.id],
  }),
  menuItem: one(posMenuItems, {
    fields: [modifierRules.posMenuItemId],
    references: [posMenuItems.id],
  }),
  fromIngredient: one(ingredients, {
    fields: [modifierRules.fromIngredientId],
    references: [ingredients.id],
    relationName: 'modifierFromIngredient',
  }),
  toIngredient: one(ingredients, {
    fields: [modifierRules.toIngredientId],
    references: [ingredients.id],
    relationName: 'modifierToIngredient',
  }),
}));

export const importBatchesRelations = relations(importBatches, ({ one, many }) => ({
  location: one(locations, {
    fields: [importBatches.locationId],
    references: [locations.id],
  }),
  ledgerEntries: many(inventoryLedger),
}));

export const weeklyAuditsRelations = relations(weeklyAudits, ({ one, many }) => ({
  location: one(locations, {
    fields: [weeklyAudits.locationId],
    references: [locations.id],
  }),
  lines: many(weeklyAuditLines),
  ledgerEntries: many(inventoryLedger),
}));

export const weeklyAuditLinesRelations = relations(weeklyAuditLines, ({ one }) => ({
  audit: one(weeklyAudits, {
    fields: [weeklyAuditLines.weeklyAuditId],
    references: [weeklyAudits.id],
  }),
  ingredient: one(ingredients, {
    fields: [weeklyAuditLines.ingredientId],
    references: [ingredients.id],
  }),
}));

export const inventoryLedgerRelations = relations(inventoryLedger, ({ one }) => ({
  location: one(locations, {
    fields: [inventoryLedger.locationId],
    references: [locations.id],
  }),
  ingredient: one(ingredients, {
    fields: [inventoryLedger.ingredientId],
    references: [ingredients.id],
  }),
  importBatch: one(importBatches, {
    fields: [inventoryLedger.importBatchId],
    references: [importBatches.id],
  }),
  menuItem: one(posMenuItems, {
    fields: [inventoryLedger.posMenuItemId],
    references: [posMenuItems.id],
  }),
  weeklyAudit: one(weeklyAudits, {
    fields: [inventoryLedger.weeklyAuditId],
    references: [weeklyAudits.id],
  }),
}));

export type Location = typeof locations.$inferSelect;
export type Ingredient = typeof ingredients.$inferSelect;
export type PosMenuItem = typeof posMenuItems.$inferSelect;
export type RecipeLine = typeof recipeLines.$inferSelect;
export type ModifierRule = typeof modifierRules.$inferSelect;
export type ImportBatch = typeof importBatches.$inferSelect;
export type InventoryLedgerEntry = typeof inventoryLedger.$inferSelect;
export type WeeklyAudit = typeof weeklyAudits.$inferSelect;
export type WeeklyAuditLine = typeof weeklyAuditLines.$inferSelect;
