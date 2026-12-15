# OAuth Connector (claude.ai & Claude Desktop)

> **Optional — Integration Guide:** You only need this if you want users to connect Trove through the **claude.ai or Claude Desktop Connectors panel**, which requires OAuth. Claude Code, Cursor, Codex, and the CLI connect with a simple static `Authorization: Bearer` API key or service token — no OAuth setup required (see [docs/mcp.md](mcp.md)).

Trove supports MCP OAuth using **Clerk** as the authorization server, so users can sign in directly from claude.ai or Claude Desktop without copying tokens manually.

---

## How It Works

Trove acts strictly as the **OAuth resource server**. Clerk handles login screens, Dynamic Client Registration (DCR), PKCE, and token issuance; Trove advertises where to authenticate and validates incoming tokens.

```text
  claude.ai ──GET /.well-known/oauth-protected-resource/mcp──► Trove
     │  ◄──── { authorization_servers: ["https://<clerk-domain>"] }
     │
     ├──discover, DCR, authorize + PKCE, token───────────────► Clerk
     │  ◄──── access token (opaque oat_… or JWT)
     │
     └──POST /mcp  Authorization: Bearer <token>─────────────► Trove
                                   (verifies with Clerk → app_user → scopes)
```

- **Trove serves:** `/.well-known/oauth-protected-resource` (and `/mcp` variant), plus `401` with `WWW-Authenticate: Bearer resource_metadata="…"` on unauthenticated `/mcp` calls.
- **Clerk serves:** Authorization-server metadata, `/authorize`, `/token`, `/userinfo`, JWKS, and Dynamic Client Registration.
- **Token validation:** Trove validates both opaque `oat_` tokens and JWT access tokens via `@clerk/backend`, mapping the Clerk user ID to `app_user` (active immediately by default, or held for approval when `TROVE_WAITLIST=1` is set).

---

## 1. One-Time Clerk Setup

In your Clerk dashboard:

1. **OAuth applications → Settings → Dynamic client registration: ON** so claude.ai registers itself automatically. *(If you leave DCR off, pre-create an OAuth app with redirect URI `https://claude.ai/api/mcp/auth_callback` and paste its Client ID/Secret into the connector's Advanced settings.)*
2. **Generate access tokens as JWTs:** Either ON or OFF works — Trove accepts both formats.
3. Ensure `email` and `profile` scopes are enabled.

### Server Environment Variables

Set both Clerk keys at runtime — **no Docker image rebuild needed**:

```bash
CLERK_SECRET_KEY=sk_live_...
CLERK_PUBLISHABLE_KEY=pk_live_...
```

- `CLERK_PUBLISHABLE_KEY` (legacy `VITE_CLERK_PUBLISHABLE_KEY` is still accepted as a fallback) powers **both** the OAuth authorization-server metadata derivation and the web dashboard's runtime config via `GET /v1/config`.
- No extra database migration is needed. New OAuth users are active immediately unless you explicitly set `TROVE_WAITLIST=1`.

---

## 2. Adding the Connector in claude.ai / Claude Desktop

Go to **Settings → Connectors → Add custom connector**:

- **Name:** `Trove`
- **Remote MCP server URL:** `https://<your-host>/mcp` (e.g. `https://mytrove.in/mcp`)
- **Advanced settings:** Leave Client ID and Client Secret blank when DCR is enabled.

Click **Add**, then **Connect** — you'll be redirected to Clerk to sign in and returned with an active MCP connection.

---

## 3. Verifying Your Setup

```bash
# 1. Protected-resource metadata should return 200 JSON (not 404)
curl https://<your-host>/.well-known/oauth-protected-resource/mcp

# 2. Unauthenticated /mcp should return 401 with WWW-Authenticate
curl -i -X POST https://<your-host>/mcp -d '{}' | grep -i www-authenticate
```

Run `npm test` locally to verify the OAuth metadata and Clerk URL derivation unit tests (no database required).

---

## Troubleshooting

| Symptom | Cause & Fix |
|---|---|
| **"Connection issue"** in the Connectors dialog | Usually DCR is disabled in Clerk without a manual Client ID/Secret, or `CLERK_PUBLISHABLE_KEY` is missing on the server (`/.well-known/…` returns `404 oauth_not_configured`). |
| **Connects, but every tool call fails** | `TROVE_WAITLIST=1` is set and the user hasn't been approved yet — approve them on `/admin`. |
| **Wrong resource origin in metadata** | Trove derives the public URL from `X-Forwarded-Host` and `X-Forwarded-Proto`; verify your reverse proxy forwards both headers. |
