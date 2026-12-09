import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  type AnyPgColumn,
  check,
  date,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

/** All quantities: integer micro-units (1 g/ml/ea = 1_000_000). All money: integer cents. */
const big = (name: string) => bigint(name, { mode: "number" });
const id = () => uuid("id").primaryKey().defaultRandom();
const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();

export const baseUnit = pgEnum("base_unit", ["g", "ml", "ea"]);
export const modifierAction = pgEnum("modifier_action", ["REPLACE", "ADD"]);
export const batchStatus = pgEnum("batch_status", ["processed", "failed"]);
export const ledgerEntryType = pgEnum("ledger_entry_type", [
  "OPENING",
  "INVOICE_RECEIPT",
  "SALE_DEPLETION",
  "WASTE",
  "AUDIT_ADJUSTMENT",
]);
export const auditLineStatus = pgEnum("audit_line_status", ["WITHIN_TOLERANCE", "FLAGGED"]);
export const auditStatus = pgEnum("audit_status", ["DRAFT", "BLOCKED_UNMAPPED", "LOCKED"]);
export const countStatus = pgEnum("count_status", ["open", "closed"]);

export const organizations = pgTable("organizations", {
  id: id(),
  name: text("name").notNull(),
  createdAt: createdAt(),
});

export const locations = pgTable(
  "locations",
  {
    id: id(),
    organizationId: uuid("organization_id").notNull().references(() => organizations.id),
    name: text("name").notNull(),
    timezone: text("timezone").notNull().default("UTC"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("locations_org_name_uq").on(t.organizationId, t.name)],
);

export const ingredients = pgTable(
  "ingredients",
  {
    id: id(),
    organizationId: uuid("organization_id").notNull().references(() => organizations.id),
    name: text("name").notNull(),
    baseUnit: baseUnit("base_unit").notNull(),
    /** Cost = costCents per costPerMicroUnits micro-units (e.g. 1800 cents per 1_000_000_000 = $18/kg). */
    costCents: big("cost_cents").notNull().default(0),
    costPerMicroUnits: big("cost_per_micro_units").notNull().default(1_000_000),
    /** Acceptable TvA variance in basis points (100 = 1%). Integer: no floating-point percentages. */
    toleranceBps: integer("tolerance_bps").notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("ingredients_org_name_uq").on(t.organizationId, t.name),
    check("ingredients_cost_nonneg", sql`${t.costCents} >= 0`),
    check("ingredients_cost_basis_pos", sql`${t.costPerMicroUnits} > 0`),
    check("ingredients_tolerance_range", sql`${t.toleranceBps} BETWEEN 0 AND 10000`),
  ],
);

export const unitConversions = pgTable(
  "unit_conversions",
  {
    id: id(),
    ingredientId: uuid("ingredient_id").notNull().references(() => ingredients.id),
    unitName: text("unit_name").notNull(), // e.g. "case", "lb"
    microUnitsPerUnit: big("micro_units_per_unit").notNull(),
  },
  (t) => [
    uniqueIndex("unit_conversions_ing_unit_uq").on(t.ingredientId, t.unitName),
    check("unit_conversions_factor_pos", sql`${t.microUnitsPerUnit} > 0`),
  ],
);

export const posMenuItems = pgTable(
  "pos_menu_items",
  {
    id: id(),
    organizationId: uuid("organization_id").notNull().references(() => organizations.id),
    sku: text("sku").notNull(),
    name: text("name").notNull(),
    priceCents: big("price_cents").notNull().default(0),
  },
  (t) => [
    uniqueIndex("pos_menu_items_org_sku_uq").on(t.organizationId, t.sku),
    check("pos_menu_items_price_nonneg", sql`${t.priceCents} >= 0`),
  ],
);

export const recipeLines = pgTable(
  "recipe_lines",
  {
    id: id(),
    menuItemId: uuid("menu_item_id").notNull().references(() => posMenuItems.id),
    ingredientId: uuid("ingredient_id").notNull().references(() => ingredients.id),
    qtyMicro: big("qty_micro").notNull(),
  },
  (t) => [
    uniqueIndex("recipe_lines_item_ing_uq").on(t.menuItemId, t.ingredientId),
    check("recipe_lines_qty_pos", sql`${t.qtyMicro} > 0`),
  ],
);

export const modifierRules = pgTable(
  "modifier_rules",
  {
    id: id(),
    organizationId: uuid("organization_id").notNull().references(() => organizations.id),
    modifierSku: text("modifier_sku").notNull(),
    action: modifierAction("action").notNull(),
    ingredientId: uuid("ingredient_id").notNull().references(() => ingredients.id),
    /** REPLACE only: ingredient whose recipe quantity is removed and substituted. */
    replacesIngredientId: uuid("replaces_ingredient_id").references(() => ingredients.id),
    qtyMicro: big("qty_micro").notNull(),
  },
  (t) => [
    index("modifier_rules_org_sku_idx").on(t.organizationId, t.modifierSku),
    check("modifier_rules_qty_pos", sql`${t.qtyMicro} > 0`),
    check(
      "modifier_rules_replace_target",
      sql`(${t.action} = 'REPLACE' AND ${t.replacesIngredientId} IS NOT NULL) OR (${t.action} = 'ADD' AND ${t.replacesIngredientId} IS NULL)`,
    ),
  ],
);

export const posCsvTemplates = pgTable(
  "pos_csv_templates",
  {
    id: id(),
    organizationId: uuid("organization_id").notNull().references(() => organizations.id),
    name: text("name").notNull(),
    /** Maps logical fields (externalLineId, soldAt, sku, quantity, modifiers) to CSV column headers. */
    columnMap: jsonb("column_map").$type<Record<string, string>>().notNull(),
    modifierDelimiter: text("modifier_delimiter").notNull().default("|"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("pos_csv_templates_org_name_uq").on(t.organizationId, t.name)],
);

export const importBatches = pgTable(
  "import_batches",
  {
    id: id(),
    locationId: uuid("location_id").notNull().references(() => locations.id),
    templateId: uuid("template_id").references(() => posCsvTemplates.id),
    fileHash: text("file_hash").notNull(),
    fileName: text("file_name"),
    status: batchStatus("status").notNull().default("processed"),
    rowCount: integer("row_count").notNull().default(0),
    importedAt: timestamp("imported_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("import_batches_location_file_hash_uq").on(t.locationId, t.fileHash),
    check("import_batches_row_count_nonneg", sql`${t.rowCount} >= 0`),
  ],
);

export const ingestedPosLines = pgTable(
  "ingested_pos_lines",
  {
    id: id(),
    batchId: uuid("batch_id").notNull().references(() => importBatches.id),
    locationId: uuid("location_id").notNull().references(() => locations.id),
    externalLineId: text("external_line_id").notNull(),
    soldAt: timestamp("sold_at", { withTimezone: true }).notNull(),
    sku: text("sku").notNull(),
    quantity: integer("quantity").notNull(),
    modifierSkus: jsonb("modifier_skus").$type<string[]>().notNull().default([]),
    isQuarantined: boolean("is_quarantined").notNull(),
    quarantineReason: text("quarantine_reason"),
  },
  (t) => [
    uniqueIndex("ingested_pos_lines_location_external_uq").on(t.locationId, t.externalLineId),
    index("ingested_pos_lines_sold_at_idx").on(t.locationId, t.soldAt),
    check("ingested_pos_lines_qty_pos", sql`${t.quantity} > 0`),
    check(
      "ingested_pos_lines_quarantine_reason",
      sql`${t.isQuarantined} = (${t.quarantineReason} IS NOT NULL)`,
    ),
  ],
);

/** APPEND-ONLY. UPDATE/DELETE are rejected by trigger (src/db/append-only.sql). */
export const inventoryLedger = pgTable(
  "inventory_ledger",
  {
    id: id(),
    locationId: uuid("location_id").notNull().references(() => locations.id),
    ingredientId: uuid("ingredient_id").notNull().references(() => ingredients.id),
    entryType: ledgerEntryType("entry_type").notNull(),
    /** Signed delta in micro-units. */
    deltaMicro: big("delta_micro").notNull(),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
    posLineId: uuid("pos_line_id").references(() => ingestedPosLines.id),
    countSessionId: uuid("count_session_id"),
    /** Set on AUDIT_ADJUSTMENT rows. */
    auditId: uuid("audit_id").references((): AnyPgColumn => weeklyAudits.id),
    /** Cost ratio of the ingredient at write time. */
    costCents: big("cost_cents").notNull(),
    costPerMicroUnits: big("cost_per_micro_units").notNull(),
    note: text("note"),
    createdAt: createdAt(),
  },
  (t) => [
    index("inventory_ledger_loc_ing_time_idx").on(t.locationId, t.ingredientId, t.occurredAt),
    /** A POS line can deplete a given ingredient at most once (makes replay idempotent). */
    uniqueIndex("inventory_ledger_sale_line_ing_uq")
      .on(t.posLineId, t.ingredientId)
      .where(sql`${t.entryType} = 'SALE_DEPLETION'`),
    check("inventory_ledger_delta_nonzero", sql`${t.deltaMicro} <> 0`),
    check("inventory_ledger_cost_valid", sql`${t.costCents} >= 0 AND ${t.costPerMicroUnits} > 0`),
    check(
      "inventory_ledger_sign_by_type",
      sql`(${t.entryType} = 'INVOICE_RECEIPT' AND ${t.deltaMicro} > 0)
        OR (${t.entryType} IN ('SALE_DEPLETION','WASTE') AND ${t.deltaMicro} < 0)
        OR ${t.entryType} IN ('OPENING','AUDIT_ADJUSTMENT')`,
    ),
  ],
);

export const physicalCountSessions = pgTable(
  "physical_count_sessions",
  {
    id: id(),
    locationId: uuid("location_id").notNull().references(() => locations.id),
    submittedAt: timestamp("submitted_at", { withTimezone: true }).notNull(),
    status: countStatus("status").notNull().default("open"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("physical_count_sessions_loc_time_uq").on(t.locationId, t.submittedAt)],
);

export const physicalCountItems = pgTable(
  "physical_count_items",
  {
    id: id(),
    sessionId: uuid("session_id").notNull().references(() => physicalCountSessions.id),
    ingredientId: uuid("ingredient_id").notNull().references(() => ingredients.id),
    countedMicro: big("counted_micro").notNull(),
  },
  (t) => [
    uniqueIndex("physical_count_items_session_ing_uq").on(t.sessionId, t.ingredientId),
    check("physical_count_items_nonneg", sql`${t.countedMicro} >= 0`),
  ],
);

export const weeklyAudits = pgTable(
  "weekly_audits",
  {
    id: id(),
    locationId: uuid("location_id").notNull().references(() => locations.id),
    weekStart: date("week_start").notNull(),
    openingCountSessionId: uuid("opening_count_session_id").notNull().references(() => physicalCountSessions.id),
    closingCountSessionId: uuid("closing_count_session_id").notNull().references(() => physicalCountSessions.id),
    status: auditStatus("status").notNull().default("DRAFT"),
    totalVarianceCents: big("total_variance_cents").notNull().default(0),
    lockedAt: timestamp("locked_at", { withTimezone: true }),
    /** Plain uuid for now: no users table yet (add FK in the auth milestone). */
    lockedByUserId: uuid("locked_by_user_id"),
    createdAt: createdAt(),
  },
  (t) => [
    check(
      "weekly_audits_lock_fields",
      sql`(${t.status} = 'LOCKED') = (${t.lockedAt} IS NOT NULL AND ${t.lockedByUserId} IS NOT NULL)`,
    ),
    uniqueIndex("weekly_audits_loc_week_uq").on(t.locationId, t.weekStart),
    check("weekly_audits_distinct_sessions", sql`${t.openingCountSessionId} <> ${t.closingCountSessionId}`),
  ],
);

export const weeklyAuditLines = pgTable(
  "weekly_audit_lines",
  {
    id: id(),
    auditId: uuid("audit_id").notNull().references(() => weeklyAudits.id),
    ingredientId: uuid("ingredient_id").notNull().references(() => ingredients.id),
    openingMicro: big("opening_micro").notNull(),
    deliveriesMicro: big("deliveries_micro").notNull(),
    theoreticalUsageMicro: big("theoretical_usage_micro").notNull(),
    expectedClosingMicro: big("expected_closing_micro").notNull(),
    actualClosingMicro: big("actual_closing_micro").notNull(),
    /** actual - expected; negative = shrink/loss. */
    varianceMicro: big("variance_micro").notNull(),
    varianceCents: big("variance_cents").notNull(),
    /** Unexplained variance vs the ingredient's tolerance_bps at audit time. */
    status: auditLineStatus("status").notNull(),
    rank: integer("rank").notNull(),
  },
  (t) => [
    uniqueIndex("weekly_audit_lines_audit_ing_uq").on(t.auditId, t.ingredientId),
    uniqueIndex("weekly_audit_lines_audit_rank_uq").on(t.auditId, t.rank),
    check("weekly_audit_lines_rank_pos", sql`${t.rank} > 0`),
    check("weekly_audit_lines_usage_nonneg", sql`${t.theoreticalUsageMicro} >= 0`),
  ],
);
