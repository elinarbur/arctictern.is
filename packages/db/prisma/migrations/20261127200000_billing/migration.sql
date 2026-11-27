-- CreateEnum
CREATE TYPE "InvoiceStatus" AS ENUM ('DRAFT', 'SENT', 'PAID', 'CREDIT', 'CANCELLED');

-- CreateEnum
CREATE TYPE "InvoiceNumberSource" AS ENUM ('PAYDAY', 'LOCAL');

-- AlterTable
ALTER TABLE "payments" ADD COLUMN     "invoice_id" TEXT;

-- CreateTable
CREATE TABLE "customers" (
    "id" TEXT NOT NULL,
    "number" SERIAL NOT NULL,
    "name" TEXT NOT NULL,
    "kennitala" TEXT,
    "vat_number" TEXT,
    "email" TEXT,
    "phone" TEXT,
    "address" TEXT,
    "zip_code" TEXT,
    "city" TEXT,
    "country" TEXT NOT NULL DEFAULT 'IS',
    "language" TEXT NOT NULL DEFAULT 'is',
    "parent_id" TEXT,
    "due_days" INTEGER NOT NULL DEFAULT 0,
    "final_due_days" INTEGER NOT NULL DEFAULT 14,
    "currency" "Currency" NOT NULL DEFAULT 'ISK',
    "create_claim" BOOLEAN NOT NULL DEFAULT false,
    "send_electronic_invoices" BOOLEAN NOT NULL DEFAULT false,
    "invoice_notes" TEXT,
    "notes" TEXT,
    "archived_at" TIMESTAMP(3),
    "payday_id" TEXT,
    "payday_synced_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "customers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "contacts" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "email" TEXT,
    "phone" TEXT,
    "title" TEXT,
    "notes" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "contacts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "customer_contacts" (
    "customer_id" TEXT NOT NULL,
    "contact_id" TEXT NOT NULL,
    "role" TEXT,
    "billing" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "customer_contacts_pkey" PRIMARY KEY ("customer_id","contact_id")
);

-- CreateTable
CREATE TABLE "invoices" (
    "id" TEXT NOT NULL,
    "number" INTEGER,
    "number_source" "InvoiceNumberSource",
    "status" "InvoiceStatus" NOT NULL DEFAULT 'DRAFT',
    "customer_id" TEXT NOT NULL,
    "payor_id" TEXT,
    "description" TEXT,
    "reference" TEXT,
    "invoice_date" DATE NOT NULL,
    "due_date" DATE NOT NULL,
    "final_due_date" DATE NOT NULL,
    "currency" "Currency" NOT NULL DEFAULT 'ISK',
    "create_claim" BOOLEAN NOT NULL DEFAULT false,
    "send_email" BOOLEAN NOT NULL DEFAULT true,
    "amount_excl_vat" INTEGER NOT NULL DEFAULT 0,
    "amount_vat" INTEGER NOT NULL DEFAULT 0,
    "amount_incl_vat" INTEGER NOT NULL DEFAULT 0,
    "issued_at" TIMESTAMP(3),
    "paid_date" DATE,
    "payment_method" TEXT,
    "payday_payment_type_id" TEXT,
    "cancelled_date" DATE,
    "pay_token" TEXT,
    "payday_id" TEXT,
    "payday_synced_at" TIMESTAMP(3),
    "payday_pending" BOOLEAN NOT NULL DEFAULT false,
    "payday_error" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "invoices_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "invoice_lines" (
    "id" TEXT NOT NULL,
    "invoice_id" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "description" TEXT NOT NULL,
    "comment" TEXT,
    "sku" TEXT,
    "quantity" DECIMAL(12,3) NOT NULL,
    "unit_price" INTEGER NOT NULL,
    "vat_percent" DECIMAL(5,2) NOT NULL,
    "discount_percent" DECIMAL(5,2) NOT NULL DEFAULT 0,
    "amount_excl_vat" INTEGER NOT NULL,
    "amount_vat" INTEGER NOT NULL,

    CONSTRAINT "invoice_lines_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "customers_number_key" ON "customers"("number");

-- CreateIndex
CREATE UNIQUE INDEX "customers_kennitala_key" ON "customers"("kennitala");

-- CreateIndex
CREATE UNIQUE INDEX "customers_payday_id_key" ON "customers"("payday_id");

-- CreateIndex
CREATE INDEX "customers_parent_id_idx" ON "customers"("parent_id");

-- CreateIndex
CREATE INDEX "customer_contacts_contact_id_idx" ON "customer_contacts"("contact_id");

-- CreateIndex
CREATE UNIQUE INDEX "invoices_pay_token_key" ON "invoices"("pay_token");

-- CreateIndex
CREATE UNIQUE INDEX "invoices_payday_id_key" ON "invoices"("payday_id");

-- CreateIndex
CREATE INDEX "invoices_customer_id_idx" ON "invoices"("customer_id");

-- CreateIndex
CREATE INDEX "invoices_payor_id_idx" ON "invoices"("payor_id");

-- CreateIndex
CREATE INDEX "invoices_status_idx" ON "invoices"("status");

-- CreateIndex
CREATE UNIQUE INDEX "invoices_number_source_number_key" ON "invoices"("number_source", "number");

-- CreateIndex
CREATE INDEX "invoice_lines_invoice_id_idx" ON "invoice_lines"("invoice_id");

-- CreateIndex
CREATE INDEX "payments_invoice_id_idx" ON "payments"("invoice_id");

-- AddForeignKey
ALTER TABLE "payments" ADD CONSTRAINT "payments_invoice_id_fkey" FOREIGN KEY ("invoice_id") REFERENCES "invoices"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customers" ADD CONSTRAINT "customers_parent_id_fkey" FOREIGN KEY ("parent_id") REFERENCES "customers"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_contacts" ADD CONSTRAINT "customer_contacts_customer_id_fkey" FOREIGN KEY ("customer_id") REFERENCES "customers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_contacts" ADD CONSTRAINT "customer_contacts_contact_id_fkey" FOREIGN KEY ("contact_id") REFERENCES "contacts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_customer_id_fkey" FOREIGN KEY ("customer_id") REFERENCES "customers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_payor_id_fkey" FOREIGN KEY ("payor_id") REFERENCES "customers"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invoice_lines" ADD CONSTRAINT "invoice_lines_invoice_id_fkey" FOREIGN KEY ("invoice_id") REFERENCES "invoices"("id") ON DELETE CASCADE ON UPDATE CASCADE;

