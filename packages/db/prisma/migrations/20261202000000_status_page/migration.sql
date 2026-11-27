-- CreateEnum
CREATE TYPE "StatusLevel" AS ENUM ('OPERATIONAL', 'MAINTENANCE', 'DEGRADED', 'OUTAGE');

-- CreateEnum
CREATE TYPE "StatusIncidentKind" AS ENUM ('INCIDENT', 'MAINTENANCE');

-- CreateEnum
CREATE TYPE "StatusIncidentState" AS ENUM ('INVESTIGATING', 'IDENTIFIED', 'MONITORING', 'RESOLVED', 'SCHEDULED', 'IN_PROGRESS', 'COMPLETED');

-- CreateTable
CREATE TABLE "status_systems" (
    "id" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "name_is" TEXT NOT NULL,
    "name_en" TEXT NOT NULL,
    "description_is" TEXT,
    "description_en" TEXT,
    "position" INTEGER NOT NULL DEFAULT 0,
    "visible" BOOLEAN NOT NULL DEFAULT true,
    "manual_level" "StatusLevel",
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "status_systems_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "status_incidents" (
    "id" TEXT NOT NULL,
    "kind" "StatusIncidentKind" NOT NULL,
    "impact" "StatusLevel" NOT NULL,
    "state" "StatusIncidentState" NOT NULL,
    "title_is" TEXT NOT NULL,
    "title_en" TEXT,
    "system_ids" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "starts_at" TIMESTAMP(3) NOT NULL,
    "ends_at" TIMESTAMP(3),
    "resolved_at" TIMESTAMP(3),
    "external_key" TEXT,
    "created_by" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "status_incidents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "status_updates" (
    "id" TEXT NOT NULL,
    "incident_id" TEXT NOT NULL,
    "state" "StatusIncidentState" NOT NULL,
    "body_is" TEXT NOT NULL,
    "body_en" TEXT,
    "created_by" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "status_updates_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "status_systems_slug_key" ON "status_systems"("slug");

-- CreateIndex
CREATE INDEX "status_incidents_resolved_at_idx" ON "status_incidents"("resolved_at");

-- CreateIndex
CREATE INDEX "status_incidents_external_key_idx" ON "status_incidents"("external_key");

-- CreateIndex
CREATE INDEX "status_updates_incident_id_idx" ON "status_updates"("incident_id");

-- AddForeignKey
ALTER TABLE "status_updates" ADD CONSTRAINT "status_updates_incident_id_fkey" FOREIGN KEY ("incident_id") REFERENCES "status_incidents"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Data: the systems the page listed until now (src/server.ts SYSTEM_STATUS), all operational.
INSERT INTO "status_systems" ("id", "slug", "name_is", "name_en", "position", "updated_at") VALUES
    ('stsys_01a21dd9c57371e79b1fb1de3542bcaf', 'website', 'Vefur og vefþjónustur', 'Website and web services', 1, CURRENT_TIMESTAMP),
    ('stsys_01a21dd9c5747169bad34cac5247de30', 'hosting', 'Hýsing og gagnavistun', 'Hosting and data storage', 2, CURRENT_TIMESTAMP),
    ('stsys_01a21dd9c5757bd4a3ec805c6aafdec9', 'network', 'Netkerfi', 'Networking', 3, CURRENT_TIMESTAMP),
    ('stsys_01a21dd9c57672db82c9bdb2a45e9236', 'phone', 'Símkerfi', 'Phone systems', 4, CURRENT_TIMESTAMP),
    ('stsys_01a21dd9c57772ff9abe43230cd50a92', 'email', 'Tölvupóstur', 'Email', 5, CURRENT_TIMESTAMP);
