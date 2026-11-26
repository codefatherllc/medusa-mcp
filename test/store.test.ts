import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MemoryStore, randomToken, sha256 } from "../src/auth/store.ts";
import { isAllowedRedirectUri, loadHttpConfig, parseRedirectHosts, ConfigError } from "../src/config.ts";

describe("MemoryStore", () => {
    it("expires entries after their ttl", async () => {
        let now = 1_000_000;
        const store = new MemoryStore(() => now);
        await store.set("k", { a: 1 }, 10);
        assert.deepEqual(await store.get("k"), { a: 1 });
        now += 9_999;
        assert.deepEqual(await store.get("k"), { a: 1 });
        now += 1;
        assert.equal(await store.get("k"), undefined);
        await store.close();
    });

    it("take is single use", async () => {
        const store = new MemoryStore();
        await store.set("k", "v", 10);
        assert.equal(await store.take("k"), "v");
        assert.equal(await store.take("k"), undefined);
        assert.equal(await store.get("k"), undefined);
        await store.close();
    });

    it("del removes and values are copies", async () => {
        const store = new MemoryStore();
        const value = { n: 1 };
        await store.set("k", value, 10);
        value.n = 2;
        assert.deepEqual(await store.get("k"), { n: 1 });
        await store.del("k");
        assert.equal(await store.get("k"), undefined);
        await store.close();
    });
});

describe("tokens", () => {
    it("are random base64url and hash to hex", () => {
        const a = randomToken();
        assert.notEqual(a, randomToken());
        assert.match(a, /^[A-Za-z0-9_-]{43}$/);
        assert.match(sha256(a), /^[0-9a-f]{64}$/);
    });
});

describe("redirect host allowlist", () => {
    const hosts = parseRedirectHosts(undefined);

    it("defaults to claude and loopback hosts", () => {
        assert.deepEqual(hosts, ["claude.ai", "claude.com", "localhost", "127.0.0.1"]);
    });

    it("accepts allowed https hosts and loopback http", () => {
        assert.ok(isAllowedRedirectUri("https://claude.ai/api/mcp/auth_callback", hosts));
        assert.ok(isAllowedRedirectUri("http://localhost:33418/callback", hosts));
        assert.ok(isAllowedRedirectUri("http://127.0.0.1:1234/cb", hosts));
    });

    it("rejects other hosts, lookalikes, http on non-loopback, and garbage", () => {
        assert.ok(!isAllowedRedirectUri("https://evil.example/cb", hosts));
        assert.ok(!isAllowedRedirectUri("https://claude.ai.evil.example/cb", hosts));
        assert.ok(!isAllowedRedirectUri("https://sub.claude.ai/cb", hosts));
        assert.ok(!isAllowedRedirectUri("http://claude.ai/cb", hosts));
        assert.ok(!isAllowedRedirectUri("javascript:alert(1)", hosts));
        assert.ok(!isAllowedRedirectUri("not a url", hosts));
    });

    it("honours a custom list", () => {
        assert.ok(isAllowedRedirectUri("https://app.example.com/cb", parseRedirectHosts("app.example.com, claude.ai")));
    });
});

describe("http config", () => {
    const base = { MCP_PUBLIC_URL: "https://vapekitchen.pl/mcp/" };

    it("derives base path and normalises the public url", () => {
        const config = loadHttpConfig(base);
        assert.equal(config.publicUrl, "https://vapekitchen.pl/mcp");
        assert.equal(config.basePath, "/mcp");
        assert.equal(config.port, 3000);
        assert.equal(config.medusaUrl, "http://localhost:9000");
    });

    it("supports a root deployment", () => {
        const config = loadHttpConfig({ MCP_PUBLIC_URL: "https://mcp.example.com" });
        assert.equal(config.basePath, "");
        assert.equal(config.publicUrl, "https://mcp.example.com");
    });

    it("fails fast on bad config", () => {
        assert.throws(() => loadHttpConfig({}), ConfigError);
        assert.throws(() => loadHttpConfig({ MCP_PUBLIC_URL: "http://example.com/mcp" }), /https/);
        assert.throws(() => loadHttpConfig({ ...base, PORT: "abc" }), /PORT/);
        assert.throws(() => loadHttpConfig({ ...base, MEDUSA_BACKEND_URL: "nope" }), /MEDUSA_BACKEND_URL/);
        assert.doesNotThrow(() => loadHttpConfig({ MCP_PUBLIC_URL: "http://localhost:3000/mcp" }));
    });
});
