BEGIN;

SET LOCAL lock_timeout = '5s';

LOCK TABLE "customer", "sale" IN SHARE ROW EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "sale" s
    JOIN "customer" c ON c."id" = s."customerId"
    WHERE c."workspaceId" <> s."workspaceId"
  ) THEN
    RAISE check_violation USING MESSAGE = 'Cannot enforce sale customer links while sales reference customers in another workspace';
  END IF;
END;
$$;

CREATE INDEX "sale_customerId_idx" ON "sale"("customerId");
CREATE UNIQUE INDEX "customer_id_workspaceId_key" ON "customer"("id", "workspaceId");

ALTER TABLE "sale"
  DROP CONSTRAINT "sale_customerId_fkey",
  ADD CONSTRAINT "sale_customerId_fkey"
    FOREIGN KEY ("customerId", "workspaceId") REFERENCES "customer"("id", "workspaceId")
    ON DELETE NO ACTION ON UPDATE NO ACTION;

CREATE FUNCTION require_sale_customer() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW."customerId" IS NOT DISTINCT FROM OLD."customerId"
       AND NEW."workspaceId" = OLD."workspaceId" THEN
      RETURN NEW;
    END IF;
  END IF;

  IF NEW."customerId" IS NULL THEN
    RAISE check_violation USING MESSAGE = 'New sales and customer changes require a customer';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER require_sale_customer
  BEFORE INSERT OR UPDATE OF "customerId", "workspaceId" ON "sale"
  FOR EACH ROW EXECUTE FUNCTION require_sale_customer();

COMMIT;
