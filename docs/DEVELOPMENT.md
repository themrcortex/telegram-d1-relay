# Development and extension guide

[English README](../README.md) · [راهنمای فارسی](../README.fa.md) · [Python example](../examples/python_connection.py)

This guide is for maintainers and coding agents extending Telegram D1 Relay. Read it with the root AGENTS.md. This Worker is a Telegram gateway, not an open URL proxy. Keep its upstream fixed to Telegram.

## Repository map

| Path | Responsibility |
| --- | --- |
| worker.js | Routes, Telegram Bot API proxy, webhook inbox and encrypted backup handlers |
| migrations/0001_webhook_inbox.sql | D1 schema for the webhook inbox |
| migrations/0002_backup_transport.sql | D1 schema for encrypted temporary backup staging |
| examples/python_connection.py | Async Python client and inbox example |
| worker.test.mjs | Gateway, auth, forwarding, timeout and webhook tests |
| backup_transport.test.mjs | Encrypted backup, validation, replay and D1 budget tests |
| wrangler.toml | Worker entry point, defaults, cron and optional D1 binding |
| README.md and README.fa.md | User setup and connection instructions |

## Request lifecycle

    Backend
      X-Proxy-Key + X-Telegram-Bot-Token
                   │
                   ▼
             Cloudflare Worker ───► fixed api.telegram.org host

    Telegram ── signed POST /telegram-webhook ──► D1 inbox
    Backend ── GET /getWebhookInbox?after=N ────► ordered updates
    Backend ── POST /ackWebhookInbox ───────────► delete processed prefix

The proxy key authenticates the backend to this Worker. The per-request bot token selects the Telegram bot. Optional BOT_TOKEN pins a deployment to one token. TELEGRAM_WEBHOOK_SECRET authenticates incoming webhook calls. Never accept an arbitrary upstream host or complete Telegram URL from a caller.

## Add a Telegram API method

Normal Bot API methods are limited by the methods Set in worker.js. For a standard method such as sendChatAction:

1. Confirm the method and parameter format in Telegram's official Bot API documentation.
2. Add the exact method name to the methods Set.
3. Check whether the method needs special handling. Uploads use the existing multipart size checks. Downloads and backup routes have separate validation.
4. Add a test that it is accepted and forwarded to the fixed Telegram host.
5. Assert that proxy and bot-token headers are not forwarded upstream.
6. Keep an unsupported-method test to prove arbitrary methods never reach Telegram.
7. Update both READMEs if setup or user behavior changes.

Example:

    const methods = new Set([
      // existing methods...
      "sendChatAction",
    ]);

Normal JSON, query and multipart parameters keep Telegram's standard semantics. Keep redirects disabled. Never let caller input control the destination URL.

## Add or change a custom route

Routes are dispatched in worker.js fetch(). Use a fixed path and method. Backend-only routes must verify X-Proxy-Key before work. Validate method, content type, body size, data types and value bounds. Responses must be JSON with Cache-Control: no-store. Do not return secrets, raw exception messages or complete update payloads.

Webhook handling must verify Telegram's secret, bound and parse the body, validate update_id, insert idempotently into D1, then acknowledge Telegram only after storage succeeds. Inbox reads return rows by sequence. Acknowledgment deletes rows through a sequence. Consumers must acknowledge only the contiguous prefix processed successfully. Do not add competing consumers without a claim or lease design and tests.

## Change the D1 schema

D1 uses SQLite SQL in migrations/. Add the next numbered migration, such as 0003_feature_name.sql. Do not edit a migration that may already have been deployed. Use parameterized D1 statements with bind(). Update both READMEs with the new migration and apply it in order.

Test a fresh install with all migrations and an upgrade from the previous schema. Check missing bindings and missing migrations. Keep foreign keys and indexes aligned with real query paths. Never store bot tokens, proxy keys, webhook secrets or backup decryption keys in D1.

## Python client

Use a reusable httpx.AsyncClient with the Worker origin as base_url, X-Proxy-Key in client headers and X-Telegram-Bot-Token per request, or pin BOT_TOKEN in the Worker. Keep redirects disabled and read credentials from environment variables or a secret manager.

Use one inbox consumer. Process updates idempotently, persist backend work before acknowledging D1 and back off after transient errors. A timeout on an outbound Telegram write has an ambiguous result and can cause duplicate messages if blindly retried. See examples/python_connection.py.

## Tests and release

Run from the repository root with a current Node.js release:

    node --test worker.test.mjs backup_transport.test.mjs
    git diff --check

Tests use fake Telegram responses and a D1-compatible test double. They do not deploy Workers or contact Telegram. Add regression tests for behavior changes. Review that unsupported methods cannot reach Telegram, secrets do not appear in logs or responses, and both language READMEs match code.

For Dashboard deployments, smoke-check /health, authenticated getMe, webhook registration and one inbox update using a non-production bot.

## Prompt template for coding agents

    Read AGENTS.md and docs/DEVELOPMENT.md first.
    Implement [specific behavior] in Telegram D1 Relay.
    Keep the upstream host fixed to api.telegram.org.
    Do not expose credentials or webhook contents.
    Add regression tests.
    Update README.md and README.fa.md for setup or user-facing changes.
    Run node --test worker.test.mjs backup_transport.test.mjs and git diff --check.
    Report files changed, test output and remaining limitations.

When requesting a feature, specify its API method or route, request format, required authorization, persistence behavior and failure handling. Do not ask an agent to guess these details.
