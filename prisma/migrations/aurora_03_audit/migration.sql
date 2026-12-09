-- CreateTable
CREATE TABLE "aurora_audit_log" (
    "audit_id" UUID NOT NULL,
    "user_id" UUID,
    "via" VARCHAR(20) NOT NULL,
    "grant_id" UUID,
    "action" VARCHAR(50) NOT NULL,
    "target_id" UUID,
    "detail" JSONB,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "aurora_audit_log_pkey" PRIMARY KEY ("audit_id")
);

-- CreateIndex
CREATE INDEX "aurora_audit_log_created_at_idx" ON "aurora_audit_log"("created_at");

-- CreateIndex
CREATE INDEX "aurora_audit_log_target_id_idx" ON "aurora_audit_log"("target_id");
