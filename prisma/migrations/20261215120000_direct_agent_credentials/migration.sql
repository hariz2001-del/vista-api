ALTER TABLE "agent_users" ALTER COLUMN "telegram_user_id" DROP NOT NULL;
ALTER TABLE "agent_keys" ADD COLUMN "direct_user_id" TEXT;

ALTER TABLE "agent_keys"
ADD CONSTRAINT "agent_keys_business_id_direct_user_id_fkey"
FOREIGN KEY ("business_id", "direct_user_id") REFERENCES "agent_users"("business_id", "id")
ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE UNIQUE INDEX "agent_keys_one_active_direct_key"
ON "agent_keys" ("business_id")
WHERE "direct_user_id" IS NOT NULL AND "revoked_at" IS NULL;
