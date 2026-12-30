-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "AccountKind" AS ENUM ('api_key', 'cli_harness');

-- CreateEnum
CREATE TYPE "Vendor" AS ENUM ('anthropic', 'openai', 'gemini', 'openai_compat', 'claude_cli', 'codex_cli', 'agy_cli');

-- CreateEnum
CREATE TYPE "AuthStatus" AS ENUM ('unknown', 'live', 'invalid');

-- CreateEnum
CREATE TYPE "Modality" AS ENUM ('chat', 'image');

-- CreateTable
CREATE TABLE "Account" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "kind" "AccountKind" NOT NULL,
    "vendor" "Vendor" NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "priority" INTEGER NOT NULL DEFAULT 100,
    "baseUrl" TEXT,
    "secretEnc" TEXT,
    "configDir" TEXT,
    "authStatus" "AuthStatus" NOT NULL DEFAULT 'unknown',
    "authError" TEXT,
    "authCheckedAt" TIMESTAMP(3),
    "cooldownUntil" TIMESTAMP(3),
    "cooldownReason" TEXT,
    "consecutiveFailures" INTEGER NOT NULL DEFAULT 0,
    "quotaJson" JSONB,
    "quotaUpdatedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Account_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ModelRoute" (
    "id" TEXT NOT NULL,
    "modelName" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "modality" "Modality" NOT NULL DEFAULT 'chat',
    "supportsTools" BOOLEAN NOT NULL DEFAULT true,
    "inputPer1M" DOUBLE PRECISION,
    "outputPer1M" DOUBLE PRECISION,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ModelRoute_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ModelRouteTarget" (
    "id" TEXT NOT NULL,
    "routeId" TEXT NOT NULL,
    "vendor" "Vendor" NOT NULL,
    "accountId" TEXT,
    "upstreamModel" TEXT NOT NULL,
    "priority" INTEGER NOT NULL DEFAULT 100,
    "enabled" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "ModelRouteTarget_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AccessToken" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "prefix" TEXT NOT NULL,
    "restrictModels" BOOLEAN NOT NULL DEFAULT false,
    "allowedModels" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "rpmLimit" INTEGER,
    "tpmLimit" INTEGER,
    "lastUsedAt" TIMESTAMP(3),
    "requestCount" INTEGER NOT NULL DEFAULT 0,
    "rotatedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AccessToken_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RequestLog" (
    "id" TEXT NOT NULL,
    "accessTokenId" TEXT,
    "accountId" TEXT,
    "vendor" "Vendor" NOT NULL,
    "requestedModel" TEXT NOT NULL,
    "upstreamModel" TEXT NOT NULL,
    "surface" TEXT NOT NULL,
    "modality" "Modality" NOT NULL DEFAULT 'chat',
    "status" INTEGER NOT NULL,
    "failoverCount" INTEGER NOT NULL DEFAULT 0,
    "inputTokens" INTEGER NOT NULL DEFAULT 0,
    "outputTokens" INTEGER NOT NULL DEFAULT 0,
    "cacheReadTokens" INTEGER NOT NULL DEFAULT 0,
    "cacheWriteTokens" INTEGER NOT NULL DEFAULT 0,
    "costUsd" DOUBLE PRECISION,
    "durationMs" INTEGER NOT NULL,
    "errorCode" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RequestLog_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AccountQuotaSnapshot" (
    "id" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "windowKey" TEXT NOT NULL,
    "utilizationPct" DOUBLE PRECISION NOT NULL,
    "resetAt" TIMESTAMP(3),
    "capturedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AccountQuotaSnapshot_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Account_name_key" ON "Account"("name");

-- CreateIndex
CREATE INDEX "Account_vendor_enabled_priority_idx" ON "Account"("vendor", "enabled", "priority");

-- CreateIndex
CREATE UNIQUE INDEX "ModelRoute_modelName_key" ON "ModelRoute"("modelName");

-- CreateIndex
CREATE UNIQUE INDEX "ModelRouteTarget_routeId_vendor_upstreamModel_key" ON "ModelRouteTarget"("routeId", "vendor", "upstreamModel");

-- CreateIndex
CREATE UNIQUE INDEX "AccessToken_tokenHash_key" ON "AccessToken"("tokenHash");

-- CreateIndex
CREATE INDEX "RequestLog_createdAt_idx" ON "RequestLog"("createdAt");

-- CreateIndex
CREATE INDEX "RequestLog_accessTokenId_createdAt_idx" ON "RequestLog"("accessTokenId", "createdAt");

-- CreateIndex
CREATE INDEX "RequestLog_accountId_createdAt_idx" ON "RequestLog"("accountId", "createdAt");

-- CreateIndex
CREATE INDEX "RequestLog_requestedModel_createdAt_idx" ON "RequestLog"("requestedModel", "createdAt");

-- CreateIndex
CREATE INDEX "AccountQuotaSnapshot_accountId_windowKey_capturedAt_idx" ON "AccountQuotaSnapshot"("accountId", "windowKey", "capturedAt");

-- AddForeignKey
ALTER TABLE "ModelRouteTarget" ADD CONSTRAINT "ModelRouteTarget_routeId_fkey" FOREIGN KEY ("routeId") REFERENCES "ModelRoute"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AccountQuotaSnapshot" ADD CONSTRAINT "AccountQuotaSnapshot_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "Account"("id") ON DELETE CASCADE ON UPDATE CASCADE;
