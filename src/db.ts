import "@/src/env";
import { PrismaClient } from "@/src/generated/prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";

let client: PrismaClient | null = null;

/**
 * Lazily connected so the rest of the site keeps working without a DATABASE_URL;
 * only the pages that need the database fail.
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
