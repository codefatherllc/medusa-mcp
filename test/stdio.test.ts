import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, describe, it } from "node:test";
import { createTokenSource } from "../src/stdio.ts";

const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
const jwt = (iat: number, id: string) => `${encode({ alg: "none" })}.${encode({ iat, exp: iat + 86400, id })}.s`;
const now = () => Math.floor(Date.now() / 1000);

const state = { loginIat: now(), refreshOk: true, calls: [] as string[] };
const server = createServer((req, res) => {
    state.calls.push(req.url ?? "");
    if (req.url === "/auth/token/refresh" && !state.refreshOk) return void res.writeHead(401).end("{}");
    const iat = req.url === "/auth/user/emailpass" ? state.loginIat : now();
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ token: jwt(iat, req.url ?? "") }));
});
const listening = new Promise<string>((resolve) => server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)));
after(() => server.close());

describe("stdio token source", () => {
    it("logs in lazily, reuses a fresh token, refreshes past half-life, and logs in again when refresh fails", async () => {
        const medusaUrl = await listening;
        const getToken = createTokenSource({ medusaUrl, serverName: "x", username: "u", password: "p" });
        assert.deepEqual(state.calls, []);

        state.loginIat = now() - 50_000;
        const stale = await getToken();
        assert.deepEqual(state.calls, ["/auth/user/emailpass"]);

        const refreshed = await getToken();
        assert.notEqual(refreshed, stale);
        assert.deepEqual(state.calls, ["/auth/user/emailpass", "/auth/token/refresh"]);
        assert.equal(await getToken(), refreshed);
        assert.equal(state.calls.length, 2);
    });

    it("falls back to a login when the refresh is rejected", async () => {
        const medusaUrl = await listening;
        state.calls.length = 0;
        state.loginIat = now() - 50_000;
        state.refreshOk = false;
        const getToken = createTokenSource({ medusaUrl, serverName: "x", username: "u", password: "p" });
        await getToken();
        await getToken();
        assert.deepEqual(state.calls, ["/auth/user/emailpass", "/auth/token/refresh", "/auth/user/emailpass"]);
    });
});
