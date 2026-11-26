import { createHash, randomBytes } from "node:crypto";
import { Redis } from "ioredis";

export interface Store {
    get<T>(key: string): Promise<T | undefined>;
    set(key: string, value: unknown, ttlSeconds: number): Promise<void>;
    take<T>(key: string): Promise<T | undefined>;
    del(key: string): Promise<void>;
    close(): Promise<void>;
}

export const randomToken = (): string => randomBytes(32).toString("base64url");

export const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");

export class MemoryStore implements Store {
    private entries = new Map<string, { json: string; expiresAt: number }>();
    private sweeper: NodeJS.Timeout;

    constructor(private now: () => number = Date.now) {
        this.sweeper = setInterval(() => this.sweep(), 60_000);
        this.sweeper.unref();
    }

    private sweep(): void {
        for (const key of this.entries.keys()) this.read(key);
    }

    private read(key: string): string | undefined {
        const entry = this.entries.get(key);
        if (!entry) return undefined;
        if (entry.expiresAt <= this.now()) {
            this.entries.delete(key);
            return undefined;
        }
        return entry.json;
    }

    async get<T>(key: string): Promise<T | undefined> {
        const json = this.read(key);
        return json === undefined ? undefined : (JSON.parse(json) as T);
    }

    async set(key: string, value: unknown, ttlSeconds: number): Promise<void> {
        this.entries.set(key, { json: JSON.stringify(value), expiresAt: this.now() + ttlSeconds * 1000 });
    }

    async take<T>(key: string): Promise<T | undefined> {
        const json = this.read(key);
        this.entries.delete(key);
        return json === undefined ? undefined : (JSON.parse(json) as T);
    }

    async del(key: string): Promise<void> {
        this.entries.delete(key);
    }

    async close(): Promise<void> {
        clearInterval(this.sweeper);
    }
}

export class RedisStore implements Store {
    private redis: Redis;

    constructor(url: string) {
        this.redis = new Redis(url, { keyPrefix: "medusa-mcp:" });
        this.redis.on("error", (err: Error) => console.error("redis error:", err.message));
    }

    private parse<T>(json: string | null): T | undefined {
        return json === null ? undefined : (JSON.parse(json) as T);
    }

    async get<T>(key: string): Promise<T | undefined> {
        return this.parse<T>(await this.redis.get(key));
    }

    async set(key: string, value: unknown, ttlSeconds: number): Promise<void> {
        await this.redis.set(key, JSON.stringify(value), "EX", ttlSeconds);
    }

    async take<T>(key: string): Promise<T | undefined> {
        return this.parse<T>(await this.redis.getdel(key));
    }

    async del(key: string): Promise<void> {
        await this.redis.del(key);
    }

    async close(): Promise<void> {
        await this.redis.quit();
    }
}

export function createStore(redisUrl: string | undefined): Store {
    if (redisUrl) return new RedisStore(redisUrl);
    console.warn("REDIS_URL is not set: using an in-memory store, sessions are lost on restart");
    return new MemoryStore();
}
