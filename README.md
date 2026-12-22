# Telegram D1 Relay

[English](README.md) · [راهنمای فارسی](README.fa.md) · [Python example](examples/ornet_connection.py) · [D1 migrations](migrations/) · [Development guide](docs/DEVELOPMENT.md) · [AI agent rules](AGENTS.md)

[Open repository](https://github.com/themrcortex/telegram-d1-relay) · [Cloudflare Dashboard](https://dash.cloudflare.com/) · [Telegram Bot API](https://core.telegram.org/bots/api)

## Quick navigation

| I want to… | Go to |
| --- | --- |
| Deploy with Wrangler | [Cloudflare deployment](#deploy-on-cloudflare) |
| Configure everything in the Dashboard | [Deploy without Wrangler](#deploy-without-wrangler) |
| Connect an existing bot backend | [Bot connection](#connect-your-bot) |
| Use the OrNet-style Python client | [Python example](#python-example-based-on-ornet) |
| Receive and process webhook updates | [D1 inbox](#receive-updates-with-d1) |
| Diagnose an error | [Troubleshooting](#troubleshooting-and-maintenance) |
| Extend methods or routes | [Development guide](docs/DEVELOPMENT.md) |

A Cloudflare Worker that relays selected Telegram Bot API calls and stores incoming webhook updates in Cloudflare D1 (managed SQLite).

```text
Bot backend → HTTPS Worker → https://api.telegram.org/bot<TOKEN>/<method>
Telegram → POST /telegram-webhook → D1 → bot backend reads and acknowledges
```

| Component | Role |
| --- | --- |
| Bot backend | Authenticates to the Worker with `X-Proxy-Key` and supplies the BotFather token per request |
| Cloudflare Worker | Validates requests, calls Telegram's fixed Bot API host and accepts signed webhook updates |
| Cloudflare D1 | SQLite backed inbox for updates that the backend has not acknowledged |

Use one Worker, one D1 database and one set of secrets per bot. The inbox is shared within a deployment and does not partition updates by token.

## Deploy on Cloudflare

You need a Cloudflare account with Workers and D1 access, a supported Node.js release with npm, and a bot token from [BotFather](https://t.me/BotFather). Start from the repository root:

```sh
git clone https://github.com/themrcortex/telegram-d1-relay.git
cd telegram-d1-relay
```


1. Install Node.js and sign in with Wrangler using `npx wrangler login`.
2. Create the managed SQLite database with `npx wrangler d1 create telegram-d1-relay`.
3. Uncomment the `[[d1_databases]]` block in `wrangler.toml`. Paste the returned database UUID into `database_id` and keep the binding name `WEBHOOK_INBOX`.
4. Apply both migrations with `npx wrangler d1 migrations apply telegram-d1-relay --remote`. To initialize a separate local SQLite-backed development database, use the same command with `--local` and run `npx wrangler dev`. D1 provides the SQLite runtime, so there is no separate SQLite server to start.
5. Deploy with `npx wrangler deploy`. Set `PROXY_KEY` and `TELEGRAM_WEBHOOK_SECRET` with `npx wrangler secret put <NAME>` before opening the relay to your bot. Use independent random values, for example generated with `openssl rand -hex 32`. Use the same webhook secret when registering the webhook in Telegram.
6. Optionally set `BOT_TOKEN` with Wrangler as a fallback for existing clients that send only the proxy key. If configured, it also pins the deployment to that token.

### Deploy without Wrangler

Use the Cloudflare Dashboard for Worker deployment, D1 setup and configuration. The bot server does not need Wrangler or a terminal connection to Cloudflare.

1. Open **Workers & Pages → Create application → Workers → Import a repository**. Connect GitHub, select `themrcortex/telegram-d1-relay`, name the Worker `telegram-d1-relay`, and deploy the `main` branch. If repository import is unavailable, create a Worker and paste the complete `worker.js` contents into the editor.
2. Open **Storage & databases → D1 SQL Database → Create** and create `telegram-d1-relay`.
3. Open that D1 database's **Console**. Copy all SQL from `migrations/0001_webhook_inbox.sql` in GitHub, paste and run it. Repeat once with `migrations/0002_backup_transport.sql`, in that order.
4. In the Worker, open **Settings → Bindings → Add → D1 database**. Set variable name to `WEBHOOK_INBOX`, select the database created above, and save.
5. Open **Settings → Variables and Secrets → Add**. Store these as encrypted **Secrets**, not plain text variables:
   - `PROXY_KEY`: a new random value shared with the bot backend.
   - `TELEGRAM_WEBHOOK_SECRET`: a separate random value also used when registering the Telegram webhook.
   - `BOT_TOKEN`: optional. Add this only if the Worker should store and pin one bot token. The recommended setup sends `X-Telegram-Bot-Token` with each backend request instead.
6. Add regular **Variables** for request time limits if needed. Defaults are `UPSTREAM_ACTION_MS=8000`, `UPSTREAM_POLL_MS=22000`, and `UPSTREAM_UPLOAD_MS=75000`.
7. Under **Settings → Triggers → Cron Triggers**, add `0 * * * *` to clean expired staged backup data. Save and deploy after changing bindings, variables or triggers.
8. Check `https://<worker>.<subdomain>.workers.dev/health`. The expected response is `{"worker":"online","upload_buffering":"enabled"}`. Then call authenticated `getMe` and inbox routes to verify secrets and D1.

Cloudflare does not reveal saved Secret values. If a value is lost, generate a new one and update every place that uses it. Keep proxy keys and bot tokens in the bot server's secret environment and out of GitHub.

## Connect your bot

| Setting | Where it lives | Purpose |
| --- | --- | --- |
| `PROXY_KEY` | Worker Secret and bot backend environment | Authenticates backend requests to the Worker |
| `TELEGRAM_WEBHOOK_SECRET` | Worker Secret, bot backend environment and Telegram webhook registration | Authenticates webhook requests sent by Telegram |
| `BOT_TOKEN` | Bot backend environment, optionally a Worker Secret | Identifies the Telegram bot for API calls |
| `WEBHOOK_INBOX` | Worker D1 binding | Names the SQLite database used for webhook updates |
| `UPSTREAM_ACTION_MS` | Optional Worker variable, default `8000` | Timeout budget for standard API calls |
| `UPSTREAM_POLL_MS` | Optional Worker variable, default `22000` | Timeout budget for `getUpdates` |
| `UPSTREAM_UPLOAD_MS` | Optional Worker variable, default `75000` | Timeout budget for uploads |


Keep the BotFather token and proxy key in the backend's environment. Send them in headers over HTTPS:

| Header | Value |
| --- | --- |
| `X-Proxy-Key` | The Worker's `PROXY_KEY` secret, authenticating the backend to the Worker |
| `X-Telegram-Bot-Token` | Your BotFather token, identifying the bot to Telegram |

```sh
curl --fail-with-body "$WORKER_URL/getMe" \
  -H "X-Proxy-Key: $PROXY_KEY" \
  -H "X-Telegram-Bot-Token: $BOT_TOKEN"
```

Compare the returned bot ID and username with the intended bot. For an API call such as `sendMessage`, send a POST to `$WORKER_URL/sendMessage` with a JSON body containing `chat_id` and `text`. For other methods pass the normal Telegram query, JSON or multipart parameters as appropriate. The Worker validates the token's syntax and builds the URL against the fixed official Telegram API host. Telegram validates the token and applies the bot's permissions. The Worker never forwards the proxy authentication headers or accepts an upstream host from callers. Review the method allowlist in `worker.js` for supported calls. Treat both headers as secrets in backend logs and traces.

## Python example based on OrNet

For a persistent bot backend, use one reusable async HTTP client with the Worker webhook and D1 inbox. The [Python example](examples/ornet_connection.py) follows OrNet's connection pattern. Set `TELEGRAM_API_URL` to the HTTPS Worker origin and supply `PROXY_KEY` through the backend environment. OrNet's proxy client sends the proxy key and uses the Worker's `BOT_TOKEN` secret. With this relay you can instead set `BOT_TOKEN` in the backend environment to send it in the request header.

```sh
python -m pip install httpx
python examples/ornet_connection.py
```

The example checks the bot identity and reads the inbox without acknowledging updates. In your service, keep the client open and call `process_batch` from one consumer. Commit your handler's work before it returns, deduplicate by `update_id`, and back off on transient failures. Avoid blindly retrying Telegram message sends after a timeout, because Telegram may already have accepted them.

## Receive updates with D1

| Route | Method | What it does |
| --- | --- | --- |
| `/telegram-webhook` | Telegram POST | Verifies Telegram's webhook secret and stores supported updates in D1 |
| `/getWebhookInbox?after=N` | Backend GET | Returns up to 10 updates after sequence `N` |
| `/ackWebhookInbox` | Backend POST | Deletes inbox rows through the acknowledged sequence |
| `/health` | GET | Checks that the Worker is responding |


Register the URL `$WORKER_URL/telegram-webhook` and the matching `TELEGRAM_WEBHOOK_SECRET` as `secret_token` using Telegram's `setWebhook` method. Telegram sends it in `X-Telegram-Bot-Api-Secret-Token`. This incoming route does not use the proxy key or bot token. The Worker verifies the webhook secret and saves the update to D1 before acknowledging it to Telegram.

Your backend reads `GET /getWebhookInbox?after=0` using `X-Proxy-Key`. Each result includes `sequence`, `received_ms` and `update`. Process in sequence order and post `{"through": last_processed_sequence}` to `/ackWebhookInbox` using the same key and JSON content type. Acknowledge only the contiguous batch successfully processed. Use one consumer and deduplicate by Telegram `update_id` in your backend, since retries or restarts can replay updates. Use `getWebhookInfo` to check webhook registration and pending updates. `GET /health` checks Worker availability. A successful authenticated inbox read also checks the D1 binding and schema.

For Telegram long polling, clear any existing webhook via `deleteWebhook` before calling `getUpdates` through the relay. D1 is still required for webhook inbox and staged backups.

### Register the webhook and verify delivery

Load `WORKER_URL`, `PROXY_KEY`, `BOT_TOKEN` and `TELEGRAM_WEBHOOK_SECRET` into the backend environment. Use the HTTPS deployment URL without a trailing slash.

```sh
jq -n --arg url "$WORKER_URL/telegram-webhook" \
  --arg secret "$TELEGRAM_WEBHOOK_SECRET" \
  '{url:$url, secret_token:$secret, allowed_updates:["message","callback_query"]}' |
curl --fail-with-body "$WORKER_URL/setWebhook" \
  -H "X-Proxy-Key: $PROXY_KEY" -H "X-Telegram-Bot-Token: $BOT_TOKEN" \
  -H 'Content-Type: application/json' --data-binary @-

curl --fail-with-body "$WORKER_URL/getWebhookInfo" \
  -H "X-Proxy-Key: $PROXY_KEY" -H "X-Telegram-Bot-Token: $BOT_TOKEN"

curl --fail-with-body "$WORKER_URL/getWebhookInbox?after=0" \
  -H "X-Proxy-Key: $PROXY_KEY"
```

Send your bot a private message before reading the inbox. The Worker stores only `message` and `callback_query` updates and returns up to 10 items per read. An empty result is normal after acknowledgment. Do not acknowledge a test batch unless you intend to remove it. The registration example requires `jq`.

## Troubleshooting and maintenance

| Symptom | Check |
| --- | --- |
| Worker returns 401 | Compare the proxy key for backend requests or the webhook secret for Telegram requests. Re-register the webhook after rotating its secret. |
| Worker returns 403 for a token mismatch | Match the token header to the optional pinned `BOT_TOKEN` secret. |
| Inbox returns 503 | Check the `WEBHOOK_INBOX` binding, webhook secret and remote migrations. |
| Inbox is empty | Confirm the registered URL and allowed updates through `getWebhookInfo`, then send a fresh private message and check whether the consumer already acknowledged it. |
| Telegram reports 409 during polling | Check for an active webhook or another polling process for the same bot. |
| Telegram reports 429 | Respect Telegram's retry delay before sending again. |

For updates, apply pending remote migrations before deploying the new Worker. Use `npx wrangler tail` to inspect runtime errors. Keep credentials and update payloads out of logs and Git. Use separate bindings and secrets for local development, and put local secret values in an untracked `.dev.vars` file.

## Optional staged backups

Migration `0002_backup_transport.sql` creates backup staging tables. The authenticated backup routes are used by the original OrNet Shop backup sender. Use the same backend bot token on each backup call. The hourly scheduled handler removes expired staging data. See the endpoint handlers for request formats.

## License

Copyright © themrcortex. All rights reserved. This repository is publicly visible. No license to copy, redistribute, or modify is granted beyond rights provided by applicable law and GitHub's terms.
