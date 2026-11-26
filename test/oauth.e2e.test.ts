import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { UnauthorizedError, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { MemoryStore } from "../src/auth/store.ts";
import { createApp } from "../src/http.ts";
import { loadCatalog } from "../src/oas.ts";
import { SHOP_TOOLS } from "../src/shop/registry.ts";

const EMAIL = "admin@example.com";
const PASSWORD = "correct horse";
const REDIRECT = "http://localhost:9999/callback";

interface Recorded {
    method?: string;
    url?: string;
    headers: IncomingMessage["headers"];
    body: string;
}

function makeJwt(): string {
    const iat = Math.floor(Date.now() / 1000);
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
    return `${encode({ alg: "HS256" })}.${encode({ iat, exp: iat + 86400, jti: randomBytes(6).toString("hex") })}.sig`;
}

const fake = {
    requests: [] as Recorded[],
    valid: new Set<string>(),
    meStatus: 200,
    refreshStatus: 200,
};

const medusa: Server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    fake.requests.push({ method: req.method, url: req.url, headers: req.headers, body });
    const json = (status: number, payload: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(payload));
    const bearer = req.headers.authorization?.replace("Bearer ", "") ?? "";

    if (req.url === "/auth/user/emailpass") {
        const creds = JSON.parse(body);
        if (creds.email !== EMAIL || creds.password !== PASSWORD) return json(401, { message: "Invalid email or password" });
        const token = makeJwt();
        fake.valid.add(token);
        return json(200, { token });
    }
    if (req.url === "/auth/token/refresh") {
        if (fake.refreshStatus !== 200 || !fake.valid.has(bearer)) return json(401, { message: "Unauthorized" });
        const token = makeJwt();
        fake.valid.add(token);
        return json(200, { token });
    }
    if (!fake.valid.has(bearer)) return json(401, { message: "Unauthorized" });
    if (req.url === "/admin/users/me") return fake.meStatus === 200 ? json(200, { user: { id: "user_1", email: EMAIL } }) : json(fake.meStatus, { message: "gone" });
    if (req.url?.startsWith("/admin/products/prod_1")) return json(200, { product: { id: "prod_1" } });
    if (req.url === "/admin/products" && req.method === "POST") return json(200, { product: { id: "prod_new" } });
    return json(404, { message: "not found" });
});

let app: Server;
let base: string;
let mcpUrl: string;

const listen = (server: Server) => new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));

before(async () => {
    const medusaPort = await listen(medusa);
    app = createServer();
    const port = await listen(app);
    base = `http://127.0.0.1:${port}`;
    mcpUrl = `${base}/mcp`;
    const config = {
        medusaUrl: `http://127.0.0.1:${medusaPort}`,
        publishableKey: undefined,
        serverName: "Test Medusa",
        publicUrl: mcpUrl,
        basePath: "/mcp",
        port,
        redisUrl: undefined,
        allowedRedirectHosts: ["localhost", "claude.ai"],
    };
    app.on("request", createApp(config, new MemoryStore(), loadCatalog()));
});

after(() => {
    medusa.close();
    app.close();
    medusa.closeAllConnections();
    app.closeAllConnections();
});

const pkce = () => {
    const verifier = randomBytes(32).toString("base64url");
    return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
};

async function register(redirectUri = REDIRECT): Promise<Response> {
    return fetch(`${mcpUrl}/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
            client_name: "Raw Client",
            redirect_uris: [redirectUri],
            token_endpoint_auth_method: "none",
            grant_types: ["authorization_code", "refresh_token"],
            response_types: ["code"],
        }),
    });
}

async function submitLogin(html: string, email: string, password: string, action = "login"): Promise<Response> {
    const requestId = /name="request_id" value="([^"]+)"/.exec(html)?.[1];
    assert.ok(requestId, "login page has a request_id");
    return fetch(`${base}/mcp/login`, {
        method: "POST",
        redirect: "manual",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ request_id: requestId, email, password, action }),
    });
}

class TestOAuthProvider implements OAuthClientProvider {
    code?: string;
    private info?: OAuthClientInformationMixed;
    private saved?: OAuthTokens;
    private verifier = "";
    redirectUrl = REDIRECT;
    clientMetadata: OAuthClientMetadata = {
        client_name: "SDK Client",
        redirect_uris: [REDIRECT],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
    };
    clientInformation = () => this.info;
    saveClientInformation = (info: OAuthClientInformationMixed) => void (this.info = info);
    tokens = () => this.saved;
    saveTokens = (tokens: OAuthTokens) => void (this.saved = tokens);
    saveCodeVerifier = (verifier: string) => void (this.verifier = verifier);
    codeVerifier = () => this.verifier;
    async redirectToAuthorization(url: URL): Promise<void> {
        const page = await fetch(url);
        assert.equal(page.status, 200);
        const login = await submitLogin(await page.text(), EMAIL, PASSWORD);
        assert.equal(login.status, 302);
        this.code = new URL(login.headers.get("location")!).searchParams.get("code") ?? undefined;
    }
}

async function connectedClient(provider: TestOAuthProvider): Promise<Client> {
    const connect = async () => {
        const client = new Client({ name: "e2e", version: "1.0.0" });
        const transport = new StreamableHTTPClientTransport(new URL(mcpUrl), { authProvider: provider });
        await client.connect(transport);
        return { client, transport };
    };
    const first = await connect().catch(async (error) => {
        assert.ok(error instanceof UnauthorizedError, String(error));
        return undefined;
    });
    if (first) return first.client;
    assert.ok(provider.code, "authorization code captured");
    const transport = new StreamableHTTPClientTransport(new URL(mcpUrl), { authProvider: provider });
    await transport.finishAuth(provider.code);
    const client = new Client({ name: "e2e", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(mcpUrl), { authProvider: provider }));
    return client;
}

async function rawTokens(): Promise<{ clientId: string; tokens: Record<string, string> }> {
    const client = (await (await register()).json()) as { client_id: string };
    const { verifier, challenge } = pkce();
    const authorize = await fetch(`${mcpUrl}/authorize?${new URLSearchParams({ client_id: client.client_id, redirect_uri: REDIRECT, response_type: "code", code_challenge: challenge, code_challenge_method: "S256", state: "s1" })}`);
    const login = await submitLogin(await authorize.text(), EMAIL, PASSWORD);
    const redirect = new URL(login.headers.get("location")!);
    assert.equal(redirect.searchParams.get("state"), "s1");
    const tokens = await exchange({ client_id: client.client_id, grant_type: "authorization_code", code: redirect.searchParams.get("code")!, code_verifier: verifier, redirect_uri: REDIRECT });
    return { clientId: client.client_id, tokens: (await tokens.json()) as Record<string, string> };
}

const exchange = (params: Record<string, string>) =>
    fetch(`${mcpUrl}/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(params) });

const rpc = (token: string) =>
    fetch(mcpUrl, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });

describe("oauth + mcp over http", () => {
    it("rejects an unauthenticated POST with resource_metadata", async () => {
        const res = await fetch(mcpUrl, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
        assert.equal(res.status, 401);
        assert.match(res.headers.get("www-authenticate") ?? "", /resource_metadata="http:\/\/127\.0\.0\.1:\d+\/\.well-known\/oauth-protected-resource\/mcp"/);
    });

    it("answers GET and DELETE with 405 and Allow: POST, and healthz without auth", async () => {
        for (const method of ["GET", "DELETE"]) {
            const res = await fetch(mcpUrl, { method });
            assert.equal(res.status, 405);
            assert.equal(res.headers.get("allow"), "POST");
        }
        assert.equal((await fetch(`${base}/healthz`)).status, 200);
    });

    it("serves discovery documents under the base path", async () => {
        const prm = await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json();
        assert.deepEqual(prm, { resource: mcpUrl, authorization_servers: [mcpUrl], resource_name: "Test Medusa", bearer_methods_supported: ["header"] });
        const meta = await (await fetch(`${base}/.well-known/oauth-authorization-server/mcp`)).json();
        assert.equal(meta.issuer, mcpUrl);
        assert.equal(meta.authorization_endpoint, `${mcpUrl}/authorize`);
        assert.equal(meta.token_endpoint, `${mcpUrl}/token`);
        assert.equal(meta.registration_endpoint, `${mcpUrl}/register`);
        assert.equal(meta.revocation_endpoint, `${mcpUrl}/revoke`);
        assert.deepEqual(meta.code_challenge_methods_supported, ["S256"]);
        assert.ok(meta.token_endpoint_auth_methods_supported.includes("none"));
        const oidc = await fetch(`${base}/.well-known/openid-configuration/mcp`);
        assert.equal(oidc.status, 404);
        assert.match(oidc.headers.get("content-type") ?? "", /application\/json/);
    });

    it("signs in through the SDK client and calls the tools", async () => {
        const client = await connectedClient(new TestOAuthProvider());
        const tools = await client.listTools();
        assert.deepEqual(
            tools.tools.map((t) => t.name).sort(),
            ["describe_operation", "run_mutation", "run_query", "search_operations", ...SHOP_TOOLS.map((tool) => tool.name)].sort(),
        );
        const readOnly = new Set(tools.tools.filter((t) => t.annotations?.readOnlyHint).map((t) => t.name));
        assert.ok(readOnly.has("shop_overview") && !readOnly.has("shop_set_prices"));
        assert.equal(tools.tools.find((t) => t.name === "run_query")?.annotations?.readOnlyHint, true);
        assert.equal(tools.tools.find((t) => t.name === "run_mutation")?.annotations?.destructiveHint, true);
        assert.match(client.getInstructions() ?? "", /search_operations/);

        const search = await client.callTool({ name: "search_operations", arguments: { query: "get product {id}", api: "admin", limit: 50 } });
        assert.match(JSON.stringify(search.content), /AdminGetProductsId/);

        const read = await client.callTool({
            name: "run_query",
            arguments: { operation_id: "AdminGetProductsId", path_params: { id: "prod_1" }, query: { fields: "*variants,+metadata" } },
        });
        assert.equal(read.isError, undefined);
        assert.match(JSON.stringify(read.content), /prod_1/);
        const call = fake.requests.findLast((r) => r.url?.startsWith("/admin/products/prod_1"));
        assert.equal(call?.method, "GET");
        assert.equal(decodeURIComponent(call?.url ?? ""), "/admin/products/prod_1?fields=*variants,+metadata");
        assert.ok(fake.valid.has(call?.headers.authorization?.replace("Bearer ", "") ?? ""));

        const write = await client.callTool({ name: "run_mutation", arguments: { operation_id: "AdminPostProducts", body: { title: "Shirt", options: [{ title: "Size" }] } } });
        assert.equal(write.isError, undefined);
        const post = fake.requests.findLast((r) => r.method === "POST" && r.url === "/admin/products");
        assert.deepEqual(JSON.parse(post!.body), { title: "Shirt", options: [{ title: "Size" }] });

        const wrongTool = await client.callTool({ name: "run_query", arguments: { operation_id: "AdminPostProducts" } });
        assert.equal(wrongTool.isError, true);
        assert.match(JSON.stringify(wrongTool.content), /run_mutation/);
        await client.close();
    });

    it("re-renders the login page with 401 on a wrong password", async () => {
        const client = (await (await register()).json()) as { client_id: string };
        const { challenge } = pkce();
        const authorize = await fetch(`${mcpUrl}/authorize?${new URLSearchParams({ client_id: client.client_id, redirect_uri: REDIRECT, response_type: "code", code_challenge: challenge, code_challenge_method: "S256" })}`);
        assert.match(authorize.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
        assert.doesNotMatch(authorize.headers.get("content-security-policy") ?? "", /form-action/);
        assert.equal(authorize.headers.get("cache-control"), "no-store");
        const html = await authorize.text();
        assert.match(html, /Raw Client/);
        const bad = await submitLogin(html, EMAIL, "wrong");
        assert.equal(bad.status, 401);
        const retry = await bad.text();
        assert.match(retry, /Invalid email or password/);
        const good = await submitLogin(retry, EMAIL, PASSWORD);
        assert.equal(good.status, 302);
    });

    it("redirects with access_denied when the user denies", async () => {
        const client = (await (await register()).json()) as { client_id: string };
        const { challenge } = pkce();
        const authorize = await fetch(`${mcpUrl}/authorize?${new URLSearchParams({ client_id: client.client_id, redirect_uri: REDIRECT, response_type: "code", code_challenge: challenge, code_challenge_method: "S256", state: "abc" })}`);
        const denied = await submitLogin(await authorize.text(), "", "", "deny");
        assert.equal(denied.status, 302);
        const url = new URL(denied.headers.get("location")!);
        assert.equal(url.searchParams.get("error"), "access_denied");
        assert.equal(url.searchParams.get("state"), "abc");
    });

    it("makes codes single use and enforces PKCE", async () => {
        const client = (await (await register()).json()) as { client_id: string };
        const start = async () => {
            const { verifier, challenge } = pkce();
            const authorize = await fetch(`${mcpUrl}/authorize?${new URLSearchParams({ client_id: client.client_id, redirect_uri: REDIRECT, response_type: "code", code_challenge: challenge, code_challenge_method: "S256" })}`);
            const login = await submitLogin(await authorize.text(), EMAIL, PASSWORD);
            return { verifier, code: new URL(login.headers.get("location")!).searchParams.get("code")! };
        };
        const params = (code: string, verifier: string) => ({ client_id: client.client_id, grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: REDIRECT });

        const first = await start();
        assert.equal((await exchange(params(first.code, first.verifier))).status, 200);
        const replay = await exchange(params(first.code, first.verifier));
        assert.equal(replay.status, 400);
        assert.equal((await replay.json()).error, "invalid_grant");

        const second = await start();
        const mismatch = await exchange(params(second.code, pkce().verifier));
        assert.equal(mismatch.status, 400);
        assert.equal((await mismatch.json()).error, "invalid_grant");

        const third = await start();
        const wrongRedirect = await exchange({ ...params(third.code, third.verifier), redirect_uri: "http://localhost:1/other" });
        assert.equal((await wrongRedirect.json()).error, "invalid_grant");
    });

    it("rejects a registration with a disallowed redirect host", async () => {
        const res = await register("https://evil.example/callback");
        assert.equal(res.status, 400);
        assert.equal((await res.json()).error, "invalid_client_metadata");
        assert.equal((await register("http://claude.ai/callback")).status, 400);
        assert.equal((await register("https://claude.ai/api/mcp/auth_callback")).status, 201);
    });

    it("rejects a resource that is not this server", async () => {
        const client = (await (await register()).json()) as { client_id: string };
        const { challenge } = pkce();
        const authorize = await fetch(
            `${mcpUrl}/authorize?${new URLSearchParams({ client_id: client.client_id, redirect_uri: REDIRECT, response_type: "code", code_challenge: challenge, code_challenge_method: "S256", resource: "https://other.example/mcp" })}`,
            { redirect: "manual" },
        );
        assert.equal(authorize.status, 302);
        assert.equal(new URL(authorize.headers.get("location")!).searchParams.get("error"), "invalid_target");

        const ok = await fetch(`${mcpUrl}/authorize?${new URLSearchParams({ client_id: client.client_id, redirect_uri: REDIRECT, response_type: "code", code_challenge: challenge, code_challenge_method: "S256", resource: `${mcpUrl}/` })}`);
        assert.equal(ok.status, 200);
    });

    it("rotates refresh tokens and drops the grant when Medusa rejects the user", async () => {
        const { clientId, tokens } = await rawTokens();
        assert.equal((await rpc(tokens.access_token)).status, 200);

        const refreshed = await exchange({ client_id: clientId, grant_type: "refresh_token", refresh_token: tokens.refresh_token });
        assert.equal(refreshed.status, 200);
        const next = (await refreshed.json()) as Record<string, string>;
        assert.notEqual(next.refresh_token, tokens.refresh_token);
        assert.equal((await rpc(next.access_token)).status, 200);

        const reused = await exchange({ client_id: clientId, grant_type: "refresh_token", refresh_token: tokens.refresh_token });
        assert.equal(reused.status, 400);
        assert.equal((await reused.json()).error, "invalid_grant");

        fake.meStatus = 401;
        try {
            const denied = await exchange({ client_id: clientId, grant_type: "refresh_token", refresh_token: next.refresh_token });
            assert.equal(denied.status, 400);
            assert.equal((await denied.json()).error, "invalid_grant");
        } finally {
            fake.meStatus = 200;
        }
        assert.equal((await rpc(next.access_token)).status, 401);
    });

    it("revokes a grant through the refresh token", async () => {
        const { clientId, tokens } = await rawTokens();
        const revoked = await fetch(`${mcpUrl}/revoke`, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ client_id: clientId, token: tokens.refresh_token, token_type_hint: "refresh_token" }),
        });
        assert.equal(revoked.status, 200);
        assert.equal((await rpc(tokens.access_token)).status, 401);
    });
});
