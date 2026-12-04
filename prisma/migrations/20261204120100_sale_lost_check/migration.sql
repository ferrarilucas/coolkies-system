SET LOCAL lock_timeout = '5s';

ALTER TABLE "sale"
  ADD CONSTRAINT "sale_lost_at_matches_status"
  CHECK (("status" = 'LOST') = ("lostAt" IS NOT NULL));
