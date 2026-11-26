import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { StdioConfig } from "./config.js";
import { loginMedusa, pastHalfLife, refreshMedusaToken, isExpired } from "./medusa-auth.js";
import type { Catalog } from "./oas.js";
import { createMcpServer } from "./tools.js";

export function createTokenSource(config: StdioConfig): () => Promise<string> {
    let token: string | undefined;
    let pending: Promise<string> | undefined;

    const login = () => loginMedusa(config.medusaUrl, config.username, config.password);

    async function renew(current: string | undefined): Promise<string> {
        if (!current) return login();
        if (isExpired(current)) return login();
        try {
            return await refreshMedusaToken(config.medusaUrl, current);
        } catch {
            return login();
        }
    }

    return async () => {
        if (token && !pastHalfLife(token)) return token;
        pending ??= renew(token)
            .then((fresh) => (token = fresh))
            .finally(() => {
                pending = undefined;
            });
        return pending;
    };
}

export async function runStdio(config: StdioConfig, catalog: Catalog): Promise<void> {
    const getToken = createTokenSource(config);
    const server = createMcpServer({
        catalog,
        medusa: { baseUrl: config.medusaUrl, publishableKey: config.publishableKey },
        serverName: config.serverName,
        resolveSession: async () => ({ email: config.username, token: await getToken() }),
        audit: (line) => console.error(line),
    });
    await server.connect(new StdioServerTransport());
}
