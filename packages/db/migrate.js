#!/usr/bin/env node
// Applies pending migrations (`prisma migrate deploy`) with this package's schema and config. Used by the runtime
// images, where the prisma CLI is wherever the package manager put it: resolve it the way Node would.
const { spawnSync } = require("child_process");
const path = require("path");

const cli = path.join(path.dirname(require.resolve("prisma/package.json")), "build/index.js");
const result = spawnSync(process.execPath, [cli, "migrate", "deploy", "--config", path.join(__dirname, "prisma.config.ts")], {
    stdio: "inherit",
});
process.exit(result.status ?? 1);
