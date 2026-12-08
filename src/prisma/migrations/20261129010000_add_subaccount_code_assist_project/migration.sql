-- The Cloud project an account is onboarded to on the Code Assist backend.
-- Managed plans answer with one at connect time; a Standard / Enterprise
-- seat answers with the operator's own project, typed in by hand. The quota
-- endpoint requires it, so an account without one has no quota reading.
ALTER TABLE "SubAccount" ADD COLUMN "codeAssistProjectId" TEXT;
