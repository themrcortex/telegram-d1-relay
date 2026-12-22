import assert from "node:assert/strict";
import { test } from "node:test";
import { randomBytes, webcrypto } from "node:crypto";
import { gzipSync } from "node:zlib";
import worker from "./worker.js";

globalThis.crypto ??= webcrypto;
const origin = "https://gateway.example";
const base = { BOT_TOKEN: "123:fake_test-token", PROXY_KEY: "test-secret" };
const hex = data => [...data].map(x => x.toString(16).padStart(2, "0")).join("");
const b64 = bytes => Buffer.from(bytes).toString("base64");

class D1 {
  constructor() {
    this.sessions = new Map();
    this.parts = new Map();
  }
  prepare(sql) {
    const db = this;
    const run = args => {
      if (sql.startsWith("INSERT INTO backup_transfer_sessions")) {
        const [id, owner_id, parts, bytes, plain_sha256, created_ms] = args;
        if (!db.sessions.has(id))
          db.sessions.set(id, { id, owner_id, parts, bytes, plain_sha256,
            status: "uploading", message_id: null, created_ms });
        return { meta: { changes: 1 } };
      }
      if (sql.startsWith("INSERT INTO backup_transfer_parts")) {
        const [id, part_no, ciphertext] = args;
        const key = id + ":" + part_no;
        if (!db.parts.has(key)) db.parts.set(key, { session_id: id, part_no, ciphertext });
        return { meta: { changes: 1 } };
      }
      if (sql.startsWith("UPDATE backup_transfer_sessions SET status='sending'")) {
        const row = db.sessions.get(args[0]);
        if (!row || row.status !== "uploading") return { meta: { changes: 0 } };
        row.status = "sending";
        return { meta: { changes: 1 } };
      }
      if (sql.startsWith("UPDATE backup_transfer_sessions SET status='sent'")) {
        const row = db.sessions.get(args[1]);
        if (!row || row.status !== "sending") return { meta: { changes: 0 } };
        row.status = "sent";
        row.message_id = args[0];
        return { meta: { changes: 1 } };
      }
      if (sql.startsWith("DELETE FROM backup_transfer_parts WHERE session_id=?")) {
        for (const [k,v] of db.parts) if (v.session_id === args[0]) db.parts.delete(k);
        return { meta: { changes: 1 } };
      }
      if (sql.startsWith("DELETE FROM backup_transfer_parts WHERE session_id IN")) {
        for (const [k,v] of db.parts) {
          const s = db.sessions.get(v.session_id);
          if (!s || s.created_ms < args[0] || s.status === "sent") db.parts.delete(k);
        }
        return { meta: { changes: 1 } };
      }
      if (sql.startsWith("DELETE FROM backup_transfer_sessions WHERE created_ms")) {
        for (const [k,s] of db.sessions) if (s.created_ms < args[0]) db.sessions.delete(k);
        return { meta: { changes: 1 } };
      }
      throw new Error("Unexpected D1 run: " + sql);
    };
    const first = args => {
      if (sql.startsWith("SELECT id FROM backup_transfer_sessions LIMIT")) return [...db.sessions.values()][0] || null;
      if (sql.startsWith("SELECT id,owner_id")) return db.sessions.get(args[0]) || null;
      if (sql.startsWith("SELECT ciphertext FROM backup_transfer_parts"))
        return db.parts.get(args[0] + ":" + args[1]) || null;
      if (sql.startsWith("SELECT COUNT(*) AS count"))
        return { count: [...db.parts.values()].filter(x => x.session_id === args[0]).length };
      throw new Error("Unexpected D1 first: " + sql);
    };
    const all = args => {
      if (sql.startsWith("SELECT part_no,ciphertext")) return {
        results: [...db.parts.values()].filter(x => x.session_id === args[0] &&
          x.part_no > args[1]).sort((a,b) => a.part_no - b.part_no).slice(0,100),
      };
      throw new Error("Unexpected D1 all: " + sql);
    };
    return {
      first: async () => first([]),
      bind: (...args) => ({
        run: async () => run(args),
        first: async () => first(args),
        all: async () => all(args),
      }),
    };
  }
}
function call(path, environment, payload, verb="POST") {
  return worker.fetch(new Request(origin + "/" + path, {
    method: verb,
    headers: { "X-Proxy-Key": "test-secret", ...(verb === "POST" ? { "Content-Type": "application/json" } : {}) },
    ...(verb === "POST" ? { body: JSON.stringify(payload) } : {}),
  }), environment);
}
const sessionId = "a".repeat(32);
async function material() {
  const plain = gzipSync(randomBytes(45000));
  const key = randomBytes(32);
  const nonce = randomBytes(12);
  const cryptoKey = await crypto.subtle.importKey("raw", key, "AES-GCM", false, ["encrypt"]);
  const encrypted = new Uint8Array(await crypto.subtle.encrypt({
    name: "AES-GCM", iv: nonce, additionalData: new TextEncoder().encode(sessionId),
  }, cryptoKey, plain));
  const sha = hex(new Uint8Array(await crypto.subtle.digest("SHA-256", plain)));
  return { plain, key, nonce, encrypted, sha, parts: Math.ceil(encrypted.length / 8192) };
}
test("backup staging requires auth, valid owner ID, and D1 schema", async () => {
  const db = new D1();
  const env = { ...base, WEBHOOK_INBOX: db };
  assert.equal((await worker.fetch(new Request(origin + "/backupCapabilities"), env)).status,401);
  assert.equal((await call("backupCapabilities", { ...base }, undefined, "GET")).status,503);
  assert.equal((await call("backupCapabilities", env, undefined, "GET")).status,200);
  assert.equal((await call("backupBegin", env, {
    id:sessionId,owner_id:"invalid",parts:1,bytes:20,plain_sha256:"0".repeat(64),
  })).status,400);
  assert.equal((await call("backupChunk", env, { id:sessionId,index:0,ciphertext:b64(randomBytes(500)) })).status,409);
});
test("encrypted multi-part transfer reassembles exactly one Telegram document; commit is idempotent", async (t) => {
  const db = new D1();
  const env = { ...base, WEBHOOK_INBOX: db };
  const { plain, key, nonce, encrypted, sha, parts } = await material();
  const begin = { id:sessionId,owner_id:"99",parts,bytes:encrypted.length,plain_sha256:sha };
  assert.equal((await call("backupBegin", env, begin)).status,200);
  assert.equal((await call("backupBegin", env, begin)).status,200);
  assert.equal((await call("backupCommit", env, {id:sessionId,key:b64(key),nonce:b64(nonce)})).status,409);
  for (let index=0; index<parts; index++) {
    const ciphertext=b64(encrypted.subarray(index*8192,(index+1)*8192));
    assert.equal((await call("backupChunk",env,{id:sessionId,index,ciphertext})).status,200);
    assert.equal((await call("backupChunk",env,{id:sessionId,index,ciphertext})).status,200);
  }
  assert.equal((await call("backupChunk",env,{id:sessionId,index:0,ciphertext:b64(randomBytes(8192))})).status,409);
  let uploaded=0;
  t.mock.method(globalThis, "fetch", async (target, options) => {
    uploaded++;
    assert.equal(target,"https://api.telegram.org/bot123:fake_test-token/sendDocument");
    assert.equal(options.headers?.get?.("X-Proxy-Key"),undefined);
    assert.equal(options.body.get("chat_id"),"99");
    const file=options.body.get("document");
    assert.ok(file.name.endsWith(".sqlite3.gz"));
    assert.deepEqual(Buffer.from(await file.arrayBuffer()),plain);
    assert.equal(options.redirect,"manual");
    return Response.json({ok:true,result:{message_id:1234}});
  });
  const result=await call("backupCommit",env,{id:sessionId,key:b64(key),nonce:b64(nonce)});
  assert.equal(result.status,200,await result.text().catch(()=>"<body read>"));
  assert.equal(uploaded,1);
  assert.equal(db.parts.size,0);
  assert.equal(db.sessions.get(sessionId).status,"sent");
  const receipt=await call("backupReceipt?id="+sessionId,env,undefined,"GET");
  assert.deepEqual((await receipt.json()).result,{status:"sent",message_id:1234});
  assert.equal((await call("backupCommit",env,{id:sessionId,key:b64(key),nonce:b64(nonce)})).status,200);
  assert.equal(uploaded,1);
});
test("bad AES key never sends a document and cannot replay a claimed transfer", async (t) => {
  const db=new D1();
  const env={...base,WEBHOOK_INBOX:db};
  const {encrypted,sha,parts,nonce}=await material();
  await call("backupBegin",env,{id:sessionId,owner_id:"99",parts,bytes:encrypted.length,plain_sha256:sha});
  for(let i=0;i<parts;i++)
    await call("backupChunk",env,{id:sessionId,index:i,ciphertext:b64(encrypted.subarray(i*8192,(i+1)*8192))});
  const upstream=t.mock.method(globalThis,"fetch",()=>{throw new Error("Must not be called");});
  const first=await call("backupCommit",env,{id:sessionId,key:b64(randomBytes(32)),nonce:b64(nonce)});
  assert.equal(first.status,504);
  assert.equal(db.sessions.get(sessionId).status,"sending");
  assert.equal((await call("backupCommit",env,{id:sessionId,key:b64(randomBytes(32)),nonce:b64(nonce)})).status,409);
  assert.equal(upstream.mock.callCount(),0);
});

test("large encrypted archive stays within D1 query budgets during commit", async (t) => {
  const db = new D1();
  const env = { ...base, WEBHOOK_INBOX: db };
  const plain = gzipSync(randomBytes(1_200_000));
  const key = randomBytes(32);
  const nonce = randomBytes(12);
  const cryptoKey = await crypto.subtle.importKey("raw", key, "AES-GCM", false, ["encrypt"]);
  const encrypted = new Uint8Array(await crypto.subtle.encrypt({
    name: "AES-GCM", iv: nonce, additionalData: new TextEncoder().encode(sessionId),
  }, cryptoKey, plain));
  const digest = hex(new Uint8Array(await crypto.subtle.digest("SHA-256", plain)));
  const parts = Math.ceil(encrypted.length / 8192);
  assert.ok(parts > 100);
  assert.equal((await call("backupBegin", env, { id:sessionId,owner_id:"99",parts,bytes:encrypted.length,plain_sha256:digest })).status,200);
  for(let i=0;i<parts;i++) assert.equal((await call("backupChunk",env,{id:sessionId,index:i,ciphertext:b64(encrypted.subarray(i*8192,(i+1)*8192))})).status,200);
  let upstream=0;
  t.mock.method(globalThis,"fetch",async (_, options) => {
    upstream++;
    assert.deepEqual(Buffer.from(await options.body.get("document").arrayBuffer()), plain);
    return Response.json({ok:true,result:{message_id:600}});
  });
  const result=await call("backupCommit",env,{id:sessionId,key:b64(key),nonce:b64(nonce)});
  const body = await result.text();
  assert.equal(result.status,200,body);
  assert.equal(upstream,1);
});
