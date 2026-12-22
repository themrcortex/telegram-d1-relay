# Telegram D1 Relay

A Cloudflare Worker that relays selected Telegram Bot API calls and stores incoming webhook updates in Cloudflare D1 (managed SQLite).

```text
Bot backend → HTTPS Worker → https://api.telegram.org/bot<TOKEN>/<method>
Telegram → POST /telegram-webhook → D1 → bot backend reads and acknowledges
```

Use one Worker, one D1 database and one set of secrets per bot. The inbox is shared within a deployment and does not partition updates by token.

## Deploy on Cloudflare

1. Install Node.js and sign in with Wrangler using `npx wrangler login`.
2. Create the managed SQLite database with `npx wrangler d1 create telegram-d1-relay`.
3. Uncomment the `[[d1_databases]]` block in `wrangler.toml`. Paste the returned database UUID into `database_id` and keep the binding name `WEBHOOK_INBOX`.
4. Apply both migrations with `npx wrangler d1 migrations apply telegram-d1-relay --remote`. To initialize a separate local SQLite-backed development database, use the same command with `--local` and run `npx wrangler dev`. D1 provides the SQLite runtime, so there is no separate SQLite server to start.
5. Deploy with `npx wrangler deploy`. Set `PROXY_KEY` and `TELEGRAM_WEBHOOK_SECRET` with `npx wrangler secret put <NAME>` before opening the relay to your bot. Use independent random values, for example generated with `openssl rand -hex 32`. Use the same webhook secret when registering the webhook in Telegram.
6. Optionally set `BOT_TOKEN` with Wrangler as a fallback for existing clients that send only the proxy key. If configured, it also pins the deployment to that token.

For Dashboard deployment, connect the GitHub repo or paste the complete `worker.js`. Add the D1 binding and both secrets under the Worker's settings, apply the same migrations using Wrangler, and configure the hourly cron from `wrangler.toml` if using backup staging.

## Connect your bot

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

## Receive updates with D1

Register the URL `$WORKER_URL/telegram-webhook` and the matching `TELEGRAM_WEBHOOK_SECRET` as `secret_token` using Telegram's `setWebhook` method. Telegram sends it in `X-Telegram-Bot-Api-Secret-Token`. This incoming route does not use the proxy key or bot token. The Worker verifies the webhook secret and saves the update to D1 before acknowledging it to Telegram.

Your backend reads `GET /getWebhookInbox?after=0` using `X-Proxy-Key`. Each result includes `sequence`, `received_ms` and `update`. Process in sequence order and post `{"through": last_processed_sequence}` to `/ackWebhookInbox` using the same key and JSON content type. Acknowledge only the contiguous batch successfully processed. Use one consumer and deduplicate by Telegram `update_id` in your backend, since retries or restarts can replay updates. Use `getWebhookInfo` to check webhook registration and pending updates. `GET /health` checks Worker availability. A successful authenticated inbox read also checks the D1 binding and schema.

For Telegram long polling, clear any existing webhook via `deleteWebhook` before calling `getUpdates` through the relay. D1 is still required for webhook inbox and staged backups.

## Optional staged backups

Migration `0002_backup_transport.sql` creates backup staging tables. The authenticated backup routes are used by the original OrNet Shop backup sender. Use the same backend bot token on each backup call. The hourly scheduled handler removes expired staging data. See the endpoint handlers for request formats.

## License

Copyright © themrcortex. All rights reserved. This repository is publicly visible. No license to copy, redistribute, or modify is granted beyond rights provided by applicable law and GitHub's terms.
