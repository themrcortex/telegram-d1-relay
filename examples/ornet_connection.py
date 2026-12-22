"""OrNet-style asynchronous HTTPS connection to Telegram D1 Relay."""
import asyncio
import os
from urllib.parse import urlsplit

import httpx


def connect():
    url = os.environ["TELEGRAM_API_URL"].rstrip("/")
    origin = urlsplit(url)
    if (origin.scheme != "https" or not origin.hostname or origin.username
            or origin.password or origin.path or origin.query or origin.fragment):
        raise ValueError("TELEGRAM_API_URL must be an HTTPS Worker origin")
    headers = {"X-Proxy-Key": os.environ["PROXY_KEY"]}
    token = os.environ.get("BOT_TOKEN")
    if token:
        headers["X-Telegram-Bot-Token"] = token
    return httpx.AsyncClient(
        base_url=url,
        headers=headers,
        timeout=httpx.Timeout(12, connect=5),
        follow_redirects=False,
        trust_env=False,
    )


async def request(client, verb, method, **kwargs):
    try:
        response = await client.request(verb, "/" + method, **kwargs)
    except httpx.RequestError:
        raise RuntimeError(f"{method}: network error or timeout") from None
    try:
        data = response.json()
    except ValueError:
        raise RuntimeError(f"{method}: invalid response (HTTP {response.status_code})") from None
    if not isinstance(data, dict) or not response.is_success or data.get("ok") is not True:
        raise RuntimeError(f"{method}: request failed (HTTP {response.status_code})")
    return data["result"]


async def process_batch(client, process_update):
    """Run one batch with an async handler that commits and deduplicates updates."""
    items = await request(client, "GET", "getWebhookInbox", params={"after": 0})
    for item in items:
        await process_update(item["update"])
    if items:
        await request(client, "POST", "ackWebhookInbox", json={"through": items[-1]["sequence"]})
    return len(items)


async def main():
    async with connect() as client:
        bot = await request(client, "GET", "getMe")
        print(f"Connected to @{bot['username']} (ID {bot['id']})")
        items = await request(client, "GET", "getWebhookInbox", params={"after": 0})
        print(f"Visible inbox items: {len(items)}")


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except (KeyError, ValueError, RuntimeError) as error:
        raise SystemExit(f"Connection check failed: {error}") from None
