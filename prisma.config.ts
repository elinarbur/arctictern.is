import { defineConfig } from "prisma/config";

// Self-contained (no imports from src/) because the runtime image runs `prisma migrate deploy` with it.
try {
    process.loadEnvFile();
} catch {}

export default defineConfig({
    schema: "prisma/schema.prisma",
    migrations: { path: "prisma/migrations" },
    // Not needed by `prisma generate` (which runs in the Docker build without a database), only by migrate/studio.
    datasource: { url: process.env.DATABASE_URL ?? "" },
});
