---
title: Future WhatsApp Bot
emoji: 🤖
colorFrom: blue
colorTo: green
sdk: docker
app_port: 7860
---

# Future WhatsApp Bot

Docker deployment for the existing Node.js WhatsApp bot.

## Required Space secrets

Configure these in the Space settings. Do not commit API keys to this repository.

- `OPENROUTER_API_KEY` or `OPENROUTER_API_KEYS`
- `PUTER_AUTH_TOKEN`

The app listens on the port supplied by the hosting platform (7860 on this Space).

## Important deployment notes

- The bot currently uses a single WhatsApp connection.
- WhatsApp authentication and knowledge/media files are stored on the local filesystem. The default Space disk is not persistent, so session files and local changes may be lost when the Space is rebuilt or its storage is reset.
- This repository has not yet been converted to a multi-user architecture.
