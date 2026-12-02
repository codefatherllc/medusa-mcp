# medusa-mcp

MCP server for Medusa v2 (Admin + Store APIs). Remote http mode with OAuth 2.1, plus `--stdio`. Rewrite of SGFGOV/medusa-mcp; none of the upstream code remains.

## Layout

- `src/index.ts` entry (http by default, `--stdio`), SIGTERM shutdown
- `src/config.ts` env parsing, redirect-host allowlist
- `src/oas.ts` catalog from `oas/*.json`: search, describe (param summaries, body deref with cycle guard and size cap)
- `src/medusa.ts` fetch client (path substitution, qs query, body, auth headers, truncation); `src/medusa-auth.ts` login/refresh/me + JWT times
- `src/tools.ts` MCP server: the four generic tools, the shop tools from `src/shop/registry.ts`, instructions, audit log
- `src/shop/` task-level shop tools (one Medusa client per call, `client.ts`): `registry.ts` (names, zod inputs, CLI command names), `overview.ts`, `products.ts` + `content.ts` (description checks and writing guide), `pricing.ts`, `inventory.ts`, `orders.ts`, `channels.ts` (brand = sales channel `metadata.brand`), `catalog.ts` (shared product/variant/price loading), `placement.ts` (placement codes read from the backend's `GET /admin/product-placement` check, never recomputed here)
- `src/cli.ts` the same shop tools as a CLI (`node dist/cli.js <command> '<json>'`)
- `src/http.ts` express app: SDK OAuth handlers under `basePath`, discovery docs, stateless MCP endpoint
- `src/auth/provider.ts` `OAuthServerProvider` backed by Medusa login; `store.ts` Redis/Memory; `login-page.ts`
- `src/stdio.ts` stdio transport and lazy Medusa token source
- `scripts/update-oas.mjs` regenerates `oas/` (`npm run update-oas -- <medusa version>`)

## Commands

`npm run build | typecheck | lint | test`. Tests use `node:test` via tsx; `test/oauth.e2e.test.ts` drives the full OAuth flow with the SDK client against a fake Medusa.

## Invariants

- Generic tools stay generic: operation ids are namespaced `Admin*` / `Store*`; reads (`run_query`, GET) and writes (`run_mutation`) stay separate tools.
- Shop tools: read tools are `readOnlyHint`, write tools `destructiveHint` and preview unless `apply: true`. Brands are resolved from sales channel `metadata.brand`, never hard-coded.
- `shop_set_prices` must resend every non-price-list price with its `rules` and quantity tiers: Medusa replaces the price set and dedupes prices by currency + rules + tiers.
- Product descriptions are plain text (storefronts print them with `white-space: pre-line`); HTML is rejected.
- HTTP is stateless: a new McpServer and transport per request. No sessions.
- `mcpAuthRouter` is not used (hard-coded root paths); handlers are mounted manually under `basePath` of `MCP_PUBLIC_URL`, which is both resource URL and issuer.
- Each user acts with their own Medusa JWT, kept server-side in a grant. Our tokens are opaque, stored as sha256, and never reveal the JWT. Refresh failure on a 4xx deletes the grant.
- Redirect URIs at client registration must match `MCP_ALLOWED_REDIRECT_HOSTS`.
- Never log query values or bodies. The OpenAPI specs are not edited by hand.
