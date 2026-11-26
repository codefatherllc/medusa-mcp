export function escapeHtml(value: string): string {
    return value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

const STYLE = `
:root{color-scheme:light dark;--bg:#f5f6f8;--card:#fff;--text:#16181d;--muted:#5d6472;--line:#d6dae1;--accent:#2b59d9;--danger:#b3261e}
@media (prefers-color-scheme:dark){:root{--bg:#14161a;--card:#1d2026;--text:#eceef2;--muted:#a0a7b5;--line:#343944;--accent:#6f93ff;--danger:#ff8a80}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:16px;background:var(--bg);color:var(--text);font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{width:100%;max-width:400px;background:var(--card);border:1px solid var(--line);border-radius:12px;padding:28px}
h1{font-size:1.25rem;margin:0 0 8px}
p{margin:0 0 16px;color:var(--muted)}
strong{color:var(--text)}
label{display:block;font-size:.875rem;margin:12px 0 4px}
input{width:100%;padding:10px 12px;font:inherit;color:var(--text);background:var(--bg);border:1px solid var(--line);border-radius:8px}
input:focus{outline:2px solid var(--accent);outline-offset:1px}
.error{color:var(--danger);margin:12px 0 0;font-size:.875rem}
.actions{display:flex;gap:8px;margin-top:20px}
button{flex:1;padding:10px 12px;font:inherit;font-weight:600;border-radius:8px;border:1px solid var(--line);background:transparent;color:var(--text);cursor:pointer}
button.primary{background:var(--accent);border-color:var(--accent);color:#fff}
`;

function page(title: string, body: string): string {
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><style>${STYLE}</style></head><body><main>${body}</main></body></html>`;
}

export interface LoginPageInput {
    serverName: string;
    clientName: string;
    redirectHost: string;
    requestId: string;
    action: string;
    error?: string;
}

export function renderLoginPage(input: LoginPageInput): string {
    const error = input.error ? `<p class="error" role="alert">${escapeHtml(input.error)}</p>` : "";
    return page(
        `Sign in to ${input.serverName}`,
        `<h1>Sign in to ${escapeHtml(input.serverName)}</h1>
<p><strong>${escapeHtml(input.clientName)}</strong> (returning to <strong>${escapeHtml(input.redirectHost)}</strong>) wants to use your Medusa admin account.</p>
<form method="post" action="${escapeHtml(input.action)}">
<input type="hidden" name="request_id" value="${escapeHtml(input.requestId)}">
<label for="email">Email</label>
<input id="email" name="email" type="email" autocomplete="username" required autofocus>
<label for="password">Password</label>
<input id="password" name="password" type="password" autocomplete="current-password" required>
${error}
<div class="actions">
<button class="primary" type="submit" name="action" value="login">Sign in</button>
<button type="submit" name="action" value="deny" formnovalidate>Deny</button>
</div>
</form>`,
    );
}

export function renderMessagePage(title: string, message: string): string {
    return page(title, `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>`);
}
