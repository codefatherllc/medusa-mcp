import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { type Catalog, type Method, type Operation, describeOperation, searchOperations } from "./oas.js";
import { type MedusaClientConfig, callMedusa, errorPayload, truncate } from "./medusa.js";
import { createShopClient } from "./shop/client.js";
import { SHOP_INSTRUCTIONS, SHOP_TOOLS, type ShopTool } from "./shop/registry.js";

export interface Session {
    email: string;
    token?: string;
}

export interface ToolDeps {
    catalog: Catalog;
    medusa: MedusaClientConfig;
    serverName: string;
    resolveSession: (authInfo: unknown) => Promise<Session>;
    audit: (line: string) => void;
}

const INSTRUCTIONS = `Tools for the Medusa v2 Admin and Store REST APIs.

${SHOP_INSTRUCTIONS}

Generic workflow: search_operations (keywords) -> describe_operation (parameters and body schema) -> run_query for reads (GET) or run_mutation for writes (POST/DELETE).
Operation ids are namespaced: AdminGetProducts, StoreGetProducts. Path parameters go in path_params, filters in query, JSON payloads in body.
Without an operation_id you can call any route, including custom ones, by passing path (must start with /admin/ or /store/).

Medusa conventions:
- fields selects what is returned: comma-separated, "*variants" expands a relation, "+metadata" adds to the default fields, "-field" removes one.
- list endpoints take limit and offset and return count; order sorts by a field, prefix it with "-" for descending.
- Filters on list endpoints are plain query keys (q, id, created_at: {$gte: "..."}, ...).
- Large responses are truncated; narrow them with fields and limit.

Store calls need a publishable API key: pass publishable_key, or the server's default is used. List the keys with run_query AdminGetApiKeys and query {"type":"publishable"}; the key's "token" field is the value to pass.`;

const text = (value: string, isError = false): CallToolResult => ({
    content: [{ type: "text", text: value }],
    ...(isError ? { isError } : {}),
});

const fail = (message: string): CallToolResult => text(message, true);

const callShape = {
    operation_id: z.string().optional().describe("Namespaced id such as AdminGetProductsId. Omit to call a raw path."),
    path: z.string().optional().describe("Raw path starting with /admin/ or /store/, used when operation_id is omitted."),
    path_params: z.record(z.string(), z.union([z.string(), z.number()])).optional().describe("Values for {placeholders} in the path."),
    query: z.record(z.string(), z.unknown()).optional().describe("Query parameters; nested objects and arrays are encoded the way Medusa expects."),
    publishable_key: z.string().optional().describe("Publishable API key for /store/ calls."),
};

interface CallInput {
    operation_id?: string;
    method?: Method;
    path?: string;
    path_params?: Record<string, string | number>;
    query?: Record<string, unknown>;
    body?: Record<string, unknown>;
    publishable_key?: string;
}

interface Target {
    method: Method;
    path: string;
}

class TargetError extends Error {}

function operationTarget(op: Operation, readOnly: boolean, method?: Method): Target {
    if (readOnly && op.method !== "GET") throw new TargetError(`${op.id} is a ${op.method} operation; use run_mutation.`);
    if (!readOnly && op.method === "GET") throw new TargetError(`${op.id} is a GET operation; use run_query.`);
    if (method && method !== op.method) throw new TargetError(`${op.id} is a ${op.method} operation, not ${method}.`);
    return { method: op.method, path: op.path };
}

function resolveTarget(catalog: Catalog, input: CallInput, readOnly: boolean): Target {
    if (input.operation_id) {
        const op = catalog.byId.get(input.operation_id);
        if (!op) throw new TargetError(`Unknown operation_id ${input.operation_id}. Use search_operations to find one.`);
        return operationTarget(op, readOnly, input.method);
    }
    if (!input.path) throw new TargetError("Provide operation_id, or path starting with /admin/ or /store/.");
    if (!/^\/(admin|store)\//.test(input.path)) throw new TargetError("path must start with /admin/ or /store/.");
    if (readOnly) return { method: "GET", path: input.path };
    if (!input.method) throw new TargetError("method (POST or DELETE) is required when calling a raw path.");
    return { method: input.method, path: input.path };
}

function auditLine(session: Session | undefined, tool: string, target: Target | undefined, status: number | string, startedAt: number): string {
    const parts = [new Date().toISOString(), session?.email ?? "-", tool, target?.method ?? "-", target?.path ?? "-", status, `${Date.now() - startedAt}ms`];
    return parts.join(" ");
}

async function execute(deps: ToolDeps, tool: string, readOnly: boolean, input: CallInput, authInfo: unknown): Promise<CallToolResult> {
    const startedAt = Date.now();
    let session: Session | undefined;
    let target: Target | undefined;
    let status: number | string = "ERR";
    try {
        target = resolveTarget(deps.catalog, input, readOnly);
        session = await deps.resolveSession(authInfo);
        const result = await callMedusa(deps.medusa, {
            ...target,
            pathParams: input.path_params,
            query: input.query,
            body: readOnly ? undefined : input.body,
            publishableKey: input.publishable_key,
            token: session.token,
        });
        status = result.status;
        if (!result.ok) return fail(truncate(JSON.stringify(errorPayload(result))));
        return text(truncate(result.text || JSON.stringify({ status: result.status })));
    } catch (error) {
        return fail((error as Error).message);
    } finally {
        deps.audit(auditLine(session, tool, target, status, startedAt));
    }
}

async function executeShop(deps: ToolDeps, tool: ShopTool, input: unknown, authInfo: unknown): Promise<CallToolResult> {
    const startedAt = Date.now();
    let session: Session | undefined;
    try {
        session = await deps.resolveSession(authInfo);
        if (!session.token) return fail("No Medusa session token available.");
        const email = session.email;
        const client = createShopClient(deps.medusa, session.token, (method, path, status, ms) =>
            deps.audit([new Date().toISOString(), email, tool.name, method, path, status, `${ms}ms`].join(" ")),
        );
        return text(truncate(JSON.stringify(await tool.run(client, input as never))));
    } catch (error) {
        deps.audit(auditLine(session, tool.name, undefined, "ERR", startedAt));
        return fail((error as Error).message);
    }
}

function registerShopTools(server: McpServer, deps: ToolDeps): void {
    for (const tool of SHOP_TOOLS) {
        server.registerTool(
            tool.name,
            {
                description: tool.description,
                inputSchema: tool.shape,
                annotations: tool.readOnly ? { readOnlyHint: true } : { destructiveHint: true },
            },
            async (input: unknown, extra: { authInfo?: unknown }) => executeShop(deps, tool, input, extra.authInfo),
        );
    }
}

export function createMcpServer(deps: ToolDeps): McpServer {
    const server = new McpServer({ name: deps.serverName, version: "2.0.0" }, { instructions: INSTRUCTIONS });

    server.registerTool(
        "search_operations",
        {
            description:
                "Search the Medusa Admin and Store API operations by keyword (all keywords must match id, method, path, summary or tags). With an empty query, returns the tags and operation counts.",
            inputSchema: {
                query: z.string().optional().describe("Space-separated keywords, e.g. 'product variant'."),
                api: z.enum(["admin", "store"]).optional(),
                limit: z.number().int().min(1).max(100).optional().describe("Default 20, max 100."),
            },
            annotations: { readOnlyHint: true },
        },
        async (input) => text(searchOperations(deps.catalog, input)),
    );

    server.registerTool(
        "describe_operation",
        {
            description: "Describe one operation: path and query parameters (summarised) and the request body schema (dereferenced).",
            inputSchema: { operation_id: z.string().describe("Id from search_operations, e.g. AdminGetProducts.") },
            annotations: { readOnlyHint: true },
        },
        async ({ operation_id }) => {
            const description = describeOperation(deps.catalog, operation_id);
            if (!description) return fail(`Unknown operation_id ${operation_id}. Use search_operations to find one.`);
            return text(JSON.stringify(description));
        },
    );

    server.registerTool(
        "run_query",
        {
            description: "Run a read-only (GET) Medusa call, by operation_id or raw path. Never modifies data.",
            inputSchema: callShape,
            annotations: { readOnlyHint: true },
        },
        async (input, extra) => execute(deps, "run_query", true, input, extra.authInfo),
    );

    server.registerTool(
        "run_mutation",
        {
            description: "Run a Medusa call that changes data (POST or DELETE), by operation_id or raw path. Confirm with the user before destructive changes.",
            inputSchema: {
                ...callShape,
                method: z.enum(["POST", "DELETE"]).optional().describe("Required when calling a raw path."),
                body: z.record(z.string(), z.unknown()).optional().describe("JSON request body."),
            },
            annotations: { destructiveHint: true },
        },
        async (input, extra) => execute(deps, "run_mutation", false, input, extra.authInfo),
    );

    registerShopTools(server, deps);
    return server;
}
