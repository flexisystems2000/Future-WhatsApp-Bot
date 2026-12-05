# Future WhatsApp Bot

Node.js WhatsApp bot hosted on Render with persistent application storage in Neon PostgreSQL.

## Runtime configuration

Set these environment variables in the Render service:

- `DATABASE_URL` — pooled or standard Neon PostgreSQL connection string for the `neondb` database, using the restricted `future_bot_app` role.
- `AUTH_ENCRYPTION_KEY` — base64-encoded 32-byte key used to encrypt WhatsApp credentials and Signal keys before they are stored in PostgreSQL.
- `OPENROUTER_API_KEY` or `OPENROUTER_API_KEYS`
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
