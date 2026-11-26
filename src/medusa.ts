import qs from "qs";

export interface MedusaClientConfig {
    baseUrl: string;
    publishableKey?: string;
}

export interface MedusaCall {
    method: "GET" | "POST" | "DELETE";
    path: string;
    pathParams?: Record<string, string | number>;
    query?: Record<string, unknown>;
    body?: Record<string, unknown>;
    publishableKey?: string;
    token?: string;
}

export interface MedusaResult {
    status: number;
    ok: boolean;
    text: string;
}

export const MAX_RESPONSE_CHARS = 100_000;

export class MedusaRequestError extends Error {}

export function substitutePath(template: string, params: Record<string, string | number> = {}): string {
    const path = template.replace(/\{([^{}]+)\}/g, (_, name: string) => {
        const value = params[name];
        if (value === undefined || value === "") throw new MedusaRequestError(`Missing path parameter "${name}" for ${template}`);
        return encodeURIComponent(String(value));
    });
    if (/[{}]/.test(path)) throw new MedusaRequestError(`Malformed path: ${path}`);
    if (/[?#]/.test(path)) throw new MedusaRequestError("path must not contain ? or #; pass filters in query");
    if (path.split("/").some((segment) => segment === "." || segment === "..")) throw new MedusaRequestError("path must not contain . or .. segments");
    if (new URL(path, "http://medusa").pathname !== path) throw new MedusaRequestError("path must be percent-encoded and free of encoded . or .. segments");
    return path;
}

function authHeaders(config: MedusaClientConfig, call: MedusaCall, path: string): Record<string, string> {
    if (path.startsWith("/admin/")) {
        if (!call.token) throw new MedusaRequestError("No Medusa session token available for an admin call");
        return { authorization: `Bearer ${call.token}` };
    }
    if (path.startsWith("/store/")) {
        const key = call.publishableKey ?? config.publishableKey;
        if (!key) throw new MedusaRequestError("Store calls need a publishable API key: pass publishable_key or set MEDUSA_PUBLISHABLE_KEY");
        return { "x-publishable-api-key": key };
    }
    throw new MedusaRequestError("path must start with /admin/ or /store/");
}

export function buildRequest(config: MedusaClientConfig, call: MedusaCall): { url: string; init: RequestInit } {
    const path = substitutePath(call.path, call.pathParams);
    const headers: Record<string, string> = { accept: "application/json", ...authHeaders(config, call, path) };
    const query = call.query ? qs.stringify(call.query, { skipNulls: true }) : "";
    const init: RequestInit = { method: call.method, headers };
    if (call.body !== undefined) {
        headers["content-type"] = "application/json";
        init.body = JSON.stringify(call.body);
    }
    return { url: `${config.baseUrl}${path}${query ? `?${query}` : ""}`, init };
}

export async function callMedusa(config: MedusaClientConfig, call: MedusaCall): Promise<MedusaResult> {
    const { url, init } = buildRequest(config, call);
    const response = await fetch(url, init);
    return { status: response.status, ok: response.ok, text: await response.text() };
}

export function truncate(text: string): string {
    if (text.length <= MAX_RESPONSE_CHARS) return text;
    return `${text.slice(0, MAX_RESPONSE_CHARS)}\n\n[truncated: response was ${text.length} characters; narrow it with fields, limit or filters]`;
}

export function errorPayload(result: MedusaResult): Record<string, unknown> {
    try {
        const parsed: unknown = JSON.parse(result.text);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return { status: result.status, ...parsed };
    } catch {
        // not JSON, fall through
    }
    return { status: result.status, message: result.text.slice(0, 2000) };
}
