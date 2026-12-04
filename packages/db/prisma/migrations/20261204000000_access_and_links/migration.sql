-- CreateEnum
CREATE TYPE "AccessRuleAction" AS ENUM ('ALLOW', 'AUTH');

-- CreateEnum
CREATE TYPE "LinkEncryption" AS ENUM ('NONE', 'SERVER_KEY', 'OWN_KEY');

-- CreateEnum
CREATE TYPE "UploadFileState" AS ENUM ('UPLOADING', 'COMPLETE');

-- CreateEnum
CREATE TYPE "SecretDirection" AS ENUM ('REQUEST', 'SHARE');

-- CreateTable
CREATE TABLE "access_rules" (
    "id" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "pattern" TEXT NOT NULL,
    "action" "AccessRuleAction" NOT NULL,
    "credential_ids" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "realm" TEXT,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "note" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "access_rules_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "access_credentials" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "username" TEXT NOT NULL,
    "password_hash" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "access_credentials_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "upload_links" (
    "id" TEXT NOT NULL,
    "token" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "message" TEXT,
    "password_hash" TEXT,
    "expires_at" TIMESTAMP(3),
    "max_files" INTEGER,
    "max_file_bytes" BIGINT,
    "encryption" "LinkEncryption" NOT NULL DEFAULT 'NONE',
    "public_key" TEXT,
    "private_key_enc" TEXT,
    "closed_at" TIMESTAMP(3),
    "created_by" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "upload_links_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "upload_files" (
    "id" TEXT NOT NULL,
    "link_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "content_type" TEXT,
    "size" BIGINT NOT NULL DEFAULT 0,
    "encrypted" BOOLEAN NOT NULL DEFAULT false,
    "state" "UploadFileState" NOT NULL DEFAULT 'UPLOADING',
    "storage_key" TEXT NOT NULL,
    "multipart_id" TEXT,
    "part_size" INTEGER,
    "uploader_ip" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completed_at" TIMESTAMP(3),

    CONSTRAINT "upload_files_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "secret_links" (
    "id" TEXT NOT NULL,
    "token" TEXT NOT NULL,
    "direction" "SecretDirection" NOT NULL,
    "label" TEXT NOT NULL,
    "message" TEXT,
    "password_hash" TEXT,
    "expires_at" TIMESTAMP(3),
    "encryption" "LinkEncryption" NOT NULL DEFAULT 'SERVER_KEY',
    "public_key" TEXT,
    "private_key_enc" TEXT,
    "ciphertext" TEXT,
    "max_views" INTEGER NOT NULL DEFAULT 1,
    "views" INTEGER NOT NULL DEFAULT 0,
    "failed_passwords" INTEGER NOT NULL DEFAULT 0,
    "submitted_at" TIMESTAMP(3),
    "submitted_ip" TEXT,
    "last_viewed_at" TIMESTAMP(3),
    "burned_at" TIMESTAMP(3),
    "created_by" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "secret_links_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "upload_links_token_key" ON "upload_links"("token");

-- CreateIndex
CREATE INDEX "upload_files_link_id_idx" ON "upload_files"("link_id");

-- CreateIndex
CREATE UNIQUE INDEX "secret_links_token_key" ON "secret_links"("token");

-- AddForeignKey
ALTER TABLE "upload_files" ADD CONSTRAINT "upload_files_link_id_fkey" FOREIGN KEY ("link_id") REFERENCES "upload_links"("id") ON DELETE CASCADE ON UPDATE CASCADE;

