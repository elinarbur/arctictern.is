-- CreateEnum
CREATE TYPE "ApiCredentialKind" AS ENUM ('CLIENT_CERTIFICATE', 'ATTRIBUTE_CERTIFICATE');

-- CreateTable
CREATE TABLE "api_authorities" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "certificate" TEXT NOT NULL,
    "private_key" TEXT NOT NULL,
    "key_id" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "not_after" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "api_authorities_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "api_credentials" (
    "id" TEXT NOT NULL,
    "kind" "ApiCredentialKind" NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "authority_id" TEXT NOT NULL,
    "holder_dn" TEXT NOT NULL,
    "roles" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "groups" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "audience" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "serial" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "key_id" TEXT,
    "certificate" TEXT,
    "key_source" TEXT,
    "allow_mtls" BOOLEAN NOT NULL DEFAULT false,
    "allow_signed" BOOLEAN NOT NULL DEFAULT false,
    "not_before" TIMESTAMP(3) NOT NULL,
    "not_after" TIMESTAMP(3) NOT NULL,
    "revoked_at" TIMESTAMP(3),
    "last_used_at" TIMESTAMP(3),
    "last_used_via" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_by" TEXT,

    CONSTRAINT "api_credentials_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "api_authorities_key_id_key" ON "api_authorities"("key_id");

-- CreateIndex
CREATE UNIQUE INDEX "api_credentials_serial_key" ON "api_credentials"("serial");

-- CreateIndex
CREATE UNIQUE INDEX "api_credentials_fingerprint_key" ON "api_credentials"("fingerprint");

-- CreateIndex
CREATE UNIQUE INDEX "api_credentials_key_id_key" ON "api_credentials"("key_id");

-- CreateIndex
CREATE INDEX "api_credentials_authority_id_idx" ON "api_credentials"("authority_id");

-- AddForeignKey
ALTER TABLE "api_credentials" ADD CONSTRAINT "api_credentials_authority_id_fkey" FOREIGN KEY ("authority_id") REFERENCES "api_authorities"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

