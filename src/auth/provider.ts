import type { Request, Response } from "express";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import type { AuthorizationParams, OAuthServerProvider } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import {
    InvalidClientMetadataError,
    InvalidGrantError,
    InvalidScopeError,
    InvalidTargetError,
    InvalidTokenError,
    ServerError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { OAuthClientInformationFull, OAuthTokenRevocationRequest, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { isAllowedRedirectUri } from "../config.js";
import {
    MedusaAuthError,
    fetchMedusaUser,
    isExpired,
    loginMedusa,
    pastHalfLife,
    refreshMedusaToken,
} from "../medusa-auth.js";
import { renderLoginPage, renderMessagePage } from "./login-page.js";
import { type Store, randomToken, sha256 } from "./store.js";

const MINUTE = 60;
const DAY = 24 * 60 * MINUTE;
const PENDING_TTL = 10 * MINUTE;
const CODE_TTL = 10 * MINUTE;
const ACCESS_TTL = 60 * MINUTE;
const GRANT_TTL = 30 * DAY;
const REFRESH_TTL = 30 * DAY;
const CLIENT_REGISTRATION_TTL = DAY;
const CLIENT_ACTIVE_TTL = 365 * DAY;

interface AuthorizeRequest {
    clientId: string;
    redirectUri: string;
    codeChallenge: string;
    state?: string;
    scopes: string[];
    resource: string;
}

interface CodeRecord extends AuthorizeRequest {
    grantId: string;
}

interface Grant {
    userId: string;
    email: string;
    medusaToken: string;
}

interface AccessRecord {
    clientId: string;
    grantId: string;
    scopes: string[];
    resource: string;
    expiresAt: number;
}

interface RefreshRecord {
    clientId: string;
    grantId: string;
    scopes: string[];
    resource: string;
}

export interface ProviderOptions {
    store: Store;
    resourceUrl: string;
    loginPath: string;
    serverName: string;
    medusaUrl: string;
    allowedRedirectHosts: string[];
}

const normalizeResource = (value: string | URL): string => String(value).replace(/\/$/, "");

const nowSeconds = (): number => Math.floor(Date.now() / 1000);

function redirectWith(redirectUri: string, params: Record<string, string | undefined>): string {
    const url = new URL(redirectUri);
    for (const [key, value] of Object.entries(params)) {
        if (value !== undefined) url.searchParams.set(key, value);
    }
    return url.href;
}

function setPageHeaders(res: Response): void {
    res.set({
        "Cache-Control": "no-store",
        "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
        "X-Frame-Options": "DENY",
        "Referrer-Policy": "no-referrer",
    });
}

export class MedusaOAuthProvider implements OAuthServerProvider {
    constructor(private options: ProviderOptions) {}

    private get store(): Store {
        return this.options.store;
    }

    get clientsStore(): OAuthRegisteredClientsStore {
        return {
            getClient: (clientId) => this.store.get<OAuthClientInformationFull>(`client:${clientId}`),
            registerClient: async (client) => {
                const uris = client.redirect_uris ?? [];
                const rejected = uris.find((uri) => !isAllowedRedirectUri(String(uri), this.options.allowedRedirectHosts));
                if (rejected !== undefined) throw new InvalidClientMetadataError(`redirect_uri not allowed: ${rejected}`);
                const registered = client as OAuthClientInformationFull;
                await this.store.set(`client:${registered.client_id}`, registered, CLIENT_REGISTRATION_TTL);
                return registered;
            },
        };
    }

    async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
        if (params.resource && normalizeResource(params.resource) !== this.options.resourceUrl) {
            throw new InvalidTargetError("resource does not match this server");
        }
        const requestId = randomToken();
        const request: AuthorizeRequest = {
            clientId: client.client_id,
            redirectUri: params.redirectUri,
            codeChallenge: params.codeChallenge,
            state: params.state,
            scopes: params.scopes ?? [],
            resource: this.options.resourceUrl,
        };
        await this.store.set(`pending:${requestId}`, request, PENDING_TTL);
        this.sendLoginPage(res, 200, client, request, requestId);
    }

    private sendLoginPage(res: Response, status: number, client: OAuthClientInformationFull, request: AuthorizeRequest, requestId: string, error?: string): void {
        setPageHeaders(res);
        res.status(status).type("html").send(
            renderLoginPage({
                serverName: this.options.serverName,
                clientName: client.client_name ?? client.client_id,
                redirectHost: new URL(request.redirectUri).host,
                requestId,
                action: this.options.loginPath,
                error,
            }),
        );
    }

    private sendMessagePage(res: Response, status: number, title: string, message: string): void {
        setPageHeaders(res);
        res.status(status).type("html").send(renderMessagePage(title, message));
    }

    async handleLogin(req: Request, res: Response): Promise<void> {
        const { request_id: requestId, email, password, action } = (req.body ?? {}) as Record<string, unknown>;
        const pending = typeof requestId === "string" ? await this.store.get<AuthorizeRequest>(`pending:${requestId}`) : undefined;
        const client = pending ? await this.store.get<OAuthClientInformationFull>(`client:${pending.clientId}`) : undefined;
        if (typeof requestId !== "string" || !pending || !client) {
            return this.sendMessagePage(res, 400, "Sign-in expired", "This sign-in request is no longer valid. Please restart it from the application you are connecting.");
        }
        if (action === "deny") {
            await this.store.del(`pending:${requestId}`);
            res.redirect(302, redirectWith(pending.redirectUri, { error: "access_denied", error_description: "The user denied the request", state: pending.state }));
            return;
        }
        const rejectCredentials = () => this.sendLoginPage(res, 401, client, pending, requestId, "Invalid email or password");
        if (typeof email !== "string" || typeof password !== "string" || !email || !password) return rejectCredentials();
        try {
            const medusaToken = await loginMedusa(this.options.medusaUrl, email, password);
            const user = await fetchMedusaUser(this.options.medusaUrl, medusaToken);
            const grantId = randomToken();
            const code = randomToken();
            await this.store.set(`grant:${grantId}`, { userId: user.id, email: user.email, medusaToken } satisfies Grant, GRANT_TTL);
            await this.store.set(`code:${sha256(code)}`, { ...pending, grantId } satisfies CodeRecord, CODE_TTL);
            await this.store.del(`pending:${requestId}`);
            res.redirect(302, redirectWith(pending.redirectUri, { code, state: pending.state }));
        } catch (error) {
            if (error instanceof MedusaAuthError && error.rejected) return rejectCredentials();
            console.error("login failed:", (error as Error).message);
            this.sendMessagePage(res, 502, "Sign-in unavailable", "Medusa could not be reached. Please try again in a moment.");
        }
    }

    async challengeForAuthorizationCode(client: OAuthClientInformationFull, authorizationCode: string): Promise<string> {
        const record = await this.store.get<CodeRecord>(`code:${sha256(authorizationCode)}`);
        if (!record || record.clientId !== client.client_id) throw new InvalidGrantError("Invalid authorization code");
        return record.codeChallenge;
    }

    async exchangeAuthorizationCode(client: OAuthClientInformationFull, authorizationCode: string, _codeVerifier?: string, redirectUri?: string, resource?: URL): Promise<OAuthTokens> {
        const record = await this.store.take<CodeRecord>(`code:${sha256(authorizationCode)}`);
        if (!record || record.clientId !== client.client_id) throw new InvalidGrantError("Invalid authorization code");
        if (redirectUri !== undefined && redirectUri !== record.redirectUri) throw new InvalidGrantError("redirect_uri does not match the authorization request");
        if (resource && normalizeResource(resource) !== record.resource) throw new InvalidTargetError("resource does not match the authorization request");
        await this.store.set(`client:${client.client_id}`, client, CLIENT_ACTIVE_TTL);
        return this.issueTokens(record.clientId, record.grantId, record.scopes, record.resource);
    }

    private async issueTokens(clientId: string, grantId: string, scopes: string[], resource: string): Promise<OAuthTokens> {
        const accessToken = randomToken();
        const refreshToken = randomToken();
        const access: AccessRecord = { clientId, grantId, scopes, resource, expiresAt: nowSeconds() + ACCESS_TTL };
        const refresh: RefreshRecord = { clientId, grantId, scopes, resource };
        await this.store.set(`access:${sha256(accessToken)}`, access, ACCESS_TTL);
        await this.store.set(`refresh:${sha256(refreshToken)}`, refresh, REFRESH_TTL);
        return {
            access_token: accessToken,
            token_type: "Bearer",
            expires_in: ACCESS_TTL,
            refresh_token: refreshToken,
            ...(scopes.length ? { scope: scopes.join(" ") } : {}),
        };
    }

    async exchangeRefreshToken(client: OAuthClientInformationFull, refreshToken: string, scopes?: string[], resource?: URL): Promise<OAuthTokens> {
        const key = `refresh:${sha256(refreshToken)}`;
        const peeked = await this.store.get<RefreshRecord>(key);
        if (!peeked || peeked.clientId !== client.client_id) throw new InvalidGrantError("Invalid refresh token");
        if (resource && normalizeResource(resource) !== peeked.resource) throw new InvalidTargetError("resource does not match the original grant");
        if (scopes?.some((scope) => !peeked.scopes.includes(scope))) throw new InvalidScopeError("Requested scope exceeds the original grant");
        const record = await this.store.take<RefreshRecord>(key);
        if (!record) throw new InvalidGrantError("Invalid refresh token");
        const grant = await this.store.get<Grant>(`grant:${record.grantId}`);
        if (!grant) throw new InvalidGrantError("Session ended, sign in again");
        try {
            const medusaToken = await refreshMedusaToken(this.options.medusaUrl, grant.medusaToken);
            await fetchMedusaUser(this.options.medusaUrl, medusaToken);
            await this.store.set(`grant:${record.grantId}`, { ...grant, medusaToken }, GRANT_TTL);
        } catch (error) {
            if (error instanceof MedusaAuthError && !error.rejected) {
                await this.store.set(key, record, REFRESH_TTL);
                throw new ServerError("Medusa is temporarily unavailable");
            }
            await this.store.del(`grant:${record.grantId}`);
            throw new InvalidGrantError("Session ended, sign in again");
        }
        return this.issueTokens(record.clientId, record.grantId, record.scopes, record.resource);
    }

    async verifyAccessToken(token: string): Promise<AuthInfo> {
        const access = await this.store.get<AccessRecord>(`access:${sha256(token)}`);
        if (!access || access.expiresAt <= nowSeconds()) throw new InvalidTokenError("Invalid or expired access token");
        const grant = await this.store.get<Grant>(`grant:${access.grantId}`);
        if (!grant || isExpired(grant.medusaToken)) throw new InvalidTokenError("Session ended, sign in again");
        const medusaToken = await this.refreshIfStale(access.grantId, grant);
        return {
            token,
            clientId: access.clientId,
            scopes: access.scopes,
            expiresAt: access.expiresAt,
            resource: new URL(access.resource),
            extra: { grantId: access.grantId, email: grant.email, medusaToken },
        };
    }

    private async refreshIfStale(grantId: string, grant: Grant): Promise<string> {
        if (!pastHalfLife(grant.medusaToken)) return grant.medusaToken;
        try {
            const medusaToken = await refreshMedusaToken(this.options.medusaUrl, grant.medusaToken);
            await this.store.set(`grant:${grantId}`, { ...grant, medusaToken }, GRANT_TTL);
            return medusaToken;
        } catch (error) {
            console.error("medusa token refresh failed:", (error as Error).message);
            return grant.medusaToken;
        }
    }

    async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
        const hash = sha256(request.token);
        const refresh = await this.store.get<RefreshRecord>(`refresh:${hash}`);
        if (refresh?.clientId === client.client_id) {
            await this.store.del(`refresh:${hash}`);
            await this.store.del(`grant:${refresh.grantId}`);
            return;
        }
        const access = await this.store.get<AccessRecord>(`access:${hash}`);
        if (access?.clientId === client.client_id) await this.store.del(`access:${hash}`);
    }
}
