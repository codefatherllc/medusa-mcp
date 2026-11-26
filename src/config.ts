export class ConfigError extends Error {}

export interface BaseConfig {
    medusaUrl: string;
    publishableKey?: string;
    serverName: string;
}

export interface HttpConfig extends BaseConfig {
    publicUrl: string;
    basePath: string;
    port: number;
    redisUrl?: string;
    allowedRedirectHosts: string[];
}

export interface StdioConfig extends BaseConfig {
    username: string;
    password: string;
}

type Env = Record<string, string | undefined>;

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const DEFAULT_REDIRECT_HOSTS = "claude.ai,claude.com,localhost,127.0.0.1";

function parseUrl(name: string, value: string): URL {
    if (!URL.canParse(value)) throw new ConfigError(`${name} is not a valid URL: ${value}`);
    return new URL(value);
}

function required(env: Env, name: string): string {
    const value = env[name]?.trim();
    if (!value) throw new ConfigError(`${name} is required`);
    return value;
}

function loadBaseConfig(env: Env): BaseConfig {
    const medusaUrl = parseUrl("MEDUSA_BACKEND_URL", env.MEDUSA_BACKEND_URL?.trim() || "http://localhost:9000");
    return {
        medusaUrl: medusaUrl.href.replace(/\/$/, ""),
        publishableKey: env.MEDUSA_PUBLISHABLE_KEY?.trim() || undefined,
        serverName: env.MCP_SERVER_NAME?.trim() || "Medusa",
    };
}

function parsePort(value: string | undefined): number {
    const port = Number(value ?? 3000);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ConfigError(`PORT is not a valid port: ${value}`);
    return port;
}

export function parseRedirectHosts(value: string | undefined): string[] {
    return (value?.trim() || DEFAULT_REDIRECT_HOSTS)
        .split(",")
        .map((host) => host.trim().toLowerCase())
        .filter(Boolean);
}

export function loadHttpConfig(env: Env): HttpConfig {
    const url = parseUrl("MCP_PUBLIC_URL", required(env, "MCP_PUBLIC_URL"));
    if (url.search || url.hash) throw new ConfigError("MCP_PUBLIC_URL must not contain a query or fragment");
    if (url.protocol !== "https:" && !(url.protocol === "http:" && LOCAL_HOSTS.has(url.hostname))) {
        throw new ConfigError("MCP_PUBLIC_URL must use https (http is only allowed for localhost)");
    }
    const basePath = url.pathname.replace(/\/+$/, "");
    return {
        ...loadBaseConfig(env),
        publicUrl: url.origin + basePath,
        basePath,
        port: parsePort(env.PORT),
        redisUrl: env.REDIS_URL?.trim() || undefined,
        allowedRedirectHosts: parseRedirectHosts(env.MCP_ALLOWED_REDIRECT_HOSTS),
    };
}

export function loadStdioConfig(env: Env): StdioConfig {
    return {
        ...loadBaseConfig(env),
        username: required(env, "MEDUSA_USERNAME"),
        password: required(env, "MEDUSA_PASSWORD"),
    };
}

export function isAllowedRedirectUri(value: string, allowedHosts: string[]): boolean {
    if (!URL.canParse(value)) return false;
    const url = new URL(value);
    if (!allowedHosts.includes(url.hostname.toLowerCase())) return false;
    if (url.protocol === "https:") return true;
    return url.protocol === "http:" && LOCAL_HOSTS.has(url.hostname);
}
