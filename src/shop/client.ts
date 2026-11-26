import { type MedusaClientConfig, callMedusa, errorPayload } from "../medusa.js";

export class ShopError extends Error {}

export type Query = Record<string, unknown>;
export type Body = Record<string, unknown>;
export type RequestAudit = (method: string, path: string, status: number | string, durationMs: number) => void;

export interface ShopClient {
    get<T>(path: string, query?: Query): Promise<T>;
    post<T>(path: string, body?: Body): Promise<T>;
    listAll<T>(path: string, key: string, query?: Query, cap?: number): Promise<T[]>;
}

const PAGE_SIZE = 100;
export const LIST_CAP = 5000;

export const seg = (value: string): string => encodeURIComponent(value);

export function createShopClient(config: MedusaClientConfig, token: string, audit: RequestAudit = () => {}): ShopClient {
    async function request<T>(method: "GET" | "POST", path: string, query?: Query, body?: Body): Promise<T> {
        const startedAt = Date.now();
        let status: number | string = "ERR";
        try {
            const result = await callMedusa(config, { method, path, query, body, token });
            status = result.status;
            if (!result.ok) throw new ShopError(`${method} ${path} failed: ${JSON.stringify(errorPayload(result))}`);
            return (result.text ? JSON.parse(result.text) : {}) as T;
        } finally {
            audit(method, path, status, Date.now() - startedAt);
        }
    }

    const client: ShopClient = {
        get: (path, query) => request("GET", path, query),
        post: (path, body) => request("POST", path, undefined, body ?? {}),
        async listAll<T>(path: string, key: string, query: Query = {}, cap = LIST_CAP): Promise<T[]> {
            const rows: T[] = [];
            while (rows.length < cap) {
                const page = await client.get<Record<string, unknown>>(path, { ...query, limit: PAGE_SIZE, offset: rows.length });
                const batch = (page[key] ?? []) as T[];
                rows.push(...batch);
                const count = typeof page.count === "number" ? page.count : Infinity;
                if (batch.length < PAGE_SIZE || rows.length >= count) break;
            }
            return rows.slice(0, cap);
        },
    };
    return client;
}
