\set ON_ERROR_STOP on

SELECT 'sale_lost_test_' || pg_backend_pid() AS test_schema \gset
CREATE SCHEMA :"test_schema";
SET search_path TO :"test_schema";

CREATE TYPE "SaleStatus" AS ENUM ('PAID', 'PENDING');
CREATE TABLE "sale" (
  "id" text PRIMARY KEY,
  "status" "SaleStatus" NOT NULL DEFAULT 'PAID'
);

INSERT INTO "sale" VALUES ('legacy-paid', 'PAID'), ('legacy-pending', 'PENDING');

BEGIN;
\ir ../migrations/20261204120000_sale_lost_status/migration.sql
COMMIT;

BEGIN;
\ir ../migrations/20261204120100_sale_lost_check/migration.sql
COMMIT;

DO $$
BEGIN
  IF current_setting('lock_timeout') <> '0' THEN
    RAISE EXCEPTION 'lock_timeout must not leak out of the migration transaction';
  END IF;

  IF (SELECT count(*) FROM "sale" WHERE "lostAt" IS NULL) <> 2 THEN
    RAISE EXCEPTION 'Legacy sales must keep lostAt empty';
  END IF;

  UPDATE "sale" SET "status" = 'LOST', "lostAt" = now() WHERE "id" = 'legacy-pending';

  BEGIN
    UPDATE "sale" SET "lostAt" = NULL WHERE "id" = 'legacy-pending';
    RAISE EXCEPTION 'A lost sale must keep lostAt';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  BEGIN
    UPDATE "sale" SET "status" = 'PENDING' WHERE "id" = 'legacy-pending';
    RAISE EXCEPTION 'Reopening a sale must clear lostAt';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  BEGIN
    UPDATE "sale" SET "lostAt" = now() WHERE "id" = 'legacy-paid';
    RAISE EXCEPTION 'Only lost sales may have lostAt';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  BEGIN
    INSERT INTO "sale" VALUES ('new-lost', 'LOST');
    RAISE EXCEPTION 'A sale cannot be created lost without lostAt';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  UPDATE "sale" SET "status" = 'PENDING', "lostAt" = NULL WHERE "id" = 'legacy-pending';
  UPDATE "sale" SET "status" = 'LOST', "lostAt" = now() WHERE "id" = 'legacy-pending';
  IF NOT EXISTS (SELECT 1 FROM "sale" WHERE "id" = 'legacy-pending' AND "status" = 'LOST' AND "lostAt" IS NOT NULL) THEN
    RAISE EXCEPTION 'A reopened sale must be markable as lost again';
  END IF;
END;
$$;

DROP SCHEMA :"test_schema" CASCADE;
