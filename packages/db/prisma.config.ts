import { defineConfig } from "prisma/config";
import path from "path";

// Self-contained (no imports from apps) because the runtime image runs `prisma migrate deploy` with it.
// DATABASE_URL comes from the environment, or a .env here or at the repository root (local development).
for (const file of [".env", path.join(__dirname, ".env"), path.join(__dirname, "../../.env")]) {
    try {
        process.loadEnvFile(file);
    } catch {}
}

export default defineConfig({
    schema: path.join(__dirname, "prisma/schema.prisma"),
    migrations: { path: path.join(__dirname, "prisma/migrations") },
    // Not needed by `prisma generate` (which runs in the Docker build without a database), only by migrate/studio.
    datasource: { url: process.env.DATABASE_URL ?? "" },
});
