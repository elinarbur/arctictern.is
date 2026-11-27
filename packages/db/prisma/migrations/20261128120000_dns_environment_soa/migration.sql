-- AlterTable
ALTER TABLE "dns_environments" ADD COLUMN     "contact" TEXT NOT NULL DEFAULT '',
ADD COLUMN     "default_ttl" INTEGER NOT NULL DEFAULT 3600,
ADD COLUMN     "expire" INTEGER NOT NULL DEFAULT 1209600,
ADD COLUMN     "minimum" INTEGER NOT NULL DEFAULT 3600,
ADD COLUMN     "primary_ns" TEXT NOT NULL DEFAULT '',
ADD COLUMN     "refresh" INTEGER NOT NULL DEFAULT 14400,
ADD COLUMN     "retry" INTEGER NOT NULL DEFAULT 3600;

-- AlterTable
ALTER TABLE "dns_zones" ALTER COLUMN "default_ttl" DROP NOT NULL,
ALTER COLUMN "default_ttl" DROP DEFAULT,
ALTER COLUMN "primary_ns" DROP NOT NULL,
ALTER COLUMN "contact" DROP NOT NULL,
ALTER COLUMN "refresh" DROP NOT NULL,
ALTER COLUMN "refresh" DROP DEFAULT,
ALTER COLUMN "retry" DROP NOT NULL,
ALTER COLUMN "retry" DROP DEFAULT,
ALTER COLUMN "expire" DROP NOT NULL,
ALTER COLUMN "expire" DROP DEFAULT,
ALTER COLUMN "minimum" DROP NOT NULL,
ALTER COLUMN "minimum" DROP DEFAULT;


-- Data: environments start with the SOA settings of their oldest zone (zones had all of them until now) ...
UPDATE "dns_environments" AS e
SET "primary_ns" = z."primary_ns", "contact" = z."contact", "default_ttl" = z."default_ttl", "refresh" = z."refresh",
    "retry" = z."retry", "expire" = z."expire", "minimum" = z."minimum"
FROM (
    SELECT DISTINCT ON ("environment_id") * FROM "dns_zones" ORDER BY "environment_id", "created_at"
) AS z
WHERE z."environment_id" = e."id";

-- ... and zone values that are the same as their environment's become "inherit" (NULL), so only real differences
-- remain as overrides.
UPDATE "dns_zones" AS z
SET "primary_ns"  = NULLIF(z."primary_ns", e."primary_ns"),
    "contact"     = NULLIF(z."contact", e."contact"),
    "default_ttl" = NULLIF(z."default_ttl", e."default_ttl"),
    "refresh"     = NULLIF(z."refresh", e."refresh"),
    "retry"       = NULLIF(z."retry", e."retry"),
    "expire"      = NULLIF(z."expire", e."expire"),
    "minimum"     = NULLIF(z."minimum", e."minimum")
FROM "dns_environments" AS e
WHERE e."id" = z."environment_id";
