-- CreateEnum
CREATE TYPE "ApiAuthorityKind" AS ENUM ('SELF_SIGNED', 'EXTERNAL');

-- AlterTable
ALTER TABLE "api_authorities" ADD COLUMN     "chain" TEXT,
ADD COLUMN     "csr" TEXT,
ADD COLUMN     "is_default" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "key_type" TEXT,
ADD COLUMN     "kind" "ApiAuthorityKind" NOT NULL DEFAULT 'SELF_SIGNED',
ALTER COLUMN "certificate" DROP NOT NULL,
ALTER COLUMN "not_after" DROP NOT NULL;

-- AlterTable
ALTER TABLE "api_credentials" ADD COLUMN     "token" TEXT;


-- At most one default CA.
CREATE UNIQUE INDEX "api_authorities_one_default" ON "api_authorities" ("is_default") WHERE "is_default";

-- Data: the newest active CA (the one that's been issuing) becomes the default.
UPDATE "api_authorities" SET "is_default" = true
WHERE "id" = (SELECT "id" FROM "api_authorities" WHERE "active" ORDER BY "created_at" DESC LIMIT 1);
