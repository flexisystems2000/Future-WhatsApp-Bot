# Future WhatsApp Bot

Node.js WhatsApp bot hosted on Render with persistent application storage in Neon PostgreSQL.

## Runtime configuration

Set these environment variables in the Render service:

- `DATABASE_URL` — pooled or standard Neon PostgreSQL connection string for the `neondb` database, using the restricted `future_bot_app` role.
- `AUTH_ENCRYPTION_KEY` — base64-encoded 32-byte key used to encrypt WhatsApp credentials and Signal keys before they are stored in PostgreSQL.
- `GROQ_API_KEY` or `GROQ_API_KEYS` (shared with the existing GitHub Ask reasoning model)
- `GROQ_REASONING_MODEL` (shared model selection; defaults to `openai/gpt-oss-120b`)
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

DEVORA is the autonomous coding agent built into Future WhatsApp Bot. It uses the existing durable task worker, GitHub integration, and per-user persistent isolated development workspace.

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
- **Project intelligence:** DEVORA can build and persist a project map containing the file structure, detected framework hints, package scripts, dependencies, README overview and current Git status. It can also discover likely API/server route declarations across common Node.js, Python and PHP frameworks.
- **Workspace tools:** inspect and search repositories, list/read/write workspace files, create branches, and remove individual workspace files. Independent read-only repository and workspace inspections can run concurrently; file changes, commits and other state-changing operations remain serial.
- **Development execution:** run allowlisted executables with argument arrays (no shell) inside the user's Vercel Sandbox microVM. Supports package managers, Node.js, Python, PHP, Git, search and common build tools. Individual commands have a bounded timeout.
- **Verification loop:** run tests, builds, lint/type tooling, inspect failures and correct code before reporting completion. DEVORA is instructed to repair and rerun failed checks when reasonable; unavailable checks are reported rather than marked as passed.
- **Autonomous delivery:** completed changes are validated against the workspace snapshot, committed, and pushed automatically to a dedicated feature branch. The default branch is left untouched; pull requests are created only when explicitly requested.
- **Model routing:** DEVORA reuses the existing GitHub Ask reasoning model and Groq API-key rotation. There is no separate DEVORA model or API-key configuration.

Recommended commands:

- `.devora help` — DEVORA command guide.
- `.devora ask <task>` — start an autonomous development mission.
- `.devora status` — view recent missions and per-step progress.
- `.github connect` — connect GitHub securely.
- `.dev start` — provision the private development workspace.
- `.dev status` — inspect workspace status.


## DEVORA parallel missions and self-maintenance

The worker can run up to two isolated missions concurrently by default. Set `DEVORA_MAX_CONCURRENT_TASKS` to tune the limit (1–4). Each WhatsApp user still has at most one active mission at a time because that user's missions share one private microVM; different users run in separate microVMs. Independent read-only inspections inside a mission can also run concurrently.

When DEVORA changes `flexisystems2000/Future-WhatsApp-Bot` itself, publication is gated on a successful `npm test`, `npm build`, or relevant Node.js syntax check. Self-maintenance changes stay on a non-default feature branch. DEVORA does not change Render settings, deploy, or restart the live bot; those remain separate operator actions.


## DEVORA parallel missions and self-maintenance

The worker can run up to two isolated missions concurrently by default. Set `DEVORA_MAX_CONCURRENT_TASKS` to tune the limit (1–4). Each WhatsApp user still has at most one active mission at a time because that user's missions share one private microVM; different users run in separate microVMs. Independent read-only inspections inside a mission can also run concurrently.

When DEVORA changes `flexisystems2000/Future-WhatsApp-Bot` itself, publication is gated on a successful `npm test`, `npm build`, or relevant Node.js syntax check. Self-maintenance changes stay on a non-default feature branch. DEVORA does not change Render settings, deploy, or restart the live bot; those remain separate operator actions.


## Per-mission workspace isolation

Every DEVORA mission now receives its own persistent Vercel Sandbox microVM and its own repository working tree, identified by a keyed, non-reversible workspace name. Multiple missions from the same WhatsApp user can therefore run concurrently without sharing files, Git state, checkpoints, publication reviews, or sandbox stop operations. Each execution chunk stops only the microVM belonging to that mission; the persistent sandbox can be resumed when the task continues. The global concurrency limit remains configurable with `DEVORA_MAX_CONCURRENT_TASKS` (1–4).
