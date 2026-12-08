# JASPER setup

JASPER is the private-chat productivity agent for Future WhatsApp Bot. It reuses the encrypted platform-connection store in PostgreSQL and the existing `AUTH_ENCRYPTION_KEY`.

## Runtime requirements

The Render web service should already have `DATABASE_URL`, `AUTH_ENCRYPTION_KEY`, and `XKIRO_API_KEY`. Add these OAuth values in the Render service Environment page:

- `GOOGLE_CLIENT_ID`
- `GOOGLE_CLIENT_SECRET`
- `DROPBOX_CLIENT_ID`
- `DROPBOX_CLIENT_SECRET`

Optional model override: `JASPER_MODEL`. If omitted, JASPER uses `XKIRO_CHAT_MODEL` and then `qwen/qwen3.8-omni-flash:free`.

Do not put OAuth secrets in WhatsApp messages, source control, or `DEVORA_PLATFORM_PROVIDERS_JSON`.

## OAuth callback URL

Register this exact redirect URI in both provider applications:

`https://future-whatsapp-bot.onrender.com/integrations/callback`

If you later attach a custom domain to this same Render service and want the browser to finish on that domain while keeping the original Render URI registered with Google and Dropbox, set this optional Render variable:

- `OAUTH_CALLBACK_FORWARD_BASE_URL=https://your-custom-domain.example`

Set it to the custom domain origin only (no path or trailing callback path). The existing Render callback receives the provider response and sends a temporary HTTP 302 redirect to the same `/integrations/callback` path on the custom domain, preserving the OAuth `code` and `state` query parameters. The custom domain must point to this same service. Leave this variable unset until the custom domain is connected.

**Important:** Keep the original Render callback URI registered in Google and Dropbox, and keep it as the OAuth `redirect_uri` used when starting authorization. The app deliberately uses that same original URI during the token exchange, as required by OAuth providers. Do not replace it with the custom domain unless you intentionally migrate both provider configurations.

## Google Cloud

Create an OAuth 2.0 Web application client and enable the Google Calendar API, Gmail API, and Google Drive API. Add the callback URL above as an Authorized redirect URI. Configure the consent screen for the intended test/production users.

Requested scopes:
- `https://www.googleapis.com/auth/calendar.events`
- `https://www.googleapis.com/auth/gmail.compose`
- `https://www.googleapis.com/auth/gmail.send`
- `https://www.googleapis.com/auth/drive.file`

## Dropbox

Create a Dropbox app with OAuth 2 and scoped access. Add the callback URL above as the redirect URI and enable:
- `files.content.read`
- `files.content.write`
- `account_info.read`

## WhatsApp usage

- `JASPER, help`
- `JASPER, schedule a meeting tomorrow at 10 AM for one hour`
- `JASPER, draft an email to ...`
- `JASPER, save this document to Google Drive` (send the document with this caption)
- `JASPER, upload this file to Dropbox` (send the file with this caption)

Connect accounts in a private chat:
- `.integrations connect google`
- `.integrations connect dropbox`
- `.integrations status`

Calendar event creation and Gmail sending require an explicit `CONFIRM`; `CANCEL` abandons the pending action. Email drafts do not send until a separate send request is confirmed.

WhatsApp file uploads are limited to 10 MB. The initial upload actions support files attached to the same WhatsApp message as the JASPER request and text documents created from chat content.
