/**
 * @arctictern/db: the Postgres schema (prisma/schema.prisma), its migrations, and the Prisma client every app
 * shares. Apps import from here, never from the generated client directly:
 *
 *   import { db, Prisma } from "@arctictern/db";
 */
export * from "./generated/prisma/client";
export { db } from "./db";
export { ID_PREFIXES, id_time, is_id, new_id, uuidv7, type IdKind } from "./ids";
