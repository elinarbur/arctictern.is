-- CreateTable
CREATE TABLE "payday_settings" (
    "id" TEXT NOT NULL DEFAULT 'payday',
    "client_id" TEXT NOT NULL,
    "client_secret" TEXT NOT NULL,
    "api_url" TEXT NOT NULL DEFAULT 'https://api.payday.is',
    "card_payment_type_id" TEXT,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "updated_by" TEXT,

    CONSTRAINT "payday_settings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "verifone_credentials" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "api_key" TEXT NOT NULL,
    "api_base" TEXT NOT NULL DEFAULT 'https://emea.gsc.verifone.cloud',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "updated_by" TEXT,

    CONSTRAINT "verifone_credentials_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "verifone_contracts" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "payment_provider_contract" TEXT NOT NULL,
    "threeds_contract_id" TEXT NOT NULL,
    "entity_id" TEXT NOT NULL,
    "token_scope_id" TEXT,
    "public_key" TEXT NOT NULL,
    "public_key_alias" TEXT NOT NULL,
    "credential_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "updated_by" TEXT,

    CONSTRAINT "verifone_contracts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "verifone_contract_currencies" (
    "currency" "Currency" NOT NULL,
    "contract_id" TEXT NOT NULL,

    CONSTRAINT "verifone_contract_currencies_pkey" PRIMARY KEY ("currency")
);

-- CreateIndex
CREATE INDEX "verifone_contracts_credential_id_idx" ON "verifone_contracts"("credential_id");

-- CreateIndex
CREATE INDEX "verifone_contract_currencies_contract_id_idx" ON "verifone_contract_currencies"("contract_id");

-- AddForeignKey
ALTER TABLE "verifone_contracts" ADD CONSTRAINT "verifone_contracts_credential_id_fkey" FOREIGN KEY ("credential_id") REFERENCES "verifone_credentials"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "verifone_contract_currencies" ADD CONSTRAINT "verifone_contract_currencies_contract_id_fkey" FOREIGN KEY ("contract_id") REFERENCES "verifone_contracts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

