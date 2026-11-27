\set ON_ERROR_STOP on

SELECT 'sale_customer_test_' || pg_backend_pid() AS test_schema \gset
CREATE SCHEMA :"test_schema";
SET search_path TO :"test_schema";

CREATE TABLE "workspace" ("id" text PRIMARY KEY);
CREATE TABLE "customer" (
  "id" text PRIMARY KEY,
  "workspaceId" text NOT NULL REFERENCES "workspace"("id") ON DELETE CASCADE
);
CREATE TABLE "sale" (
  "id" text PRIMARY KEY,
  "workspaceId" text NOT NULL REFERENCES "workspace"("id") ON DELETE CASCADE,
  "customerId" text CONSTRAINT "sale_customerId_fkey" REFERENCES "customer"("id") ON DELETE SET NULL,
  "paidAt" timestamp
);

INSERT INTO "workspace" VALUES ('local'), ('other');
INSERT INTO "customer" VALUES ('client', 'local'), ('unlinked', 'local'), ('other-client', 'other');
INSERT INTO "sale" ("id", "workspaceId", "customerId")
  VALUES ('legacy', 'local', NULL), ('linked', 'local', 'client');

INSERT INTO "sale" ("id", "workspaceId", "customerId") VALUES ('cross-legacy', 'local', 'other-client');
BEGIN;
\set ON_ERROR_STOP off
\ir ../migrations/20261127173000_require_sale_customer/migration.sql
\set ON_ERROR_STOP on
ROLLBACK;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'sale_customerId_idx')
     OR (SELECT array_length(conkey, 1) FROM pg_constraint
         WHERE conname = 'sale_customerId_fkey' AND connamespace = current_schema()::regnamespace) <> 1 THEN
    RAISE EXCEPTION 'Cross-workspace links must abort the migration without partial changes';
  END IF;
END;
$$;

DELETE FROM "sale" WHERE "id" = 'cross-legacy';

BEGIN;
\ir ../migrations/20261127173000_require_sale_customer/migration.sql
COMMIT;

DO $$
BEGIN
  UPDATE "sale" SET "paidAt" = now() WHERE "id" = 'legacy';
  IF NOT EXISTS (SELECT 1 FROM "sale" WHERE "id" = 'legacy' AND "paidAt" IS NOT NULL AND "customerId" IS NULL) THEN
    RAISE EXCEPTION 'Legacy payments must remain writable';
  END IF;

  BEGIN
    INSERT INTO "sale" ("id", "workspaceId") VALUES ('new-unlinked', 'local');
    RAISE EXCEPTION 'New sales must require a customer';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  BEGIN
    INSERT INTO "sale" ("id", "workspaceId", "customerId") VALUES ('cross', 'local', 'other-client');
    RAISE EXCEPTION 'Sales must reference a customer from their workspace';
  EXCEPTION WHEN foreign_key_violation THEN
    NULL;
  END;

  UPDATE "sale" SET "customerId" = 'client' WHERE "id" = 'legacy';
  BEGIN
    UPDATE "sale" SET "customerId" = NULL WHERE "id" = 'legacy';
    RAISE EXCEPTION 'Existing customer links must be preserved';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  BEGIN
    DELETE FROM "customer" WHERE "id" = 'client';
    RAISE EXCEPTION 'A customer with sales must be protected against deletion';
  EXCEPTION WHEN foreign_key_violation THEN
    NULL;
  END;

  BEGIN
    UPDATE "customer" SET "workspaceId" = 'other' WHERE "id" = 'client';
    RAISE EXCEPTION 'A linked customer must stay in the sale workspace';
  EXCEPTION WHEN foreign_key_violation THEN
    NULL;
  END;

  DELETE FROM "customer" WHERE "id" = 'unlinked';
  DELETE FROM "workspace" WHERE "id" = 'local';
  IF EXISTS (SELECT 1 FROM "sale") OR EXISTS (SELECT 1 FROM "customer" WHERE "workspaceId" = 'local') THEN
    RAISE EXCEPTION 'Workspace deletion must cascade to its sales and customers';
  END IF;
END;
$$;

DROP SCHEMA :"test_schema" CASCADE;
