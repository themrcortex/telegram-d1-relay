// Standalone Cloudflare Worker: Telegram gateway, webhook inbox and encrypted backup transport.
const { backupEndpoint, cleanupBackupTransfers } = (() => {
/* Authenticated, AES-GCM encrypted temporary backup staging.
 * Encryption keys live only in /backupCommit requests, NEVER in D1.
 */
const MAX_PLAIN = 8_000_000;
const PART_BYTES = 8192;
const MAX_PARTS = Math.ceil((MAX_PLAIN + 16) / PART_BYTES);
const MAX_REQUEST = 16000;
const STAGE_TTL = 2 * 60 * 60 * 1000;
const RECEIPT_TTL = 24 * 60 * 60 * 1000;
const respond = (status, data) => Response.json({ ok: status < 400, ...data },
  { status, headers: { "Cache-Control": "no-store" } });
const validId = x => typeof x === "string" && /^[0-9a-f]{32}$/.test(x);
async function readJson(request) {
  const claimed = request.headers.get("Content-Length");
  if (claimed && /^\d+$/.test(claimed) && Number(claimed) > MAX_REQUEST) return null;
  let bytes = 0;
  const reader = request.body?.getReader();
  if (!reader) return null;
  const chunks = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_REQUEST) { await reader.cancel(); return null; }
      chunks.push(value);
    }
    const body = new Uint8Array(bytes);
    let at = 0;
    for (const chunk of chunks) { body.set(chunk, at); at += chunk.byteLength; }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(body));
  } catch { return null; }
}
function decode64(input, maximum) {
  if (typeof input !== "string" || input.length > Math.ceil(maximum / 3) * 4 + 8 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(input)) return null;
  try {
    const binary = atob(input);
    if (binary.length > maximum || btoa(binary) !== input) return null;
    return Uint8Array.from(binary, ch => ch.charCodeAt(0));
  } catch { return null; }
}
async function session(db, id) {
  return db.prepare("SELECT id,owner_id,parts,bytes,plain_sha256,status,message_id,created_ms FROM backup_transfer_sessions WHERE id=?")
    .bind(id).first();
}
async function cleanupBackupTransfers(env) {
  const db = env.WEBHOOK_INBOX;
  if (!db) return;
  const now = Date.now();
  await db.prepare("DELETE FROM backup_transfer_parts WHERE session_id IN " +
    "(SELECT id FROM backup_transfer_sessions WHERE created_ms < ? OR status='sent')")
    .bind(now - STAGE_TTL).run();
  await db.prepare("DELETE FROM backup_transfer_sessions WHERE created_ms < ?")
    .bind(now - RECEIPT_TTL).run();
}
async function capabilities(env) {
  if (!env.WEBHOOK_INBOX) {
    return respond(503, { description: "Backup transport binding is missing" });
  }
  try {
    await env.WEBHOOK_INBOX.prepare("SELECT id FROM backup_transfer_sessions LIMIT 1").first();
  } catch {
    return respond(503, { description: "Backup transport migration is missing" });
  }
  return respond(200, { result: { supported: true, max_plain_bytes: MAX_PLAIN,
    chunk_bytes: PART_BYTES } });
}
async function begin(env, data) {
  const { id, owner_id, parts, bytes, plain_sha256 } = data || {};
  if (!validId(id) || typeof owner_id !== "string" || !/^[1-9]\d{0,17}$/.test(owner_id) ||
      !Number.isSafeInteger(parts) || parts < 1 || parts > MAX_PARTS ||
      !Number.isSafeInteger(bytes) || bytes < 17 || bytes > MAX_PLAIN + 16 ||
      parts !== Math.ceil(bytes / PART_BYTES) ||
      typeof plain_sha256 !== "string" || !/^[0-9a-f]{64}$/.test(plain_sha256))
    return respond(400, { description: "Invalid backup transfer metadata" });
  const db = env.WEBHOOK_INBOX;
  try {
    await cleanupBackupTransfers(env);
    await db.prepare("INSERT INTO backup_transfer_sessions " +
      "(id,owner_id,parts,bytes,plain_sha256,created_ms) VALUES (?,?,?,?,?,?) " +
      "ON CONFLICT(id) DO NOTHING")
      .bind(id, owner_id, parts, bytes, plain_sha256, Date.now()).run();
    const row = await session(db, id);
    if (!row || row.owner_id !== owner_id || row.parts !== parts || row.bytes !== bytes ||
        row.plain_sha256 !== plain_sha256 || row.status !== "uploading")
      return respond(409, { description: "Backup session cannot be reused" });
    return respond(200, { result: true });
  } catch {
    return respond(503, { description: "Temporary backup staging unavailable" });
  }
}
async function chunk(env, data) {
  const { id, index, ciphertext } = data || {};
  if (!validId(id) || !Number.isSafeInteger(index) || index < 0 ||
      typeof ciphertext !== "string") return respond(400, { description: "Invalid backup chunk" });
  const part = decode64(ciphertext, PART_BYTES);
  if (!part || !part.length) return respond(400, { description: "Invalid backup chunk encoding" });
  const db = env.WEBHOOK_INBOX;
  try {
    const row = await session(db, id);
    if (!row || row.status !== "uploading" ||
        Date.now() - row.created_ms > STAGE_TTL ||
        index >= row.parts ||
        part.length !== (index === row.parts - 1 ? row.bytes - PART_BYTES * index : PART_BYTES))
      return respond(409, { description: "Backup session is not accepting this chunk" });
    await db.prepare("INSERT INTO backup_transfer_parts(session_id,part_no,ciphertext) " +
      "VALUES(?,?,?) ON CONFLICT(session_id,part_no) DO NOTHING")
      .bind(id, index, ciphertext).run();
    const stored = await db.prepare("SELECT ciphertext FROM backup_transfer_parts WHERE session_id=? AND part_no=?")
      .bind(id, index).first();
    if (!stored || stored.ciphertext !== ciphertext)
      return respond(409, { description: "Conflicting backup chunk" });
    return respond(200, { result: true });
  } catch {
    return respond(503, { description: "Backup chunk staging unavailable" });
  }
}
async function commit(env, data) {
  const { id, key, nonce } = data || {};
  if (!validId(id)) return respond(400, { description: "Invalid backup session" });
  const secret = decode64(key, 32);
  const iv = decode64(nonce, 12);
  if (!secret || secret.length !== 32 || !iv || iv.length !== 12)
    return respond(400, { description: "Invalid ephemeral decryption credentials" });
  const db = env.WEBHOOK_INBOX;
  let row;
  try {
    row = await session(db, id);
    if (!row) return respond(404, { description: "Backup session not found" });
    if (row.status === "sent") return respond(200, { result: { message_id: row.message_id } });
    if (row.status !== "uploading" || Date.now() - row.created_ms > STAGE_TTL)
      return respond(409, { description: "Backup delivery already claimed or expired" });
    const check = await db.prepare("SELECT COUNT(*) AS count FROM backup_transfer_parts WHERE session_id=?")
      .bind(id).first();
    if (check.count !== row.parts) return respond(409, { description: "Backup upload is incomplete" });
    const lock = await db.prepare("UPDATE backup_transfer_sessions SET status='sending' " +
      "WHERE id=? AND status='uploading'").bind(id).run();
    if (lock.meta?.changes !== 1)
      return respond(409, { description: "Backup delivery already claimed" });
  } catch {
    return respond(503, { description: "Cannot claim backup delivery" });
  }
  // Following the claim, any network failure is potentially delivered: no replay.
  // D1 free-tier invocation limits require <= 50 queries: 8MB / (8192*100) <= 10 reads.
  try {
    const chunks = [];
    let cursor = -1;
    let size = 0;
    while (cursor < row.parts - 1) {
      const { results } = await db.prepare("SELECT part_no,ciphertext FROM backup_transfer_parts " +
        "WHERE session_id=? AND part_no>? ORDER BY part_no LIMIT 100")
        .bind(id, cursor).all();
      if (!results?.length) throw new Error("Missing backup segments");
      for (const item of results) {
        if (item.part_no !== cursor + 1) throw new Error("Noncontiguous backup");
        const part = decode64(item.ciphertext, PART_BYTES);
        if (!part) throw new Error("Corrupt backup chunk");
        chunks.push(part);
        size += part.length;
        cursor++;
      }
    }
    if (size !== row.bytes) throw new Error("Backup size mismatch");
    const payload = new Uint8Array(size);
    let at = 0;
    for (const part of chunks) { payload.set(part, at); at += part.length; }
    const cryptoKey = await crypto.subtle.importKey("raw", secret, "AES-GCM", false, ["decrypt"]);
    const clear = new Uint8Array(await crypto.subtle.decrypt({
      name: "AES-GCM", iv, additionalData: new TextEncoder().encode(id),
    }, cryptoKey, payload));
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", clear));
    const hex = [...digest].map(n => n.toString(16).padStart(2, "0")).join("");
    if (hex !== row.plain_sha256) throw new Error("Backup digest mismatch");
    const form = new FormData();
    form.set("chat_id", row.owner_id);
    form.set("caption", "💾 نسخهٔ پشتیبان OrNet Shop");
    form.set("document", new File([clear],
      "ornetshop-" + new Date().toISOString().replaceAll(":", "-") + ".sqlite3.gz",
      { type: "application/gzip" }));
    const upstream = await fetch("https://api.telegram.org/bot" + env.BOT_TOKEN + "/sendDocument", {
      method: "POST", body: form, redirect: "manual", cache: "no-store",
      signal: AbortSignal.timeout(80_000),
    });
    if (upstream.status >= 300 && upstream.status < 400)
      return respond(502, { description: "Unexpected Telegram redirect; delivery uncertain" });
    const outcome = await upstream.json().catch(() => null);
    if (!upstream.ok || outcome?.ok !== true || !Number.isSafeInteger(outcome?.result?.message_id))
      return respond(502, { description: "Telegram did not confirm backup delivery" });
    await db.prepare("UPDATE backup_transfer_sessions SET status='sent',message_id=? WHERE id=? AND status='sending'")
      .bind(outcome.result.message_id, id).run();
    await db.prepare("DELETE FROM backup_transfer_parts WHERE session_id=?").bind(id).run();
    return respond(200, { result: { message_id: outcome.result.message_id } });
  } catch {
    return respond(504, { description: "Backup delivery uncertain; check the Telegram owner chat" });
  }
}
async function backupEndpoint(request, env, method) {
  if (method === "backupReceipt") {
    if (request.method !== "GET") return respond(405, { description: "GET required" });
    const available = await capabilities(env);
    if (!available.ok) return available;
    const id = new URL(request.url).searchParams.get("id");
    if (!validId(id)) return respond(400, { description: "Invalid backup session" });
    try {
      const row = await session(env.WEBHOOK_INBOX, id);
      if (!row) return respond(404, { description: "Backup session not found" });
      return respond(200, { result: { status: row.status,
        message_id: row.status === "sent" ? row.message_id : null } });
    } catch { return respond(503, { description: "Backup receipt unavailable" }); }
  }
  if (method === "backupCapabilities") {
    if (request.method !== "GET") return respond(405, { description: "GET required" });
    return capabilities(env);
  }
  if (request.method !== "POST") return respond(405, { description: "POST required" });
  const available = await capabilities(env);
  if (!available.ok) return available;
  const data = await readJson(request);
  if (!data) return respond(400, { description: "Invalid backup request" });
  if (method === "backupBegin") return begin(env, data);
  if (method === "backupChunk") return chunk(env, data);
  if (method === "backupCommit") return commit(env, data);
  return respond(404, { description: "Unsupported backup operation" });
}

return { backupEndpoint, cleanupBackupTransfers };
})();

const methods = new Set([
  "getMe", "getStickerSet", "getWebhookInfo", "deleteWebhook", "setWebhook", "getUpdates",
  "answerCallbackQuery", "getChatMember", "getChat", "sendMessage", "sendRichMessage",
  "editMessageText", "editMessageReplyMarkup", "sendPhoto", "sendDocument", "sendAudio", "sendVoice", "sendVideo", "sendAnimation",
  "pinChatMessage", "unpinChatMessage", "editMessageMedia", "editMessageCaption", "deleteMessage", "copyMessage", "getFile",
]);

const MAX_MULTIPART_BYTES = 50_000_000;
const noStore = { "Cache-Control": "no-store" };

function json(status, payload, headers = {}) {
  return Response.json(payload, { status, headers: { ...noStore, ...headers } });
}

function timeout(value, fallback, min, max) {
  if (typeof value !== "string" || !/^\d{1,6}$/.test(value)) return fallback;
  const duration = Number(value);
  return duration >= min && duration <= max ? duration : fallback;
}

const webhookPath = "/telegram-webhook";

const maxBodyBytes = 512 * 1024;

async function receiveUpdate(request, env) {
  if (request.method !== "POST") return json(405, { ok: false }, { Allow: "POST" });
  if (!env.TELEGRAM_WEBHOOK_SECRET ||
      request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.TELEGRAM_WEBHOOK_SECRET) {
    return json(401, { ok: false });
  }
  if (!env.WEBHOOK_INBOX) return json(503, { ok: false });
  const reader = request.body?.getReader();
  if (!reader) return json(400, { ok: false });
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
  let body = "";
  let size = 0;
  let update;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBodyBytes) {
        await reader.cancel();
        return json(413, { ok: false });
      }
      body += decoder.decode(value, { stream: true });
    }
    update = JSON.parse(body + decoder.decode());
  } catch {
    return json(400, { ok: false });
  }
  if (!Number.isSafeInteger(update?.update_id) || update.update_id < 0) {
    return json(400, { ok: false });
  }
  if (!update.message && !update.callback_query) return json(200, { ok: true });

  try {
    await env.WEBHOOK_INBOX.prepare(
      "INSERT INTO webhook_inbox(update_id, payload, received_ms) VALUES (?, ?, ?) ON CONFLICT(update_id) DO NOTHING",
    ).bind(update.update_id, JSON.stringify(update), Date.now()).run();
    return json(200, { ok: true });
  } catch {
    return json(503, { ok: false });
  }
}

async function readInbox(request, env, method) {
  if (request.method !== (method === "ackWebhookInbox" ? "POST" : "GET")) {
    return json(405, { ok: false });
  }
  if (!env.WEBHOOK_INBOX || !env.TELEGRAM_WEBHOOK_SECRET) return json(503, { ok: false });

  try {
    if (method === "ackWebhookInbox") {
      const input = await request.json().catch(() => null);
      if (!Number.isSafeInteger(input?.through) || input.through < 1) {
        return json(400, { ok: false });
      }
      await env.WEBHOOK_INBOX.prepare("DELETE FROM webhook_inbox WHERE sequence <= ?")
        .bind(input.through).run();
      return json(200, { ok: true, result: true });
    }
    const raw = new URL(request.url).searchParams.get("after") ?? "0";
    if (!/^\d{1,16}$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
      return json(400, { ok: false });
    }
    const { results } = await env.WEBHOOK_INBOX.withSession("first-primary").prepare(
      "SELECT sequence, payload, received_ms FROM webhook_inbox WHERE sequence > ? ORDER BY sequence LIMIT 10",
    ).bind(Number(raw)).all();
    return json(200, { ok: true, result: results.map(row => ({
      sequence: row.sequence, received_ms: row.received_ms, update: JSON.parse(row.payload),
    })) });
  } catch {
    return json(503, { ok: false });
  }
}

export default {
  async scheduled(_event, env) {
    await cleanupBackupTransfers(env);
  },
  async fetch(request, env) {
    const url = new URL(request.url);
    const verb = request.method;
    if (url.pathname === "/health" && verb === "GET") {
      return json(200, { worker: "online", upload_buffering: "enabled" });
    }
    if (url.pathname === webhookPath) return receiveUpdate(request, env);
    if (!env.PROXY_KEY || request.headers.get("X-Proxy-Key") !== env.PROXY_KEY) {
      return json(401, { ok: false, description: "Unauthorized" });
    }
    const suppliedToken = request.headers.get("X-Telegram-Bot-Token");
    if (suppliedToken !== null && env.BOT_TOKEN && suppliedToken !== env.BOT_TOKEN) {
      return json(403, { ok: false, description: "Bot token does not match this deployment" });
    }
    const botToken = suppliedToken ?? env.BOT_TOKEN;
    if (suppliedToken !== null && !/^\d+:[A-Za-z0-9_-]+$/.test(suppliedToken)) {
      return json(400, { ok: false, description: "Invalid bot token header" });
    }
    if (verb !== "GET" && verb !== "POST") {
      return json(405, { ok: false, description: "Method not allowed" }, { Allow: "GET, POST" });
    }
    const method = url.pathname.slice(1);
    const inboxMethod = method === "getWebhookInbox" || method === "ackWebhookInbox";
    if (!inboxMethod && !/^\d+:[A-Za-z0-9_-]+$/.test(botToken || "")) {
      return json(500, { ok: false, description: "Missing bot configuration" });
    }
    if (["backupCapabilities", "backupBegin", "backupChunk", "backupCommit", "backupReceipt"].includes(method)) {
      return backupEndpoint(request, { WEBHOOK_INBOX: env.WEBHOOK_INBOX, BOT_TOKEN: botToken }, method);
    }
    if (method === "getWebhookInbox" || method === "ackWebhookInbox") {
      return readInbox(request, env, method);
    }
    if (method === "downloadFormDocument") {
      if (verb !== "GET") return json(405, { ok: false });
      const path = url.searchParams.get("path") || "";
      if (!/^documents\/[A-Za-z0-9_-]+\.txt$/.test(path))
        return json(400, { ok: false });
      try {
        const upstream = await fetch("https://api.telegram.org/file/bot" + botToken + "/" + path, {
          redirect: "manual", cache: "no-store", signal: AbortSignal.timeout(8000),
        });
        if (!upstream.ok || !upstream.body) return json(502, { ok: false });
        const reader = upstream.body.getReader();
        const bytes = [];
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (bytes.length + value.byteLength > 8000) {
            await reader.cancel();
            return json(413, { ok: false });
          }
          for (const byte of value) bytes.push(byte);
        }
        return json(200, { ok: true, result: btoa(String.fromCharCode(...bytes)) });
      } catch {
        return json(502, { ok: false });
      }
    }
    if (!methods.has(method)) {
      return json(404, { ok: false, description: "Unsupported Bot API method" });
    }

    const target = new URL(`https://api.telegram.org/bot${botToken}/${method}`);
    target.search = url.search;
    const headers = new Headers();
    const contentType = request.headers.get("Content-Type");
    if (contentType) headers.set("Content-Type", contentType);

    const isMultipart = verb === "POST" && /^multipart\/form-data(?:\s*;|$)/i.test(contentType || "");
    let body = verb === "POST" ? request.body : undefined;
    if (isMultipart) {
      const declaredLength = request.headers.get("Content-Length");
      if (declaredLength && /^\d+$/.test(declaredLength) && Number(declaredLength) > MAX_MULTIPART_BYTES) {
        return json(413, { ok: false, description: "Upload too large" });
      }
      try {
        body = await request.arrayBuffer();
      } catch {
        return json(400, { ok: false, description: "Could not read upload body" },
                    { "X-Gateway-Error": "request_body_read_failed" });
      }
      if (body.byteLength > MAX_MULTIPART_BYTES) {
        return json(413, { ok: false, description: "Upload too large" });
      }
    }

    let budget = timeout(env.UPSTREAM_ACTION_MS, 8_000, 1_000, 20_000);
    if (method === "getUpdates") budget = timeout(env.UPSTREAM_POLL_MS, 22_000, 16_000, 55_000);
    else if (method === "sendDocument" || isMultipart) {
      budget = timeout(env.UPSTREAM_UPLOAD_MS, 75_000, 15_000, 85_000);
    }
    const signal = AbortSignal.timeout(budget);
    const start = Date.now();
    const elapsed = () => String(Date.now() - start);
    try {
      const response = await fetch(target, {
        method: verb,
        headers,
        body,
        redirect: "manual",
        cache: "no-store",
        signal,
      });
      if (response.status >= 300 && response.status < 400) {
        return json(502, { ok: false, description: "Unexpected Telegram redirect" },
                    { "X-Gateway-Error": "upstream_redirect", "X-Worker-Upstream-Ms": elapsed() });
      }
      const resultHeaders = new Headers({
        ...noStore,
        "Content-Type": response.headers.get("Content-Type") || "application/json",
        "X-Worker-Upstream-Ms": elapsed(),
      });
      const retryAfter = response.headers.get("Retry-After");
      if (retryAfter) resultHeaders.set("Retry-After", retryAfter);
      return new Response(response.body, { status: response.status, headers: resultHeaders });
    } catch {
      const expired = signal.aborted;
      return json(expired ? 504 : 502,
                  { ok: false, description: expired ? "Telegram upstream timeout" : "Telegram upstream unavailable" },
                  { "X-Gateway-Error": expired ? "upstream_timeout" : "upstream_network",
                    "X-Worker-Upstream-Ms": elapsed() });
    }
  },
};
