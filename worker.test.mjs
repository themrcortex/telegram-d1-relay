import assert from "node:assert/strict";
import { test } from "node:test";
import worker from "./worker.js";

const origin = "https://gateway.example";
const env = { BOT_TOKEN: "123:fake_test-token", PROXY_KEY: "fake-key" };

function request(path, init = {}) {
  return new Request(origin + path, { ...init, headers: { "X-Proxy-Key": env.PROXY_KEY, ...init.headers } });
}

test("public health, auth, and allowlist do not reach Telegram", async (t) => {
  const upstream = t.mock.method(globalThis, "fetch", () => { throw new Error("unexpected fetch"); });
  assert.equal((await worker.fetch(new Request(origin + "/health"), {})).status, 200);
  assert.equal((await worker.fetch(new Request(origin + "/getMe"), env)).status, 401);
  assert.equal((await worker.fetch(request("/getMe"), { ...env, BOT_TOKEN: undefined })).status, 500);
  assert.equal((await worker.fetch(request("/setMyCommands"), env)).status, 404);
  assert.equal((await worker.fetch(request("/getMe", { method: "PUT" }), env)).status, 405);
  assert.equal(upstream.mock.callCount(), 0);
});

test("GET uses the fixed origin, forwards parameters, and does not forward the key", async (t) => {
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url.origin, "https://api.telegram.org");
    assert.equal(url.pathname, "/bot123:fake_test-token/getChatMember");
    assert.equal(url.searchParams.get("user_id"), "42");
    assert.equal(options.headers.get("X-Proxy-Key"), null);
    assert.equal(options.body, undefined);
    assert.equal(options.redirect, "manual");
    return Response.json({ ok: true, result: { status: "member" } });
  });
  const reply = await worker.fetch(request("/getChatMember?chat_id=-100123&user_id=42"), env);
  assert.match(reply.headers.get("X-Worker-Upstream-Ms"), /^\d+$/);
  assert.equal(reply.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(await reply.json(), { ok: true, result: { status: "member" } });
});

test("preserves rich JSON and Telegram Retry-After", async (t) => {
  const data = { chat_id: 1, rich_message: { blocks: [{ type: "paragraph", text: "hello" }] } };
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url.pathname, "/bot123:fake_test-token/sendRichMessage");
    assert.deepEqual(await new Response(options.body).json(), data);
    return Response.json({ ok: false, error_code: 429 }, { status: 429, headers: { "Retry-After": "9" } });
  });
  const reply = await worker.fetch(request("/sendRichMessage", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data),
  }), env);
  assert.equal(reply.status, 429);
  assert.equal(reply.headers.get("Retry-After"), "9");
});

test("preserves a multipart boundary and bytes", async (t) => {
  t.mock.method(globalThis, "fetch", async (_, options) => {
    assert.equal(options.headers.get("Content-Type"), "multipart/form-data; boundary=example");
    assert.equal(await new Response(options.body).text(), "--example--\r\n");
    return Response.json({ ok: true });
  });
  const reply = await worker.fetch(request("/sendDocument", {
    method: "POST", headers: { "Content-Type": "multipart/form-data; boundary=example" }, body: "--example--\r\n",
  }), env);
  assert.equal(reply.status, 200);
});

test("deadline becomes a labeled 504 without leaking secrets", async (t) => {
  t.mock.method(globalThis, "fetch", async (_, { signal }) => {
    // Keep a timer reference for Node, since AbortSignal.timeout itself is unref'd.
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 5_000);
      signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
    });
    throw new Error(env.BOT_TOKEN);
  });
  const reply = await worker.fetch(request("/getMe"), { ...env, UPSTREAM_ACTION_MS: "1000" });
  assert.equal(reply.status, 504);
  assert.equal(reply.headers.get("X-Gateway-Error"), "upstream_timeout");
  assert.doesNotMatch(await reply.text(), /fake_test-token/);
});

test("upstream redirects stay inside the Worker", async (t) => {
  const upstream = t.mock.method(globalThis, "fetch", async () =>
    new Response(null, { status: 302, headers: { Location: "https://unrelated.example" } }));
  const reply = await worker.fetch(request("/getMe"), env);
  assert.equal(reply.status, 502);
  assert.equal(reply.headers.get("Location"), null);
  assert.equal(upstream.mock.callCount(), 1);
});

test("webhook persists updates before replying and drains only acknowledged rows", async () => {
  const rows = new Map();
  let sequence = 0;
  let unavailable = false;
  const db = {
    withSession(mode) {
      assert.equal(mode, "first-primary");
      return this;
    },
    prepare(sql) {
      return {
        all: async () => ({ results: [...rows.values()] }),
        bind: (...args) => ({
          all: async () => {
            assert.match(sql, /WHERE sequence > \?/);
            return { results: [...rows.values()].filter(row => row.sequence > args[0]).slice(0, 10) };
          },
          run: async () => {
            if (unavailable) throw new Error("storage unavailable");
            if (sql.startsWith("INSERT")) {
              const [id, payload, received_ms] = args;
              if (!rows.has(id)) rows.set(id, { sequence: ++sequence, payload, received_ms });
            } else {
              assert.match(sql, /DELETE FROM webhook_inbox WHERE sequence <= \?/);
              for (const [id, row] of rows) if (row.sequence <= args[0]) rows.delete(id);
            }
          },
        }),
      };
    },
  };
  const secrets = { ...env, WEBHOOK_INBOX: db, TELEGRAM_WEBHOOK_SECRET: "test-secret" };
  const push = (id, secret = "test-secret") => worker.fetch(new Request(origin + "/telegram-webhook", {
    method: "POST",
    headers: { "X-Telegram-Bot-Api-Secret-Token": secret },
    body: JSON.stringify({ update_id: id, message: {} }),
  }), secrets);
  const peek = async () => (await (await worker.fetch(request("/getWebhookInbox"), secrets)).json()).result;
  const ack = () => worker.fetch(request("/ackWebhookInbox", {
    method: "POST", body: JSON.stringify({ through: 1 }),
  }), secrets);

  assert.equal((await push(40, "wrong-secret")).status, 401);
  unavailable = true;
  assert.equal((await push(41)).status, 503);
  assert.deepEqual(await peek(), []);
  unavailable = false;
  assert.equal((await push(41)).status, 200);
  assert.equal((await push(41)).status, 200);
  assert.deepEqual((await peek()).map(row => row.update.update_id), [41]);
  assert.equal((await worker.fetch(new Request(origin + "/getWebhookInbox"), secrets)).status, 401);
  assert.deepEqual((await peek()).map(row => row.sequence), [1]);
  await push(42);
  const cursor = await worker.fetch(request("/getWebhookInbox?after=1"), secrets);
  assert.deepEqual((await cursor.json()).result.map(row => row.sequence), [2]);
  assert.deepEqual((await peek()).map(row => row.sequence), [1, 2]);
  for (const invalid of ["-1", "1.5", "9007199254740992", "abc", ""]) {
    assert.equal((await worker.fetch(request("/getWebhookInbox?after=" + invalid), secrets)).status, 400);
  }
  assert.equal((await ack()).status, 200);
  assert.equal((await ack()).status, 200);
  assert.deepEqual((await peek()).map(row => row.update.update_id), [42]);
});


test("getChat requires proxy authentication and forwards private chat lookup", async (t) => {
  const upstream = t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url.pathname, "/bot123:fake_test-token/getChat");
    assert.deepEqual(await new Response(options.body).json(), { chat_id: 42 });
    return Response.json({ ok: true, result: { id: 42, type: "private", first_name: "Ali" } });
  });
  assert.equal((await worker.fetch(new Request(origin + "/getChat"), env)).status, 401);
  const reply = await worker.fetch(request("/getChat", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ chat_id: 42 }),
  }), env);
  assert.equal(reply.status, 200);
  assert.equal(upstream.mock.callCount(), 1);
});

test("management methods require authentication and forward to Telegram", async (t) => {
  const upstream = t.mock.method(globalThis, "fetch", async (url) => {
    assert.match(url.pathname, /\/(pinChatMessage|unpinChatMessage|editMessageMedia|editMessageCaption)$/);
    return Response.json({ok:true,result:true});
  });
  for (const method of ["pinChatMessage","unpinChatMessage","editMessageMedia","editMessageCaption"]) {
    assert.equal((await worker.fetch(new Request(origin+"/"+method),env)).status,401);
    const reply=await worker.fetch(request("/"+method,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({chat_id:42,message_id:7})}),env);
    assert.equal(reply.status,200);
  }
  assert.equal(upstream.mock.callCount(),4);
});

test("form document relay validates paths and bounds upstream bytes", async (t) => {
  let response = () => new Response("hello");
  const upstream = t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(String(url), "https://api.telegram.org/file/bot123:fake_test-token/documents/file_1.txt");
    assert.equal(options.redirect, "manual");
    assert.equal(options.cache, "no-store");
    return response();
  });
  const path = "/downloadFormDocument?path=documents/file_1.txt";
  assert.equal((await worker.fetch(new Request(origin + path), env)).status, 401);
  for (const invalid of ["../file.txt", "documents/../file.txt", "documents/file.json", "https://example.com/file.txt"]) {
    assert.equal((await worker.fetch(request("/downloadFormDocument?path=" + encodeURIComponent(invalid)), env)).status, 400);
  }
  assert.equal(upstream.mock.callCount(), 0);
  const reply = await worker.fetch(request(path), env);
  assert.equal(reply.status, 200);
  assert.deepEqual(await reply.json(), {ok:true,result:"aGVsbG8="});
  response = () => new Response(new Uint8Array(8001));
  assert.equal((await worker.fetch(request(path), env)).status, 413);
  response = () => new Response(null, {status:302, headers:{Location:"https://example.com"}});
  assert.equal((await worker.fetch(request(path), env)).status, 502);
  assert.equal(upstream.mock.callCount(), 3);
});
