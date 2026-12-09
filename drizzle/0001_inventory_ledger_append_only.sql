-- inventory_ledger is append-only. Drizzle Kit does not emit triggers, so this
-- custom migration installs the database rule: UPDATE, DELETE, and TRUNCATE fail.
CREATE OR REPLACE FUNCTION inventory_ledger_reject_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  RAISE EXCEPTION 'inventory_ledger is append-only; % is not permitted', TG_OP;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER inventory_ledger_append_only
BEFORE UPDATE OR DELETE ON inventory_ledger
FOR EACH ROW
EXECUTE FUNCTION inventory_ledger_reject_mutation();
--> statement-breakpoint
CREATE TRIGGER inventory_ledger_no_truncate
BEFORE TRUNCATE ON inventory_ledger
FOR EACH STATEMENT
EXECUTE FUNCTION inventory_ledger_reject_mutation();
--> statement-breakpoint
COMMENT ON TABLE inventory_ledger IS 'Append-only inventory movements. UPDATE, DELETE, and TRUNCATE are rejected by trigger.';
