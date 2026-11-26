/** Load .env from the working directory if there is one (local dev). Never overrides variables already set. */
try {
    process.loadEnvFile();
} catch {
    // No .env file: fine, use the real environment.
}

export {};
