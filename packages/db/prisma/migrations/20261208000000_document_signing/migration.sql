-- CreateTable
CREATE TABLE "signing_authorities" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "certificate" TEXT NOT NULL,
    "private_key" TEXT,
    "key_type" TEXT NOT NULL,
    "key_id" TEXT NOT NULL,
    "not_after" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_by" TEXT,

    CONSTRAINT "signing_authorities_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "signing_certificates" (
    "id" TEXT NOT NULL,
    "authority_id" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "common_name" TEXT NOT NULL,
    "organization" TEXT,
    "organizational_unit" TEXT,
    "email" TEXT,
    "certificate" TEXT NOT NULL,
    "private_key" TEXT,
    "key_type" TEXT,
    "serial" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "key_id" TEXT NOT NULL,
    "not_before" TIMESTAMP(3) NOT NULL,
    "not_after" TIMESTAMP(3) NOT NULL,
    "revoked_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_by" TEXT,

    CONSTRAINT "signing_certificates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "document_signatures" (
    "id" TEXT NOT NULL,
    "certificate_id" TEXT NOT NULL,
    "filename" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "sha256" TEXT NOT NULL,
    "format" TEXT NOT NULL,
    "signed_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "signed_by" TEXT,

    CONSTRAINT "document_signatures_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "signing_authorities_key_id_key" ON "signing_authorities"("key_id");

-- CreateIndex
CREATE UNIQUE INDEX "signing_certificates_fingerprint_key" ON "signing_certificates"("fingerprint");

-- CreateIndex
CREATE INDEX "signing_certificates_authority_id_idx" ON "signing_certificates"("authority_id");

-- CreateIndex
CREATE INDEX "document_signatures_certificate_id_idx" ON "document_signatures"("certificate_id");

-- AddForeignKey
ALTER TABLE "signing_certificates" ADD CONSTRAINT "signing_certificates_authority_id_fkey" FOREIGN KEY ("authority_id") REFERENCES "signing_authorities"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "document_signatures" ADD CONSTRAINT "document_signatures_certificate_id_fkey" FOREIGN KEY ("certificate_id") REFERENCES "signing_certificates"("id") ON DELETE CASCADE ON UPDATE CASCADE;
