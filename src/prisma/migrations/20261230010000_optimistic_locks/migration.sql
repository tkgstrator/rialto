-- Monotonic optimistic-concurrency counters for admin edits
ALTER TABLE "AccessToken" ADD COLUMN "version" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "ModelRoute" ADD COLUMN "version" INTEGER NOT NULL DEFAULT 0;

-- Tells the row that ended a request from the billed attempts before it.
-- Existing rows cannot be told apart and keep counting as one request each.
ALTER TABLE "RequestLog" ADD COLUMN "isTerminal" BOOLEAN NOT NULL DEFAULT true;
