import path from "path";

/**
 * Load .env for local development: this app's own (apps/web/.env, or the working directory's), then the one at the
 * repository root. Never overrides variables that are already set, so the real environment always wins.
 */
for (const file of [".env", path.resolve(__dirname, "../.env"), path.resolve(__dirname, "../../../.env"), path.resolve("../../.env")]) {
    try {
        process.loadEnvFile(file);
    } catch {
        // No such file: fine.
    }
}

export {};
