-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "Currency" AS ENUM ('ISK', 'EUR', 'USD', 'GBP', 'DKK', 'NOK', 'SEK');

-- CreateEnum
CREATE TYPE "PaymentStatus" AS ENUM ('CHALLENGE', 'AUTHENTICATED', 'AUTHORIZED', 'AUTHENTICATION_FAILED', 'DECLINED', 'FAILED');

-- CreateTable
CREATE TABLE "payment_links" (
    "id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT,
    "amount" INTEGER NOT NULL,
    "currency" "Currency" NOT NULL DEFAULT 'ISK',
    "reference" TEXT,
    "email" TEXT,
    "expires_at" TIMESTAMP(3),
    "paid_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "payment_links_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payments" (
    "id" TEXT NOT NULL,
    "payable_kind" TEXT NOT NULL,
    "payable_id" TEXT NOT NULL,
    "payment_link_id" TEXT,
    "status" "PaymentStatus" NOT NULL,
    "amount" INTEGER NOT NULL,
    "currency" "Currency" NOT NULL,
    "merchant_reference" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "customer" JSONB NOT NULL,
    "card_fingerprint" TEXT NOT NULL,
    "card_brand" TEXT,
    "threeds_authentication_id" TEXT,
    "threeds_transaction_id" TEXT,
    "threeds_result" JSONB,
    "verifone_transaction_id" TEXT,
    "verifone_response" JSONB,
    "error" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "payments_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "payments_payable_kind_payable_id_idx" ON "payments"("payable_kind", "payable_id");

-- AddForeignKey
ALTER TABLE "payments" ADD CONSTRAINT "payments_payment_link_id_fkey" FOREIGN KEY ("payment_link_id") REFERENCES "payment_links"("id") ON DELETE SET NULL ON UPDATE CASCADE;

