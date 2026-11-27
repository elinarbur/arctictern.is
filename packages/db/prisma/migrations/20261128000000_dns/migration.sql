-- CreateTable
CREATE TABLE "dns_environments" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "connector" TEXT NOT NULL DEFAULT 'knot',
    "config" JSONB NOT NULL DEFAULT '{}',
    "disallowed_types" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "primary_ns" TEXT NOT NULL DEFAULT '',
    "contact" TEXT NOT NULL DEFAULT '',
    "default_ttl" INTEGER NOT NULL DEFAULT 3600,
    "refresh" INTEGER NOT NULL DEFAULT 14400,
    "retry" INTEGER NOT NULL DEFAULT 3600,
    "expire" INTEGER NOT NULL DEFAULT 1209600,
    "minimum" INTEGER NOT NULL DEFAULT 3600,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "updated_by" TEXT,

    CONSTRAINT "dns_environments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "dns_zones" (
    "id" TEXT NOT NULL,
    "environment_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "default_ttl" INTEGER,
    "primary_ns" TEXT,
    "contact" TEXT,
    "refresh" INTEGER,
    "retry" INTEGER,
    "expire" INTEGER,
    "minimum" INTEGER,
    "serial" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "updated_by" TEXT,

    CONSTRAINT "dns_zones_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "dns_default_records" (
    "id" TEXT NOT NULL,
    "environment_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "ttl" INTEGER,
    "data" TEXT NOT NULL,
    "fields" JSONB NOT NULL DEFAULT '{}',
    "comment" TEXT,
    "metadata" TEXT,
    "editable" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "dns_default_records_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "dns_records" (
    "id" TEXT NOT NULL,
    "zone_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "ttl" INTEGER,
    "data" TEXT NOT NULL,
    "fields" JSONB NOT NULL DEFAULT '{}',
    "comment" TEXT,
    "metadata" TEXT,
    "default_record_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "dns_records_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "dns_environments_name_key" ON "dns_environments"("name");

-- CreateIndex
CREATE UNIQUE INDEX "dns_zones_environment_id_name_key" ON "dns_zones"("environment_id", "name");

-- CreateIndex
CREATE INDEX "dns_default_records_environment_id_idx" ON "dns_default_records"("environment_id");

-- CreateIndex
CREATE INDEX "dns_records_zone_id_name_idx" ON "dns_records"("zone_id", "name");

-- AddForeignKey
ALTER TABLE "dns_zones" ADD CONSTRAINT "dns_zones_environment_id_fkey" FOREIGN KEY ("environment_id") REFERENCES "dns_environments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dns_default_records" ADD CONSTRAINT "dns_default_records_environment_id_fkey" FOREIGN KEY ("environment_id") REFERENCES "dns_environments"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dns_records" ADD CONSTRAINT "dns_records_zone_id_fkey" FOREIGN KEY ("zone_id") REFERENCES "dns_zones"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dns_records" ADD CONSTRAINT "dns_records_default_record_id_fkey" FOREIGN KEY ("default_record_id") REFERENCES "dns_default_records"("id") ON DELETE SET NULL ON UPDATE CASCADE;

