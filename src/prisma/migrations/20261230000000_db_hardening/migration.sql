-- Monotonic optimistic-concurrency counter for Account updates
ALTER TABLE "Account" ADD COLUMN "version" INTEGER NOT NULL DEFAULT 0;

-- Partial index for account-pinned route target lookups without indexing NULL rows
CREATE INDEX "ModelRouteTarget_accountId_idx" ON "ModelRouteTarget"("accountId") WHERE "accountId" IS NOT NULL;

-- Retention-pruning index for AccountQuotaSnapshot.capturedAt range scans
CREATE INDEX "AccountQuotaSnapshot_capturedAt_idx" ON "AccountQuotaSnapshot"("capturedAt");

-- Enforce non-negative priorities and positive rate limits at the database level.
-- Prisma executes each migration.sql inside a single transaction, so ADD CONSTRAINT
-- and VALIDATE CONSTRAINT hold the table lock until COMMIT; this validates existing
-- rows atomically during deploy before accepting new writes.
ALTER TABLE "Account" ADD CONSTRAINT "Account_priority_nonneg" CHECK ("priority" >= 0) NOT VALID;
ALTER TABLE "Account" VALIDATE CONSTRAINT "Account_priority_nonneg";

ALTER TABLE "AccessToken" ADD CONSTRAINT "AccessToken_rpm_pos" CHECK ("rpmLimit" IS NULL OR "rpmLimit" > 0) NOT VALID;
ALTER TABLE "AccessToken" VALIDATE CONSTRAINT "AccessToken_rpm_pos";

ALTER TABLE "AccessToken" ADD CONSTRAINT "AccessToken_tpm_pos" CHECK ("tpmLimit" IS NULL OR "tpmLimit" > 0) NOT VALID;
ALTER TABLE "AccessToken" VALIDATE CONSTRAINT "AccessToken_tpm_pos";
