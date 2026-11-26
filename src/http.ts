import cors from "cors";
import express, { type Express } from "express";
import { rateLimit } from "express-rate-limit";
import { authorizationHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/authorize.js";
import { clientRegistrationHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/register.js";
import { metadataHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/metadata.js";
import { revocationHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/revoke.js";
import { tokenHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/token.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { HttpConfig } from "./config.js";
import { renderMessagePage } from "./auth/login-page.js";
import { MedusaOAuthProvider } from "./auth/provider.js";
import type { Store } from "./auth/store.js";
import type { Catalog } from "./oas.js";
import { createMcpServer } from "./tools.js";

const CLIENT_SECRET_TTL_SECONDS = 365 * 24 * 60 * 60;
const AUTH_METHODS = ["client_secret_post", "none"];

const jsonRpcError = (message: string) => ({ jsonrpc: "2.0", error: { code: -32000, message }, id: null });

function wellKnown(config: HttpConfig, name: string): string {
    return `/.well-known/${name}${config.basePath}`;
}

function authorizationServerMetadata(config: HttpConfig) {
    const url = config.publicUrl;
    return {
        issuer: url,
        authorization_endpoint: `${url}/authorize`,
        token_endpoint: `${url}/token`,
        registration_endpoint: `${url}/register`,
        revocation_endpoint: `${url}/revoke`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: AUTH_METHODS,
        revocation_endpoint_auth_methods_supported: AUTH_METHODS,
    };
}

function protectedResourceMetadata(config: HttpConfig) {
    return {
        resource: config.publicUrl,
        authorization_servers: [config.publicUrl],
        resource_name: config.serverName,
        bearer_methods_supported: ["header"],
    };
}

function loginRateLimit() {
    return rateLimit({
        windowMs: 15 * 60 * 1000,
        limit: 10,
        skipSuccessfulRequests: true,
        standardHeaders: true,
        legacyHeaders: false,
        handler: (_req, res) => {
            res.status(429).type("html").send(renderMessagePage("Too many attempts", "Please wait a few minutes before trying again."));
        },
    });
}

export function createApp(config: HttpConfig, store: Store, catalog: Catalog): Express {
    const provider = new MedusaOAuthProvider({
        store,
        resourceUrl: config.publicUrl,
        loginPath: `${config.basePath}/login`,
        serverName: config.serverName,
        medusaUrl: config.medusaUrl,
        allowedRedirectHosts: config.allowedRedirectHosts,
    });
    const app = express();
    app.disable("x-powered-by");
    app.set("trust proxy", "loopback, linklocal, uniquelocal");

    app.get("/healthz", (_req, res) => {
        res.status(200).send("ok");
    });

    app.use(`${config.basePath}/authorize`, authorizationHandler({ provider }));
    app.use(`${config.basePath}/token`, tokenHandler({ provider }));
    app.use(`${config.basePath}/register`, clientRegistrationHandler({ clientsStore: provider.clientsStore, clientSecretExpirySeconds: CLIENT_SECRET_TTL_SECONDS }));
    app.use(`${config.basePath}/revoke`, revocationHandler({ provider }));
    app.post(`${config.basePath}/login`, loginRateLimit(), express.urlencoded({ extended: false }), (req, res, next) => {
        provider.handleLogin(req, res).catch(next);
    });

    app.use(wellKnown(config, "oauth-protected-resource"), metadataHandler(protectedResourceMetadata(config)));
    app.use(wellKnown(config, "oauth-authorization-server"), metadataHandler(authorizationServerMetadata(config)));

    const mcp = express.Router();
    mcp.use(cors({ exposedHeaders: ["WWW-Authenticate"] }));
    mcp.post(
        "/",
        requireBearerAuth({
            verifier: provider,
            resourceMetadataUrl: `${new URL(config.publicUrl).origin}${wellKnown(config, "oauth-protected-resource")}`,
            expectedResource: new URL(config.publicUrl),
        }),
        express.json({ limit: "4mb" }),
        async (req, res) => {
            const server = createMcpServer({
                catalog,
                medusa: { baseUrl: config.medusaUrl, publishableKey: config.publishableKey },
                serverName: config.serverName,
                resolveSession: async (authInfo) => {
                    const extra = (authInfo as { extra?: { email: string; medusaToken: string } } | undefined)?.extra;
                    if (!extra) throw new Error("Not authenticated");
                    return { email: extra.email, token: extra.medusaToken };
                },
                audit: (line) => console.log(line),
            });
            const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
            res.on("close", () => {
                void transport.close();
                void server.close();
            });
            try {
                await server.connect(transport);
                await transport.handleRequest(req, res, req.body);
            } catch (error) {
                console.error("mcp request failed:", (error as Error).message);
                if (!res.headersSent) res.status(500).json(jsonRpcError("Internal server error"));
            }
        },
    );
    mcp.all("/", (_req, res) => {
        res.set("Allow", "POST").status(405).json(jsonRpcError("Method not allowed"));
    });
    app.use(config.basePath || "/", mcp);
    app.use((_req, res) => {
        res.status(404).json({ error: "not_found" });
    });

    return app;
}
