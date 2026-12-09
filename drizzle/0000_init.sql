CREATE TYPE "public"."import_batch_status" AS ENUM('pending', 'applied', 'failed');--> statement-breakpoint
CREATE TYPE "public"."ingredient_unit" AS ENUM('g', 'ml', 'ea');--> statement-breakpoint
CREATE TYPE "public"."ledger_movement_type" AS ENUM('purchase', 'sale', 'waste', 'adjustment', 'audit_adjustment');--> statement-breakpoint
CREATE TYPE "public"."modifier_action" AS ENUM('REPLACE', 'ADD', 'REMOVE');--> statement-breakpoint
CREATE TYPE "public"."weekly_audit_status" AS ENUM('open', 'counted', 'posted');--> statement-breakpoint
CREATE TABLE "import_batches" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"location_id" uuid NOT NULL,
	"file_name" text NOT NULL,
	"file_hash" text NOT NULL,
	"status" "import_batch_status" DEFAULT 'pending' NOT NULL,
	"row_count" integer,
	"imported_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "import_batches_row_count_nonnegative" CHECK ("import_batches"."row_count" IS NULL OR "import_batches"."row_count" >= 0)
);
--> statement-breakpoint
CREATE TABLE "ingredients" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"unit" "ingredient_unit" NOT NULL,
	"cost_micro_cents_per_base_unit" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ingredients_cost_nonnegative" CHECK ("ingredients"."cost_micro_cents_per_base_unit" >= 0)
);
--> statement-breakpoint
CREATE TABLE "inventory_ledger" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"location_id" uuid NOT NULL,
	"ingredient_id" uuid NOT NULL,
	"qty_micro" bigint NOT NULL,
	"movement_type" "ledger_movement_type" NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"import_batch_id" uuid,
	"external_line_id" text,
	"pos_menu_item_id" uuid,
	"weekly_audit_id" uuid,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inventory_ledger_qty_nonzero" CHECK ("inventory_ledger"."qty_micro" <> 0),
	CONSTRAINT "inventory_ledger_external_line_nonempty" CHECK ("inventory_ledger"."external_line_id" IS NULL OR length("inventory_ledger"."external_line_id") > 0),
	CONSTRAINT "inventory_ledger_sale_requires_external_line" CHECK ("inventory_ledger"."movement_type" <> 'sale' OR "inventory_ledger"."external_line_id" IS NOT NULL),
	CONSTRAINT "inventory_ledger_external_line_requires_batch" CHECK ((
        "inventory_ledger"."external_line_id" IS NULL AND "inventory_ledger"."import_batch_id" IS NULL
      ) OR (
        "inventory_ledger"."external_line_id" IS NOT NULL AND "inventory_ledger"."import_batch_id" IS NOT NULL
      ))
);
--> statement-breakpoint
CREATE TABLE "locations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"timezone" text DEFAULT 'America/Los_Angeles' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "modifier_rules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"location_id" uuid NOT NULL,
	"pos_menu_item_id" uuid,
	"name" text NOT NULL,
	"action" "modifier_action" NOT NULL,
	"from_ingredient_id" uuid,
	"to_ingredient_id" uuid,
	"qty_micro" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "modifier_rules_action_shape" CHECK ((
        "modifier_rules"."action" = 'REPLACE'
        AND "modifier_rules"."from_ingredient_id" IS NOT NULL
        AND "modifier_rules"."to_ingredient_id" IS NOT NULL
        AND "modifier_rules"."from_ingredient_id" <> "modifier_rules"."to_ingredient_id"
        AND ("modifier_rules"."qty_micro" IS NULL OR "modifier_rules"."qty_micro" > 0)
      ) OR (
        "modifier_rules"."action" = 'ADD'
        AND "modifier_rules"."from_ingredient_id" IS NULL
        AND "modifier_rules"."to_ingredient_id" IS NOT NULL
        AND "modifier_rules"."qty_micro" IS NOT NULL
        AND "modifier_rules"."qty_micro" > 0
      ) OR (
        "modifier_rules"."action" = 'REMOVE'
        AND "modifier_rules"."from_ingredient_id" IS NOT NULL
        AND "modifier_rules"."to_ingredient_id" IS NULL
        AND ("modifier_rules"."qty_micro" IS NULL OR "modifier_rules"."qty_micro" > 0)
      ))
);
--> statement-breakpoint
CREATE TABLE "pos_menu_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"location_id" uuid NOT NULL,
	"name" text NOT NULL,
	"size_label" text NOT NULL,
	"price_cents" bigint NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pos_menu_items_price_nonnegative" CHECK ("pos_menu_items"."price_cents" >= 0)
);
--> statement-breakpoint
CREATE TABLE "recipe_lines" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"pos_menu_item_id" uuid NOT NULL,
	"ingredient_id" uuid NOT NULL,
	"qty_micro" bigint NOT NULL,
	CONSTRAINT "recipe_lines_qty_positive" CHECK ("recipe_lines"."qty_micro" > 0)
);
--> statement-breakpoint
CREATE TABLE "weekly_audit_lines" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"weekly_audit_id" uuid NOT NULL,
	"ingredient_id" uuid NOT NULL,
	"expected_qty_micro" bigint NOT NULL,
	"counted_qty_micro" bigint NOT NULL,
	"variance_qty_micro" bigint NOT NULL,
	"unit_cost_micro_cents" bigint NOT NULL,
	"variance_cents" bigint NOT NULL,
	CONSTRAINT "weekly_audit_lines_counted_nonnegative" CHECK ("weekly_audit_lines"."counted_qty_micro" >= 0),
	CONSTRAINT "weekly_audit_lines_variance_qty_identity" CHECK ("weekly_audit_lines"."variance_qty_micro" = "weekly_audit_lines"."counted_qty_micro" - "weekly_audit_lines"."expected_qty_micro"),
	CONSTRAINT "weekly_audit_lines_unit_cost_nonnegative" CHECK ("weekly_audit_lines"."unit_cost_micro_cents" >= 0)
);
--> statement-breakpoint
CREATE TABLE "weekly_audits" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"location_id" uuid NOT NULL,
	"week_start" date NOT NULL,
	"status" "weekly_audit_status" DEFAULT 'open' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"posted_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "import_batches" ADD CONSTRAINT "import_batches_location_id_locations_id_fk" FOREIGN KEY ("location_id") REFERENCES "public"."locations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_ledger" ADD CONSTRAINT "inventory_ledger_location_id_locations_id_fk" FOREIGN KEY ("location_id") REFERENCES "public"."locations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_ledger" ADD CONSTRAINT "inventory_ledger_ingredient_id_ingredients_id_fk" FOREIGN KEY ("ingredient_id") REFERENCES "public"."ingredients"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_ledger" ADD CONSTRAINT "inventory_ledger_import_batch_id_import_batches_id_fk" FOREIGN KEY ("import_batch_id") REFERENCES "public"."import_batches"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_ledger" ADD CONSTRAINT "inventory_ledger_pos_menu_item_id_pos_menu_items_id_fk" FOREIGN KEY ("pos_menu_item_id") REFERENCES "public"."pos_menu_items"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_ledger" ADD CONSTRAINT "inventory_ledger_weekly_audit_id_weekly_audits_id_fk" FOREIGN KEY ("weekly_audit_id") REFERENCES "public"."weekly_audits"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "modifier_rules" ADD CONSTRAINT "modifier_rules_location_id_locations_id_fk" FOREIGN KEY ("location_id") REFERENCES "public"."locations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "modifier_rules" ADD CONSTRAINT "modifier_rules_pos_menu_item_id_pos_menu_items_id_fk" FOREIGN KEY ("pos_menu_item_id") REFERENCES "public"."pos_menu_items"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "modifier_rules" ADD CONSTRAINT "modifier_rules_from_ingredient_id_ingredients_id_fk" FOREIGN KEY ("from_ingredient_id") REFERENCES "public"."ingredients"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "modifier_rules" ADD CONSTRAINT "modifier_rules_to_ingredient_id_ingredients_id_fk" FOREIGN KEY ("to_ingredient_id") REFERENCES "public"."ingredients"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos_menu_items" ADD CONSTRAINT "pos_menu_items_location_id_locations_id_fk" FOREIGN KEY ("location_id") REFERENCES "public"."locations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recipe_lines" ADD CONSTRAINT "recipe_lines_pos_menu_item_id_pos_menu_items_id_fk" FOREIGN KEY ("pos_menu_item_id") REFERENCES "public"."pos_menu_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recipe_lines" ADD CONSTRAINT "recipe_lines_ingredient_id_ingredients_id_fk" FOREIGN KEY ("ingredient_id") REFERENCES "public"."ingredients"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "weekly_audit_lines" ADD CONSTRAINT "weekly_audit_lines_weekly_audit_id_weekly_audits_id_fk" FOREIGN KEY ("weekly_audit_id") REFERENCES "public"."weekly_audits"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "weekly_audit_lines" ADD CONSTRAINT "weekly_audit_lines_ingredient_id_ingredients_id_fk" FOREIGN KEY ("ingredient_id") REFERENCES "public"."ingredients"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "weekly_audits" ADD CONSTRAINT "weekly_audits_location_id_locations_id_fk" FOREIGN KEY ("location_id") REFERENCES "public"."locations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "import_batches_file_hash_uq" ON "import_batches" USING btree ("file_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "ingredients_name_uq" ON "ingredients" USING btree ("name");--> statement-breakpoint
CREATE UNIQUE INDEX "inventory_ledger_location_external_line_ingredient_uq" ON "inventory_ledger" USING btree ("location_id","external_line_id","ingredient_id");--> statement-breakpoint
CREATE INDEX "inventory_ledger_location_ingredient_occurred_idx" ON "inventory_ledger" USING btree ("location_id","ingredient_id","occurred_at");--> statement-breakpoint
CREATE UNIQUE INDEX "locations_name_uq" ON "locations" USING btree ("name");--> statement-breakpoint
CREATE UNIQUE INDEX "modifier_rules_location_name_uq" ON "modifier_rules" USING btree ("location_id","name");--> statement-breakpoint
CREATE UNIQUE INDEX "pos_menu_items_location_name_size_uq" ON "pos_menu_items" USING btree ("location_id","name","size_label");--> statement-breakpoint
CREATE UNIQUE INDEX "recipe_lines_item_ingredient_uq" ON "recipe_lines" USING btree ("pos_menu_item_id","ingredient_id");--> statement-breakpoint
CREATE UNIQUE INDEX "weekly_audit_lines_audit_ingredient_uq" ON "weekly_audit_lines" USING btree ("weekly_audit_id","ingredient_id");--> statement-breakpoint
CREATE UNIQUE INDEX "weekly_audits_location_week_uq" ON "weekly_audits" USING btree ("location_id","week_start");