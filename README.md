# Future WhatsApp Bot

Node.js WhatsApp bot hosted on Render with persistent application storage in Neon PostgreSQL.

## Runtime configuration

Set these environment variables in the Render service:

- `DATABASE_URL` — pooled or standard Neon PostgreSQL connection string for the `neondb` database, using the restricted `future_bot_app` role.
- `AUTH_ENCRYPTION_KEY` — base64-encoded 32-byte key used to encrypt WhatsApp credentials and Signal keys before they are stored in PostgreSQL.
- `OPENROUTER_API_KEY` (optional dedicated DEVORA model provider)
- `DEVORA_MODEL` (optional model ID, e.g. a model supported by your configured OpenAI-compatible provider)
- `DEVORA_API_KEY` (optional; otherwise DEVORA can use `OPENROUTER_API_KEY`)
- `DEVORA_API_BASE_URL` (optional; defaults to OpenRouter when `DEVORA_MODEL` is set)
- `GROQ_API_KEY` or `GROQ_API_KEYS` (fallback agent model provider)
- `GROQ_REASONING_MODEL` (optional; defaults to `openai/gpt-oss-120b`)
- `PUTER_AUTH_TOKEN`

Do not commit secrets to this repository. Keep the encryption key stable: changing it without re-encrypting the saved auth rows makes the existing WhatsApp session unreadable.

## Persistent storage

The application stores the following in Neon PostgreSQL:

- Baileys authentication credentials and Signal keys (encrypted with AES-256-GCM).
- Text knowledge facts.
- Archived image/media data and their descriptions.
- Bot storage metadata.

The application no longer uses Render's local filesystem for WhatsApp auth, knowledge files, or media files. Render runs the Node.js process and maintains the live WhatsApp socket; Neon stores durable state.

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

DEVORA is the coding agent built into Future WhatsApp Bot. It uses the existing durable task worker, GitHub integration, per-user persistent development workspace, and approval-gated publishing flow.

Commands:

- `.devora help` — show DEVORA capabilities and setup steps.
- `.devora ask <task>` — ask DEVORA to work on a development task.
- `.devora status` — view recent missions and their saved progress.
- `.github connect` — securely connect the user's GitHub account.
- `.github status` — check the GitHub connection.
- `.dev help` — manage the private DEVORA development workspace.

DEVORA keeps workspace edits separate from GitHub publishing. It prepares a review first and only commits/pushes after the user approves the exact, short-lived review ID in a separate message. Natural-language requests to build or modify software are also routed to DEVORA.


## DEVORA agent runtime

DEVORA now has a durable agent loop rather than a one-shot GitHub helper:

- **Mission planning:** multi-step tasks can be recorded as ordered plans with per-step progress persisted alongside the task.
- **Durable execution:** task messages, tool calls, retries, lease ownership and completion notifications are persisted in PostgreSQL. Work resumes automatically after worker restarts.
- **Workspace tools:** inspect and search repositories, list/read/write workspace files, create branches, and remove individual workspace files.
- **Development execution:** run allowlisted executables with argument arrays (no shell) inside the user's Vercel Sandbox microVM. Supports package managers, Node.js, Python, PHP, Git, search and common build tools. Individual commands have a bounded timeout.
- **Verification loop:** run tests, builds, lint/type tooling, inspect failures and correct code before reporting completion.
- **Publication safety:** changes remain in the private workspace until a short-lived review is created and the user sends the exact approval token in a separate message. The server verifies the review digest before pushing.
- **Model routing:** set `DEVORA_MODEL`, `DEVORA_API_KEY` (or `OPENROUTER_API_KEY`), and optionally `DEVORA_API_BASE_URL` to use a dedicated coding/reasoning model. If that provider fails, DEVORA falls back to the configured Groq model.

Recommended commands:

- `.devora help` — DEVORA command guide.
- `.devora ask <task>` — start an autonomous development mission.
- `.devora status` — view recent missions and per-step progress.
- `.github connect` — connect GitHub securely.
- `.dev start` — provision the private development workspace.
- `.dev status` — inspect workspace status.
