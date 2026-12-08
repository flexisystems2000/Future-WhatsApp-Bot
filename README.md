# Alexa AI

Node.js WhatsApp bot hosted on Render with persistent application storage in Neon PostgreSQL.

## Runtime configuration

Set these environment variables in the Render service:

- `DATABASE_URL` — pooled or standard Neon PostgreSQL connection string for the `neondb` database, using the restricted `future_bot_app` role.
- `AUTH_ENCRYPTION_KEY` — base64-encoded 32-byte key used to encrypt WhatsApp credentials and Signal keys before they are stored in PostgreSQL.
- `GROQ_API_KEY` or `GROQ_API_KEYS` — DEVORA's existing Groq reasoning/vision provider credentials.
- `GROQ_REASONING_MODEL` — DEVORA's existing reasoning model selection (defaults to `openai/gpt-oss-20b`, separate from DEVORA's `openai/gpt-oss-120b` reasoning model.).
- `XKIRO_API_KEY` — DEVORA/main-assistant normal conversation provider.
- HYDRA-specific provider variables are documented below.
- `PUTER_AUTH_TOKEN`

Do not commit secrets to this repository. Keep the encryption key stable: changing it without re-encrypting the saved auth rows makes the existing WhatsApp session unreadable.

## Persistent storage

The application stores the following in Neon PostgreSQL:

- Baileys authentication credentials and Signal keys (encrypted with AES-256-GCM).
- Text knowledge facts.
- Archived image/media data and their descriptions.
- Bot storage metadata.

The application no longer uses Render's local filesystem for WhatsApp auth, knowledge files, or media files. Render runs the Node.js process and maintains the live WhatsApp socket; Neon stores durable state.

## Separate AI agents: HYDRA and DEVORA

The runtime keeps two specialist agents isolated behind the owner's `>` interface:

- **HYDRA** owns WhatsApp intent classification, group and Channel operations, messages, Status, moderation, smart reactions, WhatsApp-specific replies, and short-lived WhatsApp action context.
- **DEVORA** remains the autonomous software-development agent. It owns GitHub, repository intelligence, coding workspaces, tests, builds, and development missions.
- A deterministic boundary sends explicit WhatsApp operations to HYDRA and explicit software-development tasks to DEVORA before the language-model router is consulted. Building or fixing the WhatsApp bot's source code remains DEVORA work.
- HYDRA uses its own Gemini provider and optional separately keyed Groq fallback. DEVORA's xKiro/Groq model routing, developer prompts, mission store, and tools are unchanged. General non-specialist conversation remains on the existing assistant route.
- HYDRA stores WhatsApp follow-up context under its own database key namespace. Existing WhatsApp context is migrated on first use so recent group-setting follow-ups are retained.

HYDRA environment variables:

- `HYDRA_GEMINI_API_KEY` — preferred Gemini key. If unset, the existing `GEMINI_API_KEY` is used for backwards compatibility.
- `HYDRA_GEMINI_MODEL` — HYDRA's Gemini model. Defaults to `gemini-3.8-flash`; the legacy `GEMINI_WHATSAPP_MODEL` remains supported.
- `HYDRA_GROQ_API_KEY` or `HYDRA_GROQ_API_KEYS` — optional fallback credentials reserved for HYDRA. If unset, HYDRA can use the legacy `GROQ_API_KEY` / `GROQ_API_KEYS` pool for fallback only; its model and key rotation remain separate from DEVORA.
- `HYDRA_GROQ_MODEL` — optional fallback model; defaults to `openai/gpt-oss-120b`.

## Current architecture notes

- This repository currently starts one WhatsApp socket and uses one default auth session. PostgreSQL persistence does not by itself make the bot multi-user; tenant isolation and per-user socket management are a separate architecture change.
- The database schema must be provisioned before startup. The app fails fast if `DATABASE_URL` or `AUTH_ENCRYPTION_KEY` is missing.
- Existing files in an earlier Render runtime cannot be copied automatically during a redeploy. If that runtime held a live WhatsApp session, the account may need to be paired again once the new database-backed build is active.

## Personal AI prompts

Each WhatsApp user can customise the assistant independently:

- `.prompt [instructions]` — replace your personal prompt.
- `.prompt append [instructions]` — append instructions.
- `.prompt view` — view your saved prompt.
- `.prompt reset` — clear your custom prompt and return to the default system prompt.

Prompts are stored in PostgreSQL in the existing `bot_settings` table, keyed by the user's WhatsApp JID. In group chats, the prompt is keyed to the message participant, so one member's preferences do not become the group's shared prompt. Personal prompts are limited to 3,500 characters and cannot override the assistant's core rules, safety requirements, privacy boundaries, or actual capabilities. Prompt commands are handled locally and do not call the AI provider.


## Developer workspaces (Vercel Sandbox)

The bot can provision a separate persistent Linux microVM for each WhatsApp user through Vercel Sandbox. Workspace ownership is keyed to the user's private WhatsApp chat; developer commands are rejected in group chats.

Add these environment variables to the Render web service:

- `VERCEL_TOKEN` — a Vercel access token with access to the sandbox project. Keep this secret.
- `VERCEL_TEAM_ID` — the Vercel team that owns the sandbox project.
- `VERCEL_PROJECT_ID` — the dedicated `future-whatsapp-dev-sandbox` project ID.

Commands:

- `.dev help` — show developer workspace commands.
- `.dev start` — create the user's private microVM.
- `.dev status` — inspect workspace metadata.
- `.dev run <command>` — run a shell command inside that user's microVM.
- `.dev stop` — stop the VM while preserving its files in a persistent snapshot.

The initial workspace is configured for one vCPU in the Cape Town region, with a 45-minute session timeout and a 2-minute command timeout. A stopped persistent workspace can resume when the user runs another command. Workspace metadata is stored in Neon; Vercel stores the sandbox filesystem snapshots. The Vercel account's usage allowance is shared across all users of this bot.

Do not pass the Vercel access token into sandbox commands or expose it in WhatsApp messages. The token remains in the bot's Render environment and is used only by the server-side SDK.


## DEVORA AI — autonomous developer agent

DEVORA is the autonomous coding agent built into Alexa AI. It uses the existing durable task worker, GitHub integration, and per-user persistent isolated development workspace.

**Natural-language use is the primary interface.** Send a normal WhatsApp message describing what you want built, inspected, fixed, changed, tested or deployed. No command or prefix is required. Follow-up instructions such as "also add login", "make it responsive", or "change the dashboard" continue the most recent completed DEVORA mission for that user (within 24 hours), retaining its conversation and project context.

Optional setup and status commands:

- `.devora help` — show DEVORA capabilities and setup steps.
- `.devora status` — view recent missions and their saved progress.
- `.github connect` — securely connect the user's GitHub account.
- `.github status` — check the GitHub connection.
- `.dev help` — manage the private DEVORA development workspace.

DEVORA executes routine development work without waiting for approval: it edits files, installs required dependencies, runs checks, fixes failures, and automatically commits/pushes completed changes to a dedicated feature branch. It does not push directly to the repository's default branch.

## DEVORA agent runtime

DEVORA now has a durable agent loop rather than a one-shot GitHub helper:

- **Mission planning:** multi-step tasks can be recorded as ordered plans with per-step progress persisted alongside the task. Before substantial edits, DEVORA can save a private workspace checkpoint and restore that checkpoint when rollback is explicitly requested or recovery requires it.
- **Durable execution:** task messages, tool calls, retries, lease ownership and completion notifications are persisted in PostgreSQL. Work resumes automatically after worker restarts.
- **Deep project intelligence:** Before coding, DEVORA builds and persists a repository map with up to 1,000 file paths, entrypoints, imports/references, framework/runtime hints, manifests and lockfiles, scripts, dependencies, configuration, tests, CI workflows, database schemas/migrations, example environment-variable names, README overview, and Git branch/HEAD/status. It then traces the relevant callers, dependencies, configs, tests and routes before editing. This is static analysis; dynamic runtime paths still require targeted inspection and tests. Secret values are never read.
- **Workspace tools:** inspect and search repositories, list/read/write workspace files, create branches, and remove individual workspace files. Independent read-only repository and workspace inspections can run concurrently; file changes, commits and other state-changing operations remain serial.
- **Development execution:** run allowlisted executables with argument arrays (no shell) inside the user's Vercel Sandbox microVM. Supports package managers, Node.js, Python, PHP, Git, search and common build tools. Individual commands have a bounded timeout.
- **Verification loop:** run tests, builds, lint/type tooling, inspect failures and correct code before reporting completion. DEVORA is instructed to repair and rerun failed checks when reasonable; unavailable checks are reported rather than marked as passed.
- **Autonomous delivery:** completed changes are validated against the workspace snapshot, committed, and pushed automatically to a dedicated feature branch. The default branch is left untouched; pull requests are created only when explicitly requested.
- **Model routing:** DEVORA retains its existing xKiro/Groq model routing. HYDRA uses a separate Gemini model configuration and only uses a separately configured HYDRA Groq fallback.

Recommended commands:

- `.devora help` — DEVORA command guide.
- `.devora ask <task>` — start an autonomous development mission.
- `.devora status` — view recent missions and per-step progress.
- `.github connect` — connect GitHub securely.
- `.dev start` — provision the private development workspace.
- `.dev status` — inspect workspace status.


## DEVORA parallel missions and self-maintenance

The worker can run up to two isolated missions concurrently by default. Set `DEVORA_MAX_CONCURRENT_TASKS` to tune the limit (1–4). Every mission has its own persistent Vercel Sandbox microVM and repository working tree, so multiple missions from the same WhatsApp user can run at the same time without sharing files, Git state, checkpoints, publication reviews, or sandbox lifecycle operations. Independent read-only inspections inside a mission can also run concurrently.

When DEVORA changes `flexisystems2000/Clara` itself, publication is gated on a successful `npm test`, `npm build`, or relevant Node.js syntax check. Self-maintenance changes stay on a non-default feature branch. DEVORA does not change Render settings, deploy, or restart the live bot; those remain separate operator actions.




## DEVORA universal platform integrations

DEVORA supports an administrator-configured integration registry for external services with HTTPS APIs. Providers can use standard OAuth 2.0 authorisation-code flow or per-user bearer API tokens. Existing native GitHub and Vercel connections remain supported.

Configure these Render environment variables:

- `DEVORA_PLATFORM_PROVIDERS_JSON` — JSON array defining dynamic providers, authentication, fixed API base URLs, token-validation endpoints, and the exact API actions DEVORA may call. Bearer-token providers must define `validationPath`; this is a fixed read-only GET endpoint used to verify a token before it is stored.
- `DEVORA_INTEGRATIONS_REDIRECT_URI` — optional shared OAuth callback URL. By default it is `PUBLIC_BASE_URL` (or `RENDER_EXTERNAL_URL`) plus `/integrations/callback`.

Example provider registry (replace example OAuth credentials and endpoints with the provider's official API details):

```json
[
  {
    "id": "cloudflare",
    "name": "Cloudflare",
    "authType": "bearer",
    "apiBaseUrl": "https://api.cloudflare.com/client/v4",
    "validationPath": "/user/tokens/verify",
    "actions": [
      {
        "id": "list_zones",
        "description": "List the connected account's DNS zones",
        "method": "GET",
        "path": "/zones",
        "queryKeys": ["per_page", "page"]
      }
    ]
  },
  {
    "id": "supabase",
    "name": "Supabase",
    "authType": "bearer",
    "apiBaseUrl": "https://YOUR_PROJECT.supabase.co",
    "apiKeyHeader": "apikey",
    "validationPath": "/auth/v1/user",
    "actions": [
      {
        "id": "list_tables",
        "description": "Read rows from an explicitly configured REST resource",
        "method": "GET",
        "path": "/rest/v1/{resource}",
        "pathParams": ["resource"],
        "queryKeys": ["select", "limit", "order"]
      }
    ]
  },
  {
    "id": "example-oauth-service",
    "name": "Example OAuth Service",
    "authType": "oauth2",
    "authorizeUrl": "https://service.example/oauth/authorize",
    "tokenUrl": "https://service.example/oauth/token",
    "apiBaseUrl": "https://api.service.example",
    "clientIdEnv": "EXAMPLE_OAUTH_CLIENT_ID",
    "clientSecretEnv": "EXAMPLE_OAUTH_CLIENT_SECRET",
    "scopes": ["read"],
    "actions": [
      {
        "id": "list_projects",
        "description": "List projects in the connected account",
        "method": "GET",
        "path": "/v1/projects"
      }
    ]
  }
]
```

You can start OAuth linking in ordinary language, for example: `Connect my Dropbox account` or `Connect my Cloudflare account`. For OAuth providers, register the callback URL `/integrations/callback` on the bot's public base URL and define the environment variables named by `clientIdEnv` and `clientSecretEnv`. Optional `tokenAuthMethod` values are `client_secret_post` (default) and `client_secret_basic`; `tokenRequestFormat` can be `form` (default) or `json`.

For a bearer provider, configure a fixed HTTPS `apiBaseUrl` and a read-only `validationPath` that verifies the token. The user sends `> Connect my <provider>` in the private owner chat; DEVORA then asks for the Access Token as the next private message, validates it against that endpoint, encrypts it, and stores it for that WhatsApp identity. The token message is intercepted before AI processing and is not added to chat history or the raw-message inspection cache. Prefer OAuth where the platform supports it. Never send API tokens in a group chat.

Commands:

- `.integrations list` — list configured providers and connection options.
- `.integrations connect <provider>` — start OAuth for a provider.
- `.integrations status` — view the current user's connected platforms.
- `.integrations disconnect <provider>` — remove a saved connection.

Every provider action is explicitly configured with an HTTP method, fixed relative path, and allowlisted path/query/body fields. DEVORA cannot supply arbitrary URLs or call unconfigured endpoints. API tokens and OAuth tokens are encrypted with `AUTH_ENCRYPTION_KEY` before storage. Destructive actions (DELETE or actions marked `allowDestructive: true`) require a clear explicit request in the user's original message. This registry supports API-based integrations; it does not automatically provide access to platforms that have no API or supported authentication flow.


## Owner-only DEVORA controls

All developer-assistant features are now accessed from the WhatsApp account owner's own **Message Yourself** chat using the `>` prefix. Examples:

- `> Build a website`
- `> Connect my GitHub account`
- `> Connect my Dropbox account`
- `> Inspect my repositories`

Legacy developer command prefixes such as `.github`, `.dev`, `.vercel`, and `.integrations` are disabled as direct entry points. The owner `>` handler dispatches platform connection requests to the existing secure GitHub, Vercel, or universal integration flows. Messages from other WhatsApp users, groups, or non-owner chats cannot invoke DEVORA developer tools.

`.mute` pauses ordinary public/customer auto-replies globally. The owner's `>` instructions remain available while muted. `.unmute` restores ordinary replies. The mute state is persisted in PostgreSQL.
 Tasks support open, in-progress and completed states. Email drafting stores the recipient, subject and body; it does **not** send email. Drafts and tasks are isolated by owner identity.


## WhatsApp operations agent — 91 natural-language capabilities

Alexa's WhatsApp operations are exposed through the owner-only `>` interface as agent intents, not as 90 separate dot commands. The intent classifier selects one of 91 registered capabilities; a separate executor validates arguments, checks group-admin requirements, requests confirmation for sensitive/destructive actions, and calls the existing `@flexisystems/baileys` socket.

Examples:

- `> Create a group called Science Project with 2348012345678 and 2348098765432`
- `> Publish a native Channel Poll to 123456789@newsletter asking which topic to cover, with Physics and Chemistry as options`
- `> Publish a native Channel Quiz to 123456789@newsletter: Which planet is known as the Red Planet? Options: Earth, Mars, Jupiter. Correct answer: Mars`
- `> Create a group poll in 120363000000000000@g.us asking which day works, with Friday and Saturday as options`
- `> Create a group event in 120363000000000000@g.us called Study Session, starting 2026-12-10T15:00:00Z`
- `> React to the quoted message with ❤️`
- `> Turn on Group Status moderation V2 for 120363000000000000@g.us`
- `> Make a sticker from this image`

For operations on an existing group or Channel, provide its actual JID rather than relying on an ambiguous group or Channel name. Message actions such as reply, edit, forward, react, pin, unpin, star, and Group Status deletion should quote the relevant original message. Group Event cancellation must quote the original native event.

Native WhatsApp behavior is preferred: Channel Questions use the native free-form question message, Channel Quizzes use the native quiz poll message with its correct answer, Group Events use native event messages, Group Status uses the fork's native Group Status operation, and stickers are converted to WebP before sending. The catalogue marks 83 of its 91 capabilities as native WhatsApp operations; local AI/configuration capabilities use application logic. Unsupported protocol behavior is never reported as successful.

High-impact actions—including removing participants, leaving groups, deleting messages or Channels, blocking contacts, changing ownership, and enabling moderation—require a separate `> confirm` response. Use `> cancel` to cancel a pending operation. Confirmation expires after five minutes.

All 91 WhatsApp capabilities remain owner-only. Messages from other users cannot invoke this agent.

### Checking if I have push access