-- CreateEnum
CREATE TYPE "IpAddressStatus" AS ENUM ('ACTIVE', 'RESERVED', 'DHCP', 'DEPRECATED');

-- CreateEnum
CREATE TYPE "VirtualMachineStatus" AS ENUM ('RUNNING', 'STOPPED', 'PLANNED', 'DECOMMISSIONED');

-- CreateTable
CREATE TABLE "prefixes" (
    "id" TEXT NOT NULL,
    "prefix" TEXT NOT NULL,
    "description" TEXT,
    "vlan" INTEGER,
    "gateway" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "prefixes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ip_addresses" (
    "id" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    "prefix_id" TEXT NOT NULL,
    "status" "IpAddressStatus" NOT NULL DEFAULT 'ACTIVE',
    "dns_name" TEXT,
    "description" TEXT,
    "mac_address" TEXT,
    "vm_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ip_addresses_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "virtual_machines" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "proxmox_vmid" TEXT,
    "proxmox_node" TEXT,
    "status" "VirtualMachineStatus" NOT NULL DEFAULT 'RUNNING',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "virtual_machines_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "prefixes_prefix_key" ON "prefixes"("prefix");

-- CreateIndex
CREATE UNIQUE INDEX "ip_addresses_address_key" ON "ip_addresses"("address");

-- CreateIndex
CREATE INDEX "ip_addresses_prefix_id_idx" ON "ip_addresses"("prefix_id");

-- CreateIndex
CREATE INDEX "ip_addresses_vm_id_idx" ON "ip_addresses"("vm_id");

-- CreateIndex
CREATE UNIQUE INDEX "virtual_machines_name_key" ON "virtual_machines"("name");

-- AddForeignKey
ALTER TABLE "ip_addresses" ADD CONSTRAINT "ip_addresses_prefix_id_fkey" FOREIGN KEY ("prefix_id") REFERENCES "prefixes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ip_addresses" ADD CONSTRAINT "ip_addresses_vm_id_fkey" FOREIGN KEY ("vm_id") REFERENCES "virtual_machines"("id") ON DELETE SET NULL ON UPDATE CASCADE;

