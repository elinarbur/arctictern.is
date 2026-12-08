-- AlterTable
ALTER TABLE "signing_certificates" ADD COLUMN     "organization_id" TEXT,
ADD COLUMN     "person_id" TEXT;

-- AlterTable: evidence_page (boolean) becomes evidence_kind ("signature", "seal" or null)
ALTER TABLE "document_signatures" ADD COLUMN     "evidence_kind" TEXT;
UPDATE "document_signatures" SET "evidence_kind" = 'signature' WHERE "evidence_page";
ALTER TABLE "document_signatures" DROP COLUMN "evidence_page";
