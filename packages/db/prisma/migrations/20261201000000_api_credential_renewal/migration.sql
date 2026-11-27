-- AlterTable
ALTER TABLE "api_credentials" ADD COLUMN     "allow_renew" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "renew_days" INTEGER NOT NULL DEFAULT 14,
ADD COLUMN     "renewed_from_id" TEXT;
