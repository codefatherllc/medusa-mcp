import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it, after } from "node:test";
import { MAX_RESPONSE_CHARS, buildRequest, callMedusa, errorPayload, substitutePath, truncate } from "../src/medusa.ts";

const config = { baseUrl: "http://medusa.test", publishableKey: "pk_env" };

describe("substitutePath", () => {
    it("substitutes and encodes", () => {
        assert.equal(substitutePath("/admin/products/{id}/variants/{vid}", { id: "prod 1/x", vid: 7 }), "/admin/products/prod%201%2Fx/variants/7");
    });

    it("rejects a missing param", () => {
        assert.throws(() => substitutePath("/admin/products/{id}", {}), /Missing path parameter "id"/);
    });

    it("rejects leftover braces", () => {
        assert.throws(() => substitutePath("/admin/products/{id", { id: "x" }), /Malformed path/);
        assert.throws(() => substitutePath("/admin/products/id}", {}), /Malformed path/);
        assert.equal(substitutePath("/admin/{a}", { a: "{b}" }), "/admin/%7Bb%7D");
    });

    it("rejects traversal and query smuggling", () => {
        assert.throws(() => substitutePath("/admin/products/{id}", { id: ".." }), /segments/);
        assert.throws(() => substitutePath("/admin/products?x=1"), /query/);
        assert.throws(() => substitutePath("/admin/%2e%2e/auth/user/emailpass"), /encoded/);
        assert.equal(substitutePath("/admin/products/{id}", { id: "%2E%2E" }), "/admin/products/%252E%252E");
    });
});

describe("buildRequest", () => {
    it("encodes arrays and nested objects with qs and skips nulls", () => {
        const { url } = buildRequest(config, {
            method: "GET",
            path: "/admin/orders",
            query: { id: ["a", "b"], created_at: { $gte: "2024-01-01" }, skip: null, fields: "*items" },
            token: "jwt",
        });
        const query = decodeURIComponent(url.split("?")[1]);
        assert.equal(query, "id[0]=a&id[1]=b&created_at[$gte]=2024-01-01&fields=*items");
    });

    it("sends the bearer token for admin and no publishable key", () => {
        const { init } = buildRequest(config, { method: "GET", path: "/admin/products", token: "jwt" });
        assert.deepEqual(init.headers, { accept: "application/json", authorization: "Bearer jwt" });
    });

    it("admin without a token fails", () => {
        assert.throws(() => buildRequest(config, { method: "GET", path: "/admin/products" }), /session token/);
    });

    it("store uses the input key over the env key and sends no authorization", () => {
        const { init } = buildRequest(config, { method: "GET", path: "/store/products", publishableKey: "pk_in", token: "jwt" });
        assert.deepEqual(init.headers, { accept: "application/json", "x-publishable-api-key": "pk_in" });
        const fromEnv = buildRequest(config, { method: "GET", path: "/store/products" });
        assert.equal((fromEnv.init.headers as Record<string, string>)["x-publishable-api-key"], "pk_env");
    });

    it("store needs a publishable key", () => {
        assert.throws(() => buildRequest({ baseUrl: "http://x" }, { method: "GET", path: "/store/products" }), /publishable/);
    });

    it("rejects paths outside admin and store", () => {
        assert.throws(() => buildRequest(config, { method: "GET", path: "/auth/user/emailpass" }), /\/admin\/ or \/store\//);
    });

    it("encodes the body exactly once", () => {
        const { init } = buildRequest(config, { method: "POST", path: "/admin/products", body: { title: "A", n: 1 }, token: "jwt" });
        assert.equal(init.body, '{"title":"A","n":1}');
        assert.equal((init.headers as Record<string, string>)["content-type"], "application/json");
    });

    it("sends no content-type without a body", () => {
        const { init } = buildRequest(config, { method: "DELETE", path: "/admin/products/{id}", pathParams: { id: "p" }, token: "jwt" });
        assert.equal(init.body, undefined);
        assert.equal((init.headers as Record<string, string>)["content-type"], undefined);
    });
});

describe("responses", () => {
    const requests: Array<{ method?: string; url?: string; body: string }> = [];
    const server = createServer(async (req: IncomingMessage, res) => {
        let body = "";
        for await (const chunk of req) body += chunk;
        requests.push({ method: req.method, url: req.url, body });
        if (req.url?.startsWith("/admin/missing")) {
            res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ type: "not_found", message: "nope" }));
            return;
        }
        if (req.url?.startsWith("/admin/html")) {
            res.writeHead(502).end("<html>bad gateway</html>");
            return;
        }
        res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
    });
    const listening = new Promise<string>((resolve) => server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)));
    after(() => server.close());

    it("returns status and text for a 2xx", async () => {
        const baseUrl = await listening;
        const result = await callMedusa({ baseUrl }, { method: "POST", path: "/admin/products", body: { a: 1 }, token: "t" });
        assert.deepEqual({ status: result.status, ok: result.ok, text: result.text }, { status: 200, ok: true, text: '{"ok":true}' });
        assert.equal(requests.at(-1)?.body, '{"a":1}');
    });

    it("maps a Medusa error body", async () => {
        const baseUrl = await listening;
        const result = await callMedusa({ baseUrl }, { method: "GET", path: "/admin/missing", token: "t" });
        assert.equal(result.ok, false);
        assert.deepEqual(errorPayload(result), { status: 404, type: "not_found", message: "nope" });
    });

    it("maps a non-JSON error body", async () => {
        const baseUrl = await listening;
        const result = await callMedusa({ baseUrl }, { method: "GET", path: "/admin/html", token: "t" });
        assert.deepEqual(errorPayload(result), { status: 502, message: "<html>bad gateway</html>" });
    });

    it("truncates long responses with a hint", () => {
        const long = "x".repeat(MAX_RESPONSE_CHARS + 50);
        const out = truncate(long);
        assert.ok(out.startsWith("x".repeat(MAX_RESPONSE_CHARS)));
        assert.match(out, /truncated.*fields, limit or filters/);
        assert.equal(truncate("short"), "short");
    });
});
