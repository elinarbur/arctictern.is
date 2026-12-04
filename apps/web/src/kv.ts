import type { Options as RateLimitOptions, Store as RateLimitStore } from "express-rate-limit";
import { randomBytes } from "crypto";
import { createClient } from "redis";

/**
 * Short-lived shared state in Redis (REDIS_URL, e.g. redis://:password@redis:6379/0): counters with a window
 * (wrong passwords, rate limits), "seen once" markers (signed API requests can't be replayed) and locks.
 * Shared by every instance of the app, and kept across restarts.
 *
 * Without REDIS_URL (development), or while Redis can't be reached, every operation falls back to this process's
 * memory: limits then count per process instead of failing open or failing the request. Commands never wait for
 * a reconnect (no offline queue); the fallback answers instead.
 *
 * Keys are prefixed "at:" so the database can be shared.
 */

const PREFIX = "at:";

type Client = ReturnType<typeof createClient>;
let client: Client | null | undefined;
let last_error_log = 0;

const log_error = (what: string, err: unknown) => {
    // At most once a minute: an outage shouldn't flood the log.
    if (Date.now() - last_error_log < 60_000) return;
    last_error_log = Date.now();
    console.error(`[kv] ${what}, using this process's memory:`, (err as Error)?.message ?? err);
};

/** The connected client, or null (no REDIS_URL, or not connected right now). */
const redis = (): Client | null => {
    if (client === undefined) {
        const url = process.env.REDIS_URL;
        if (!url) {
            client = null;
            if (process.env.NODE_ENV === "production" || process.env.SOURCE_COMMIT) console.warn("[kv] REDIS_URL is not set: limits and locks are per process");
        } else {
            client = createClient({
                url,
                disableOfflineQueue: true,
                socket: { connectTimeout: 5_000, reconnectStrategy: (retries) => Math.min(250 * 2 ** retries, 10_000) },
            });
            client.on("error", (err) => log_error("Redis error", err));
            client.on("ready", () => console.log("[kv] connected to Redis"));
            client.connect().catch((err) => log_error("can't connect to Redis", err));
        }
    }
    return client?.isReady ? client : null;
};

/** Runs `fn` on Redis if it's there, else (or if it fails) `fallback`. */
const either = async <T>(what: string, fn: (c: Client) => Promise<T>, fallback: () => T): Promise<T> => {
    const c = redis();
    if (!c) return fallback();
    try {
        return await fn(c);
    } catch (err) {
        log_error(what, err);
        return fallback();
    }
};

// ---- In-memory fallback ------------------------------------------------------------------------------

const memory = new Map<string, { value: number; expires: number }>();
const live = (key: string) => {
    const e = memory.get(key);
    if (e && e.expires <= Date.now()) {
        memory.delete(key);
        return undefined;
    }
    return e;
};
// Expired entries are dropped as they're read, and swept now and then.
setInterval(() => {
    const now = Date.now();
    for (const [k, e] of memory) if (e.expires <= now) memory.delete(k);
}, 60_000).unref();

const mem_incr = (key: string, window_ms: number) => {
    const e = live(key);
    if (e) {
        e.value++;
        return { count: e.value, reset: new Date(e.expires) };
    }
    const expires = Date.now() + window_ms;
    memory.set(key, { value: 1, expires });
    return { count: 1, reset: new Date(expires) };
};

// ---- Counters -------------------------------------------------------------------------------------

/** Adds one to a counter that starts its window at the first hit. The count so far and when it resets. */
export const incr = (key: string, window_ms: number): Promise<{ count: number; reset: Date }> =>
    either(
        "incr",
        async (c) => {
            const k = PREFIX + key;
            // SET NX starts the window on the first hit (works on any Redis version, unlike PEXPIRE NX).
            const [, count, ttl] = (await c.multi().set(k, "0", { condition: "NX", expiration: { type: "PX", value: window_ms } }).incr(k).pTTL(k).exec()) as unknown as [unknown, number, number];
            return { count, reset: new Date(Date.now() + (ttl > 0 ? ttl : window_ms)) };
        },
        () => mem_incr(key, window_ms),
    );

/** A counter's value (0 if there's none). */
export const count = (key: string): Promise<number> =>
    either(
        "get",
        async (c) => Number((await c.get(PREFIX + key)) ?? 0),
        () => live(key)?.value ?? 0,
    );

export const decr = (key: string): Promise<void> =>
    either(
        "decr",
        async (c) => {
            await c.decr(PREFIX + key);
        },
        () => {
            const e = live(key);
            if (e) e.value--;
        },
    );

export const del = (key: string): Promise<void> =>
    either(
        "del",
        async (c) => {
            await c.del(PREFIX + key);
        },
        () => {
            memory.delete(key);
        },
    );

// ---- Seen once ------------------------------------------------------------------------------------

/** Marks `key` for `ttl_ms`. True the first time, false if it was already marked. */
export const first_time = (key: string, ttl_ms: number): Promise<boolean> =>
    either(
        "set nx",
        async (c) => (await c.set(PREFIX + key, "1", { condition: "NX", expiration: { type: "PX", value: ttl_ms } })) === "OK",
        () => {
            if (live(key)) return false;
            memory.set(key, { value: 1, expires: Date.now() + ttl_ms });
            return true;
        },
    );

// ---- Locks --------------------------------------------------------------------------------------

const local_queues = new Map<string, Promise<unknown>>();
const local_lock = <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const run = (local_queues.get(key) ?? Promise.resolve()).then(fn, fn);
    const tail = run.catch(() => undefined);
    local_queues.set(key, tail);
    tail.then(() => local_queues.get(key) === tail && local_queues.delete(key));
    return run;
};

const RELEASE = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end`;

/**
 * Runs `fn` while holding `key`, across instances. Waits up to `wait_ms` for the lock; the lock expires after
 * `ttl_ms` in case its holder dies. Within this process, callers also queue (so the fallback still serialises).
 */
export const with_lock = <T>(key: string, fn: () => Promise<T>, opts: { ttl_ms?: number; wait_ms?: number } = {}): Promise<T> =>
    local_lock(key, async () => {
        const c = redis();
        if (!c) return fn();
        const k = `${PREFIX}lock:${key}`;
        const token = randomBytes(12).toString("hex");
        const until = Date.now() + (opts.wait_ms ?? 5_000);
        let held = false;
        try {
            while (!held) {
                held = (await c.set(k, token, { condition: "NX", expiration: { type: "PX", value: opts.ttl_ms ?? 15_000 } })) === "OK";
                if (!held) {
                    if (Date.now() > until) throw Object.assign(new Error(`lock ${key} is busy`), { code: "lock_busy" });
                    await new Promise((r) => setTimeout(r, 50));
                }
            }
        } catch (err) {
            if ((err as { code?: string }).code === "lock_busy") throw err;
            log_error("lock", err);
            return fn();
        }
        try {
            return await fn();
        } finally {
            await c.eval(RELEASE, { keys: [k], arguments: [token] }).catch((err) => log_error("unlock", err));
        }
    });

// ---- express-rate-limit -------------------------------------------------------------------------

/** A store for express-rate-limit on the counters above, so every instance shares the same limits. */
export const rate_limit_store = (name: string): RateLimitStore => {
    let window_ms = 60_000;
    const key = (k: string) => `rl:${name}:${k}`;
    return {
        init: (options: RateLimitOptions) => {
            window_ms = options.windowMs;
        },
        increment: async (k) => {
            const r = await incr(key(k), window_ms);
            return { totalHits: r.count, resetTime: r.reset };
        },
        decrement: (k) => decr(key(k)),
        resetKey: (k) => del(key(k)),
    };
};

/** Starts connecting (at startup, so the first requests already use Redis). */
export const kv_connect = () => {
    redis();
};

export const kv_status = () => ({ configured: !!process.env.REDIS_URL, connected: !!redis() });
