-- inventory_ledger is append-only: reject UPDATE and DELETE (and TRUNCATE).
CREATE OR REPLACE FUNCTION inventory_ledger_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'inventory_ledger is append-only (% rejected)', TG_OP;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS inventory_ledger_no_mutation ON inventory_ledger;
CREATE TRIGGER inventory_ledger_no_mutation
  BEFORE UPDATE OR DELETE ON inventory_ledger
  FOR EACH ROW EXECUTE FUNCTION inventory_ledger_append_only();

DROP TRIGGER IF EXISTS inventory_ledger_no_truncate ON inventory_ledger;
CREATE TRIGGER inventory_ledger_no_truncate
  BEFORE TRUNCATE ON inventory_ledger
  FOR EACH STATEMENT EXECUTE FUNCTION inventory_ledger_append_only();
