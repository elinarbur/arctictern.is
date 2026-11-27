import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "./generated/prisma/client";

let client: PrismaClient | null = null;

/**
 * Lazily connected so apps keep working without a DATABASE_URL; only the pages that need the database fail.
 * Reads DATABASE_URL when first called, so the app must have loaded its environment (.env) before that.
 */
export const db = () => {
    if (!client) {
        if (!process.env.DATABASE_URL) {
            throw new Error("DATABASE_URL is not set");
        }

        client = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });
    }

    return client;
};
