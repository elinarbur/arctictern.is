-- AlterTable
ALTER TABLE "document_signatures" ADD COLUMN     "evidence_page" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "ip" TEXT,
ADD COLUMN     "user_agent" TEXT;
