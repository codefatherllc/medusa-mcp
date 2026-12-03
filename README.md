# medusa-mcp

An MCP server for the [Medusa](https://medusajs.com) v2 Admin and Store REST APIs. It runs as a remote server with OAuth 2.1 sign-in against Medusa admin accounts (for claude.ai and Claude Code), or locally over stdio.

Forked from [SGFGOV/medusa-mcp](https://github.com/SGFGOV/medusa-mcp), maintained at [codefatherllc/medusa-mcp](https://github.com/codefatherllc/medusa-mcp). The upstream implementation was rewritten: it only supported stdio, dropped query parameters, called most admin routes with literal `{id}` placeholders and sent empty request bodies.

## Tools

Two layers: shop tools for day-to-day work, and generic tools that reach every Admin and Store route.

### Shop tools

Task-level tools that hide the raw API. Every storefront of the backend is a sales channel tagged `metadata.brand` (here `vapekitchen` and `umyjwoz`); tools take `brand` to scope to one and resolve it from the channels, so nothing brand-specific is hard-coded. Write tools **preview by default** and change nothing until called again with `apply: true`.

| Tool | Purpose | Hint |
| --- | --- | --- |
| `shop_overview` | Dashboard per shop: product counts, description/image/stock problems, orders and revenue for the last N days, the work queue (to fulfill, to ship, unpaid) | read-only |
| `shop_find_products` | Search and audit products: brands, categories, base prices, stock per variant, detected issues (content, stock, placement); filter by `issue` for a work list; `include_description` adds full text, options and metadata for bulk rewriting | read-only |
| `shop_get_product` | One product by id, handle or SKU: description, lead sentence, issues, metadata, every price with rules, stock per location | read-only |
| `shop_update_products` | Title, subtitle, description, status, metadata for up to 50 products; checks descriptions; metadata merged, `null` removes a key | destructive |
| `shop_set_prices` | Base price by SKU, variant id or whole product: new amount or percent; keeps region prices, tiers and price lists | destructive |
| `shop_stock_report` | Variants at or below a stock threshold, lowest first | read-only |
| `shop_set_stock` | Set or adjust stocked quantity by SKU at a location; warns below reserved | destructive |
| `shop_list_orders` | Compact order rows; views `to_fulfill`, `to_ship`, `unpaid`, `open`; date, status and text filters | read-only |
| `shop_get_order` | One order by id or number: items with fulfilled/shipped counts, addresses, pickup data, payments, fulfillments, tracking, next actions | read-only |
| `shop_order_action` | `capture_payment`, `refund`, `fulfill`, `generate_label` (InPost/DHL, billable), `mark_shipped`, `mark_delivered`, `cancel_fulfillment`, `cancel_order`, `complete_order` | destructive |

A product belongs to exactly one shop and to categories below that shop's root category. `shop_find_products` and `shop_get_product` report the ones that do not with four placement codes among the issues: `no_channel` (in no shop), `multiple_channels` (in several shops), `no_category`, and `category_outside_shop` (a category that is not below its shop's root). The check is the backend's, not repeated here: both tools read `GET /admin/product-placement`, so the backend must have that route, and both fail when it does not. `issue: "any_placement"` is the work list; a product in no shop only shows when `brand` is omitted. `any_content` matches content issues only, neither stock nor placement.

Product descriptions are plain text on both storefronts (printed with line breaks kept), and the same text is the meta description, `og:description`, JSON-LD and feed text. `shop_update_products` therefore rejects HTML and flags Markdown, short or overlong text, a lead sentence over 160 characters, Polish text without diacritics and descriptions duplicated in the batch; its tool description carries the writing guide (`src/shop/content.ts`).

Price changes replace the variant's price set in Medusa, so `shop_set_prices` resends every existing price (with its rules and quantity tiers) and changes only the base price of the given currency. Price-list prices are excluded from the payload and stay untouched.

Typical flows:

- Descriptions: `shop_find_products {"brand":"umyjwoz","issue":"any_content","include_description":true,"limit":20}` → write the texts → `shop_update_products {"updates":[...]}` (preview) → same with `"apply":true`.
- Placement: `shop_find_products {"issue":"any_placement"}` → fix the sales channel or categories of each product in the admin (the shop tools do not change them).
- Delivery: `shop_set_stock {"changes":[{"sku":"SKU-123","adjust":24}]}` → `"apply":true`.
- Repricing: `shop_set_prices {"changes":[{"product":"product-handle","percent":8}]}` → `"apply":true`.
- Shipping: `shop_list_orders {"view":"to_fulfill"}` → `shop_order_action {"order":"1042","action":"fulfill"}` → `generate_label` → `mark_shipped`.

### Generic tools

Four tools cover the whole API instead of one per route (the full API would be ~165 KB of tool definitions):

| Tool | Purpose | Hint |
| --- | --- | --- |
| `search_operations` | Keyword search over all Admin and Store operations; empty query lists tags | read-only |
| `describe_operation` | Parameters (summarised) and dereferenced request body schema for one operation | read-only |
| `run_query` | Run a GET operation, by `operation_id` or raw `path` | read-only |
| `run_mutation` | Run a POST or DELETE operation, by `operation_id` or raw `path` + `method` | destructive |

Operation ids are namespaced: `AdminGetProducts`, `StoreGetProducts`. A raw `path` must start with `/admin/` or `/store/`, so custom routes work too. Reads and writes are separate tools so a client can auto-approve `run_query` and confirm `run_mutation`.

Admin calls use the signed-in user's Medusa JWT. Store calls send `x-publishable-api-key` (the `publishable_key` input, else `MEDUSA_PUBLISHABLE_KEY`). Responses over 100 000 characters are truncated. Every call is audit-logged (time, user, tool, method, path, status, duration), one line per Medusa request for the shop tools; query values and bodies are never logged.

## How auth works (http mode)

The server is both OAuth resource server and authorization server, using the MCP SDK's handlers.

1. The client POSTs to the MCP endpoint, gets `401` with a `resource_metadata` link and discovers the endpoints (`/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server`), then registers itself (dynamic client registration).
2. The user is sent to `/authorize`, which shows a sign-in page. The email and password are checked against Medusa (`POST /auth/user/emailpass`), so only Medusa admin users can sign in.
3. The server issues its own opaque access token (1 hour) and refresh token (30 days, rotated on every use). Tokens are stored hashed. The user's Medusa JWT stays server-side in a "grant".
4. On each request the server loads the grant and calls Medusa with that user's JWT, refreshing it (`/auth/token/refresh`) once it is past half its lifetime.

State lives in Redis when `REDIS_URL` is set, otherwise in memory (lost on restart, everyone signs in again). MCP requests are stateless: a fresh server and transport per request.

## Configuration

| Variable | Default | Notes |
| --- | --- | --- |
| `MEDUSA_BACKEND_URL` | `http://localhost:9000` | Medusa base URL |
| `MEDUSA_PUBLISHABLE_KEY` | - | Default key for `/store/` calls |
| `MCP_PUBLIC_URL` | - | Required in http mode. Public URL of the MCP endpoint, e.g. `https://example.com/mcp`. Resource URL and OAuth issuer. https unless localhost |
| `PORT` | `3000` | |
| `REDIS_URL` | - | Token and client store; in-memory if unset |
| `MCP_ALLOWED_REDIRECT_HOSTS` | `claude.ai,claude.com,localhost,127.0.0.1` | Hostnames allowed in client redirect URIs (exact match; https only, http for loopback) |
| `MCP_SERVER_NAME` | `Medusa` | Shown on the sign-in page and in discovery |
| `MEDUSA_USERNAME` / `MEDUSA_PASSWORD` | - | stdio mode only |

## Running

```sh
npm ci && npm run build

# http (OAuth)
MEDUSA_BACKEND_URL=http://localhost:9000 MCP_PUBLIC_URL=http://localhost:3000/mcp node dist/index.js

# stdio (local, signs in with MEDUSA_USERNAME / MEDUSA_PASSWORD)
MEDUSA_USERNAME=admin@example.com MEDUSA_PASSWORD=... node dist/index.js --stdio

# docker
docker build -t medusa-mcp .
docker run -p 3000:3000 -e MEDUSA_BACKEND_URL=... -e MCP_PUBLIC_URL=https://example.com/mcp -e REDIS_URL=redis://... medusa-mcp
```

Run it behind a reverse proxy that forwards the `/mcp` prefix and the `/.well-known/oauth-*/mcp` paths. `GET /healthz` is for health checks and should not be routed publicly.

Stdio client config:

```json
{ "mcpServers": { "medusa": { "command": "node", "args": ["/path/to/dist/index.js", "--stdio"], "env": { "MEDUSA_BACKEND_URL": "http://localhost:9000", "MEDUSA_USERNAME": "...", "MEDUSA_PASSWORD": "..." } } } }
```

## Connecting

- claude.ai: Settings, Connectors, Add custom connector, enter the `MCP_PUBLIC_URL`, then sign in with a Medusa admin account.
- Claude Code: `claude mcp add --transport http medusa https://example.com/mcp`, then `/mcp` to authenticate.

### VapeKitchen operations

The live connector runs at `https://vapekitchen.pl/mcp` through the VapeKitchen nginx.

- In claude.ai, open Settings → Connectors → Add custom connector and enter `https://vapekitchen.pl/mcp`.
- In Claude Code, run `claude mcp add --transport http vapekitchen https://vapekitchen.pl/mcp` and open `/mcp` to authenticate.

Sign in with your Medusa admin email and password. OAuth uses dynamic client registration and
PKCE. The server calls Medusa with each user's JWT and loads the redirect host allowlist from
`MCP_ALLOWED_REDIRECT_HOSTS` in `vapekitchen-app/vapekitchen/docker-compose.prod.yml`. Follow the [security notes](#security-notes)
for session expiry and revocation.

The [Shop CLI](#shop-cli) also runs inside the deployed container. From the host checkout of
`vapekitchen-app/vapekitchen` (`/home/debian/vapekitchen/app`), pass your Medusa credentials as environment variables and use the same JSON inputs.

```bash
docker compose -f docker-compose.prod.yml --env-file .env.production exec \
  -e MEDUSA_USERNAME -e MEDUSA_PASSWORD mcp node dist/cli.js overview '{"days":7}'
```

## Updating the API spec

`oas/admin.json` and `oas/store.json` are generated from Medusa's published OpenAPI specs and match the Medusa version in production:

```sh
npm run update-oas -- 2.16.0
```

## Security notes

- Sessions slide while used: access tokens last an hour, refresh tokens rotate, and each refresh also renews the Medusa JWT, so an active session lasts roughly as long as it is used. If a client sits idle for longer than the Medusa JWT lifetime (1 day by default), the next refresh fails and the user must reconnect.
- Deleting an admin user in Medusa ends their MCP access within an hour: the next refresh fails and the grant is dropped.
- Dynamic client registration is open, so redirect URIs are restricted to `MCP_ALLOWED_REDIRECT_HOSTS` to stop phishing via lookalike clients. The sign-in page shows the client name and the redirect host.
- Sign-in attempts are limited to 10 failures per 15 minutes per IP.

## Shop CLI

The shop tools also run from a terminal, with the same JSON inputs, signing in with `MEDUSA_USERNAME` / `MEDUSA_PASSWORD`:

```sh
npm run build
export MEDUSA_BACKEND_URL=https://vapekitchen.pl/api MEDUSA_USERNAME=... MEDUSA_PASSWORD=...
node dist/cli.js help
node dist/cli.js overview '{"days":30}'
node dist/cli.js find-products '{"brand":"umyjwoz","issue":"missing_description"}'
node dist/cli.js set-prices '{"changes":[{"sku":"ABC-1","amount":24.99}]}'               # preview
node dist/cli.js set-prices '{"changes":[{"sku":"ABC-1","amount":24.99}],"apply":true}'  # write
node dist/cli.js list-orders '{"view":"to_fulfill"}'
```

Commands: `overview`, `find-products`, `get-product`, `update-products`, `set-prices`, `stock-report`, `set-stock`, `list-orders`, `get-order`, `order-action`. Unknown input keys are rejected. `SHOP_VERBOSE=1` logs each API call to stderr. In the production container: `docker compose exec -e MEDUSA_USERNAME=... -e MEDUSA_PASSWORD=... mcp node dist/cli.js overview`.

## Development

`npm run dev`, `npm test`, `npm run lint`, `npm run typecheck`. MIT licensed.
