# medusa-mcp

An MCP server for the [Medusa](https://medusajs.com) v2 Admin and Store REST APIs. It runs as a remote server with OAuth 2.1 sign-in against Medusa admin accounts (for claude.ai and Claude Code), or locally over stdio.

Forked from [SGFGOV/medusa-mcp](https://github.com/SGFGOV/medusa-mcp), maintained at [codefatherllc/medusa-mcp](https://github.com/codefatherllc/medusa-mcp). The upstream implementation was rewritten: it only supported stdio, dropped query parameters, called most admin routes with literal `{id}` placeholders and sent empty request bodies.

## Tools

Four generic tools instead of one per route (the full API would be ~165 KB of tool definitions):

| Tool | Purpose | Hint |
| --- | --- | --- |
| `search_operations` | Keyword search over all Admin and Store operations; empty query lists tags | read-only |
| `describe_operation` | Parameters (summarised) and dereferenced request body schema for one operation | read-only |
| `run_query` | Run a GET operation, by `operation_id` or raw `path` | read-only |
| `run_mutation` | Run a POST or DELETE operation, by `operation_id` or raw `path` + `method` | destructive |

Operation ids are namespaced: `AdminGetProducts`, `StoreGetProducts`. A raw `path` must start with `/admin/` or `/store/`, so custom routes work too. Reads and writes are separate tools so a client can auto-approve `run_query` and confirm `run_mutation`.

Admin calls use the signed-in user's Medusa JWT. Store calls send `x-publishable-api-key` (the `publishable_key` input, else `MEDUSA_PUBLISHABLE_KEY`). Responses over 100 000 characters are truncated. Every call is audit-logged (time, user, tool, method, path, status, duration); query values and bodies are never logged.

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

## Development

`npm run dev`, `npm test`, `npm run lint`, `npm run typecheck`. MIT licensed.
