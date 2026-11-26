export class MedusaAuthError extends Error {
    constructor(
        message: string,
        readonly status: number,
    ) {
        super(message);
    }

    get rejected(): boolean {
        return this.status >= 400 && this.status < 500;
    }
}

export interface MedusaUser {
    id: string;
    email: string;
}

async function request(baseUrl: string, path: string, init: RequestInit): Promise<Record<string, unknown>> {
    let response: Response;
    try {
        response = await fetch(`${baseUrl}${path}`, init);
    } catch (error) {
        throw new MedusaAuthError(`Medusa is unreachable: ${(error as Error).message}`, 0);
    }
    if (!response.ok) throw new MedusaAuthError(`Medusa ${path} responded ${response.status}`, response.status);
    return (await response.json()) as Record<string, unknown>;
}

function tokenFrom(body: Record<string, unknown>): string {
    if (typeof body.token !== "string") throw new MedusaAuthError("Medusa response had no token", 502);
    return body.token;
}

export async function loginMedusa(baseUrl: string, email: string, password: string): Promise<string> {
    const body = await request(baseUrl, "/auth/user/emailpass", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email, password }),
    });
    return tokenFrom(body);
}

export async function refreshMedusaToken(baseUrl: string, token: string): Promise<string> {
    const body = await request(baseUrl, "/auth/token/refresh", {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
    });
    return tokenFrom(body);
}

export async function fetchMedusaUser(baseUrl: string, token: string): Promise<MedusaUser> {
    const body = await request(baseUrl, "/admin/users/me", { headers: { authorization: `Bearer ${token}` } });
    const user = body.user as Partial<MedusaUser> | undefined;
    if (!user?.id || !user.email) throw new MedusaAuthError("Medusa response had no user", 502);
    return { id: user.id, email: user.email };
}

export interface JwtTimes {
    iat: number;
    exp: number;
}

export function decodeJwtTimes(token: string): JwtTimes {
    try {
        const payload = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"));
        if (typeof payload.exp === "number" && typeof payload.iat === "number") return { iat: payload.iat, exp: payload.exp };
    } catch {
        // fall through
    }
    throw new MedusaAuthError("Medusa token is not a JWT with iat and exp", 502);
}

export function isExpired(token: string, nowSeconds = Date.now() / 1000): boolean {
    return decodeJwtTimes(token).exp <= nowSeconds;
}

export function pastHalfLife(token: string, nowSeconds = Date.now() / 1000): boolean {
    const { iat, exp } = decodeJwtTimes(token);
    return nowSeconds >= iat + (exp - iat) / 2;
}
