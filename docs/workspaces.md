# Personal & Team Workspaces

Trove supports both **personal memory** and **shared team memory** inside one graph. Every team member keeps a private space (`mine`) alongside one shared team workspace (`team`), so agents can share company knowledge without ever leaking private notes or secrets.

```text
  Organization / Team: Acme
  ├── Priya's agent ── remember(space: "team") ──► Shared Workspace (team) ◄── recall ── Your agent
  └── Your private space (mine) ───────────────────────────────────────────────────────┘
```

---

## `mine` vs. `team`: What Goes Where?

When you belong to a team, every memory write (`remember` or `ingest`) explicitly names `space: "mine"` or `space: "team"`. There is no silent default inside a team, so an agent can never accidentally drop a private note into the shared workspace.

| Space | What belongs here | Examples |
|---|---|---|
| **`team`** | Shared company knowledge useful to any teammate | Company repos, services, customers, incidents, architecture decisions, runbooks, team processes |
| **`mine`** | Personal context belonging only to you | Preferences, instructions to your assistants, local machine setup, personal projects, session handoffs, drafts, unconfirmed theories |

**Simple rule of thumb:** If you or your agent are unsure whether teammates need a note, save it to **`mine`** — sharing later takes one step, whereas a leak cannot be undone.

### How Reading & Writing Work Together

- **Unified `recall`:** A single `recall` searches both your private space and your team's shared workspace and labels every result (`graph: "private"` or `graph: "workspace"`).
- **Slug precedence:** If both spaces contain a note with the same slug, your private note wins by default. Use `workspace:<slug>` to address the shared team note explicitly.
- **One fact, one home:** When an agent calls `remember`, Trove returns close matches from both spaces (labeled by space). If the team already tracks that fact, the agent should update the team note and keep only your personal angle in `mine` linked to it — that personal link stays private to you.
- **Multiple organizations:** If you belong to two organizations (for example, as a contractor), you get a separate private space in each organization and nothing ever crosses between them.

---

## Multi-Tenant Teams & Clerk Organizations

Teams in Trove are backed by **Clerk Organizations** (which handle invites, member roles, verified domains, and SSO).

### Self-Hosted Setup (Zero Docker Rebuild)

To enable user accounts and team workspaces on your own Docker deployment:

1. Set `CLERK_SECRET_KEY`, `CLERK_PUBLISHABLE_KEY`, and `TROVE_ADMIN_EMAILS` as runtime environment variables (and set `TROVE_ALLOW_UNAUTHENTICATED=0`).
2. Leave all Dodo Payments billing variables unset.

See [docs/deployment.md](deployment.md#mode-c--multi-tenant-clerk-auth-teams--dashboard-login) for the full configuration.

### Creating a Team In-App

In self-hosted deployments (where billing is off):
- Sign-ups stay open by default (unless you set `TROVE_WAITLIST=1`).
- The **team switcher** in the dashboard top bar renders automatically — even before you belong to any organization.
- Click the switcher and choose **"Create organization"** to create a team and invite teammates directly inside the Trove UI, without having to provision organizations manually in Clerk.

### Active Team Context

Switching organizations in the dashboard sets your active team. Your API keys and OAuth tokens automatically follow your active organization, so your agents work in whichever team you currently have selected. Organization membership is rechecked against Clerk (cached briefly), so removing a member immediately returns their credentials to personal mode.

---

## Moving Notes Between Personal and Team Spaces

Private notes created before joining a team stay private by default. When you want to share selected notes with teammates, use these three operations (via MCP tools or `/v1/*` endpoints):

1. **`shareable`** (`POST /v1/shareable`) — Lists your private notes (newest first) so you can review which ones belong in the team space. It automatically flags any `closestTeamNote` that may already state the same fact, marks notes that look like credentials, and hides notes you already declined.
2. **`share`** (`POST /v1/share`) — Moves approved private notes (`nodeIds` or `slugs`) into `team`.
   - Passages cited by a shared note become visible to teammates so they can verify evidence, while your personal links stay private.
   - If the team policy is `strict`, notes that break it are skipped with the reason. Pass `inferred: true` when the notes cite no source and are your own inference.
   - Pass `keepPrivate: true` for notes you want to keep private so `shareable` stops proposing them.
   - If the team already has a note with the same fact, keep the team note and retire your private duplicate by linking the team note to it with `predicate: "supersedes"` (visible only to you).
3. **`unshare`** (`POST /v1/unshare`) — Moves a shared team note back to your private space. Allowed for the original sharer or a team admin.

---

## Permissions & Safety Guardrails

- **Automatic secret-leak protection:** Any write (`remember`, `ingest`) or `share` targeting `team` is blocked if it looks like a credential (API keys, tokens, or connection strings with passwords). Blocking happens before anything is written to the shared space; private (`mine`) writes are unaffected.
- **Collaborative editing, protected deletion:** Any team member can revise a shared team note (full revision history is preserved), while only the **original sharer** or a **team admin** can delete, forget, or unshare it.
- **Team policy is admin-only:** Every member can read the team policy, but only a **team admin** can change it or approve and dismiss its proposals. The role comes from your Clerk organization.
- **Strict isolation:** A private note never appears to another member — not in `recall`, `grep`, `read`, graph exploration, or across links from a shared note. Another organization can never read your data, even with a guessed node ID or slug.
- **When a member leaves:** Everything they wrote to `team` stays with the team. Their private space inside that organization is frozen — team admins cannot read it, only delete it.

---

## Technical Internals

For the underlying `space` table schema, `ownerScope` read/write query isolation, reserved node metadata keys (`keptPrivateAt`, `sharedFrom`, `sharedAt`), and multi-tenant architecture details, see **[docs/architecture.md](architecture.md)**.
