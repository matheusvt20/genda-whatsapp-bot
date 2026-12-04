import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { proto, useMultiFileAuthState } from "@whiskeysockets/baileys";
import { Boom } from "@hapi/boom";
import * as auth from "../src/session-auth.js";
import * as lifecycle from "../src/session-lifecycle.js";
import * as disconnect from "../src/session-disconnect.js";
import * as reconnect from "../src/reconnect-policy.js";
import * as phone from "../src/phone.js";
import { supabaseHeaders } from "../src/supabase-headers.js";
import * as diagnostics from "../src/connection-diagnostics.js";
import { createMessageDeliveryTracker } from "../src/message-delivery.js";
import * as messageContent from "../src/message-content.js";

// Exercise the real index.js handlers with a fake provider and HTTP transport.
// No production auth, WhatsApp traffic, database writes or server startup.
async function runtime(t, options = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "genda-runtime-"));
  const requests = [];
  const sockets = [];
  const local = path.join(directory, "baileys-sessions", "customer");
  const initial = await useMultiFileAuthState(local);
  initial.state.creds.registered = true;
  initial.state.creds.nextPreKeyId = 99;
  await initial.saveCreds();
  const routes = new Map();
  const middlewares=[];
  const app = { disable() {}, use(...args) { middlewares.push(args); }, get(route, ...handlers) { routes.set(route, handlers); }, post(route, ...handlers) { routes.set(route, handlers); } };
  const express = Object.assign(() => app, { json: () => () => {} });
  let source = await fs.readFile(new URL("../src/index.js", import.meta.url), "utf8");
  source = source.slice(source.indexOf("const originalConsoleInfo"));
  const startup = source.indexOf("void startServer().catch");
  source = source.slice(0, startup) + source.slice(source.indexOf("async function shutdown", startup));
  source += "\nglobalThis.runtime = { createSession, clearStoredSessionAuth, sessions, resetSessionReconnectState, restoreAllSessions, connectionJournal, reconnectTracker, shutdown, endSessionInternally, forwardWhatsAppMessage, observeLiveMessageHealth, decryptRecoveryState, effectiveSessionStatus, recoverStaleMessageListener };";
  const context = vm.createContext({
    ...auth, ...lifecycle, ...disconnect, ...reconnect, ...phone, ...diagnostics, ...messageContent, createMessageDeliveryTracker,
    monitorEventLoopDelay, supabaseHeaders,
    fs, path, randomUUID, Boom, express,
    createMediaStorage: () => ({}), DEFAULT_MEDIA_RETENTION_MS: 15 * 24 * 60 * 60 * 1000,
    proto, useMultiFileAuthState,
    makeCacheableSignalKeyStore: (keys) => keys,
    fetchLatestBaileysVersion: async () => ({ version: [2, 3000, 1043857760] }),
    makeWASocket: (socketOptions) => {
      const sock = { ev: new EventEmitter(), ws: new EventEmitter(), user: { id: "5511999999999@s.whatsapp.net" }, auth: socketOptions.auth };
      sock.end = () => sock.ev.emit("connection.update", { connection: "close", lastDisconnect: { error: new Boom("fixture socket ended", { statusCode: 428 }) } });
      sockets.push(sock);
      return sock;
    },
    fetch: async (url, init = {}) => {
      requests.push({ url: String(url), method: init.method || "GET", body: init.body });
      if (String(url).includes("status=in.(connected,waiting)") && options.restoreRows) {
        return Response.json(options.restoreRows);
      }
      if (String(url).includes("/whatsapp_messages?") && options.conversation) {
        return new Response(JSON.stringify([{ whatsapp_message_id: "original-provider-id", direction: "inbound", created_at: "2026-12-01T10:51:41Z" }]), { headers: { "content-type": "application/json" } });
      }
      if (String(url).includes("/whatsapp_conversations?") && options.conversation) {
        return new Response(JSON.stringify(options.conversation), { headers: { "content-type": "application/json" } });
      }
      if (String(url).includes("/storage/") && init.method === "GET") return new Response(null, { status: 404 });
      if (String(url).includes("/storage/") && init.method === "POST") await options.onUpload?.();
      return new Response(JSON.stringify(init.method === "POST" || init.method === "DELETE" ? {} : []), { headers: { "content-type": "application/json" } });
    },
    process: { env: { SUPABASE_URL: "https://fixture.invalid", SUPABASE_SERVICE_ROLE_KEY: "fixture", BOT_INTERNAL_TOKEN: "fixture", SESSION_DIR: directory, WHATSAPP_RECONNECT_BASE_DELAY_MS: "60000", WHATSAPP_RECONNECT_JITTER_MS: "0" }, once() {}, exit() {}, cpuUsage: process.cpuUsage, memoryUsage: process.memoryUsage, uptime: process.uptime },
    console: { info() {}, log() {}, warn() {}, error() {} },
    setTimeout, clearTimeout, setInterval, clearInterval, Buffer, URL, AbortSignal,
  });
  vm.runInContext(source, context, { filename: "src/index.js" });
  const api = context.runtime;
  t.after(async () => { await api.clearStoredSessionAuth("customer"); await api.connectionJournal.flush(); await fs.rm(directory, { recursive: true, force: true }); });
  const session = await api.createSession("customer");
  return { api, session, sockets, requests, local, routes, middlewares };
}

test("real reconnect handler retains local auth for the historical 401 conflict", async (t) => {
  const { session, sockets, requests, local } = await runtime(t);
  assert.equal(sockets[0].auth.creds.nextPreKeyId, 99);
  sockets[0].ev.emit("connection.update", { connection: "close", lastDisconnect: { error: new Boom("Stream Errored (conflict)", { statusCode: 401, data: { tag: "conflict", attrs: {} } }) } });
  await session.runLifecycle(() => {});
  assert.equal(session.status, "reconnecting");
  assert.equal(JSON.parse(await fs.readFile(path.join(local, "creds.json"))).nextPreKeyId, 99);
  assert.equal(requests.some((request) => request.method === "DELETE"), false);
  const status = requests.find((request) => request.method === "POST" && request.url.includes("/rpc/record_whatsapp_session_status"));
  assert.equal(JSON.parse(status.body).p_device_info.disconnect.stream_reason, "conflict");
});

test("real device_removed handler clears revoked auth and ignores subsequent credentials events", async (t) => {
  const { session, sockets, requests, local } = await runtime(t);
  sockets[0].ev.emit("connection.update", { connection: "close", lastDisconnect: { error: new Boom("Stream Errored (conflict)", { statusCode: 401, data: { tag: "conflict", attrs: { type: "device_removed" } } }) } });
  sockets[0].ev.emit("creds.update", {});
  await session.runLifecycle(() => {});
  assert.equal(session.status, "disconnected");
  assert.equal(session.authCleared, true);
  await assert.rejects(fs.access(path.join(local, "creds.json")));
  assert.equal(requests.some((request) => request.method === "POST" && request.url.includes("/storage/")), false);
  assert.equal(requests.some((request) => request.method === "DELETE"), true);
});

test("real open and close handlers remain ordered while a backup upload is slow", async (t) => {
  let release;
  let entered;
  const uploading = new Promise((resolve) => { entered = resolve; });
  const blocked = new Promise((resolve) => { release = resolve; });
  const { session, sockets, requests } = await runtime(t, { onUpload: async () => { entered(); await blocked; } });
  sockets[0].ev.emit("connection.update", { connection: "open" });
  await uploading;
  sockets[0].ev.emit("connection.update", { connection: "close", lastDisconnect: { error: new Boom("Connection Terminated", { statusCode: 428 }) } });
  release();
  await session.runLifecycle(() => {});
  assert.equal(session.status, "reconnecting");
  const updates = requests.filter((request) => request.method === "POST" && request.url.includes("/rpc/record_whatsapp_session_status")).map((request) => JSON.parse(request.body).p_status);
  assert.deepEqual(updates, ["connected", "waiting"]);
});

test("real auto-restore includes sessions interrupted during reconnection", async (t) => {
  const { api, requests } = await runtime(t);
  await api.restoreAllSessions();
  assert.ok(requests.some((request) => request.url.includes("status=in.(connected,waiting)")));
});

test("auto-restore records missing credentials against the secondary session, preserving the primary", async (t) => {
  const { api, requests } = await runtime(t, { restoreRows: [
    { user_id: "customer", session_key: "line-secondary" },
  ] });
  await api.restoreAllSessions();
  const writes = requests
    .filter((request) => request.url.includes("/rpc/record_whatsapp_session_status"))
    .map((request) => JSON.parse(request.body));
  assert.deepEqual(writes.map(({ p_session_key, p_status }) => [p_session_key, p_status]), [
    ["line-secondary", "disconnected"],
  ]);
});

test("real close handler correlates native transport evidence and retains auth", async (t) => {
  const { api, session, sockets, local } = await runtime(t);
  sockets[0].ws.emit("error", { code: "ECONNRESET", message: "private" });
  sockets[0].ws.emit("close", 1006, Buffer.from("private"));
  sockets[0].ev.emit("connection.update", { connection: "close", lastDisconnect: { error: new Boom("Connection Terminated", { statusCode: 428 }) } });
  await session.runLifecycle(() => {});
  await api.connectionJournal.flush();
  const records = await api.connectionJournal.read();
  const closed = records.find((event) => event.type === "session_closed");
  assert.equal(closed.details.cause, "transport_failure");
  assert.equal(closed.details.close_code, 1006);
  assert.equal(closed.details.network_code, "ECONNRESET");
  assert.equal(closed.details.auth_cleared, false);
  assert.equal(closed.details.should_reconnect, true);
  assert.equal(JSON.parse(await fs.readFile(path.join(local, "creds.json"))).registered, true);
  assert.equal(JSON.stringify(records).includes("private"), false);
});

test("real internal recovery records its own cause instead of attributing 428 to WhatsApp", async (t) => {
  const { api, session } = await runtime(t);
  api.endSessionInternally(session, "decrypt_recovery");
  await session.runLifecycle(() => {});
  await api.connectionJournal.flush();
  const closed = (await api.connectionJournal.read()).find((event) => event.type === "session_closed");
  assert.equal(closed.details.cause, "internal_action");
  assert.equal(closed.details.reason, "decrypt_recovery");
});

test("real repeated-drop policy delays reconnection without requesting a QR", async (t) => {
  const { api, session, sockets, local } = await runtime(t);
  for (let i = 0; i < 4; i++) api.reconnectTracker.closed("customer");
  sockets[0].ev.emit("connection.update", { connection: "close", lastDisconnect: { error: new Boom("Connection Terminated", { statusCode: 428 }) } });
  await session.runLifecycle(() => {});
  await api.connectionJournal.flush();
  const retry = (await api.connectionJournal.read()).find((event) => event.type === "reconnect_scheduled");
  assert.equal(retry.details.delay_ms, 120000);
  assert.equal(session.status, "reconnecting");
  assert.equal(JSON.parse(await fs.readFile(path.join(local, "creds.json"))).registered, true);
});

test("pairing restart does not count as instability and downtime survives socket replacement", async (t) => {
  const { api, session, sockets } = await runtime(t);
  sockets[0].ev.emit("connection.update", { connection: "close", lastDisconnect: { error: new Boom("Restart Required", { statusCode: 515 }) } });
  await session.runLifecycle(() => {});
  assert.equal(api.reconnectTracker.stats("customer").recent_closes, 0);
  api.resetSessionReconnectState("customer");
  const restored = await api.createSession("customer");
  sockets[1].ev.emit("connection.update", { connection: "open" });
  await restored.runLifecycle(() => {});
  await api.connectionJournal.flush();
  const reopened = (await api.connectionJournal.read()).find((event) => event.type === "session_connected");
  assert.ok(reopened.details.downtime_ms >= 0);
  assert.equal(reopened.details.state, "connected");
});

test("real deployment shutdown preserves restored auth and avoids a disconnected DB update", async (t) => {
  const { api, session, requests, local } = await runtime(t);
  await api.shutdown("SIGTERM");
  assert.equal(session.sock, null);
  assert.equal(requests.some((request) => request.method === "POST" && request.url.includes("/whatsapp_connections")), false);
  assert.equal(JSON.parse(await fs.readFile(path.join(local, "creds.json"))).registered, true);
  const records = await api.connectionJournal.read();
  assert.equal(records.at(-1).type, "process_shutdown");
  assert.equal(records.some((event) => event.type === "reconnect_scheduled"), false);
  assert.equal(records.find((event) => event.type === "session_closed").details.reason, "process_shutdown");
});

test("diagnostics route requires the internal token and rejects invalid filters", async (t) => {
  const { routes } = await runtime(t);
  const [authorize, handler] = routes.get("/api/diagnostics");
  let status = 200;
  let body;
  const res = { status(value) { status = value; return this; }, json(value) { body = value; } };
  authorize({ get() {} }, res, () => assert.fail("anonymous request authorized"));
  assert.equal(status, 401);
  let authorized = false;
  authorize({ get: (name) => name === "authorization" ? "Bearer fixture" : undefined }, res, () => { authorized = true; });
  assert.equal(authorized, true);
  for (const query of [{ sessionKey: "------------------------------------" }, { since: "invalid" }, { limit: "1001" }]) {
    await handler({ query }, res);
    assert.equal(status, 400);
  }
  status = 200;
  await handler({ query: {} }, res);
  assert.equal(body.ok, true);
  assert.ok(Array.isArray(body.events));
});

test("private API rejects credentials before processing its JSON body while a valid backend remains allowed",async(t)=>{
 const { middlewares }=await runtime(t);const gate=middlewares.find(([route])=>route==="/api")[1];
 let status=0,next=false;const response={status(value){status=value;return this;},json(){return this;}};
 gate({method:"POST",path:"/message/send",get:()=>undefined},response,()=>{next=true;});
 assert.equal(status,401);assert.equal(next,false);
 gate({method:"POST",path:"/message/send",get:()=>"Bearer fixture"},response,()=>{next=true;});assert.equal(next,true);
});

test("real inbound handler forwards late ad metadata for an existing ID without replaying ordinary duplicates", async t => {
  const {api,session,requests} = await runtime(t);
  const base = {key:{id:"ad-late",remoteJid:"5511888888888@s.whatsapp.net",fromMe:false},pushName:"Contato",messageTimestamp:Math.floor(Date.now()/1000)};
  assert.equal(await api.forwardWhatsAppMessage(session,{...base,message:{conversation:"Olá"}}),true);
  const enriched={...base,message:{extendedTextMessage:{text:"Olá",contextInfo:{externalAdReply:{sourceId:"ad-1",sourceType:"ad",title:"Anúncio"}}}}};
  assert.equal(await api.forwardWhatsAppMessage(session,enriched),true);
  assert.equal(await api.forwardWhatsAppMessage(session,enriched),false);
  const sent=requests.filter(r=>r.url.endsWith("/whatsapp-inbound-webhook"));
  assert.equal(sent.length,2);
  assert.equal(JSON.parse(sent[0].body).ad_context,undefined);
  assert.equal(JSON.parse(sent[1].body).ad_context.source_id,"ad-1");
});

test("only sustained decryption failure across distinct live direct chats warrants a soft reconnect", async (t) => {
  const { api, session } = await runtime(t);
  const now = Date.now();
  const observe = (id, peer, extra = {}) => api.observeLiveMessageHealth(session, {
    key: { id, remoteJid: peer }, messageTimestamp: now / 1000,
    messageStubType: proto.WebMessageInfo.StubType.CIPHERTEXT, messageStubParameters: ["Bad MAC"], ...extra,
  }, now);
  session.status = "connected";
  session.connectedAt = now - 180000;
  const first = "5511@s.whatsapp.net";
  const second = "5522@lid";
  for (let i = 0; i < 12; i++) {
    observe("repeat", first);
    observe(String(i), "group@g.us");
    observe(String(i), second, { messageTimestamp: (now - 3600000) / 1000 });
  }
  assert.equal(session.recentDecryptFailures.length, 1);
  for (let i = 0; i < 8; i++) observe(String(i), first);
  assert.equal(session.status, "connected");
  observe("ok", second, { message: { conversation: "ok" } });
  assert.equal(session.recentDecryptFailures.length, 0);
  for (let i = 0; i < 8; i++) observe(String(i), i % 2 ? first : second);
  assert.equal(session.status, "reconnecting");
  await session.runLifecycle(() => {});
});

test("persistent message errors after a soft retry preserve the socket for key recovery", async (t) => {
  const { api, session, requests } = await runtime(t);
  const now = Date.now();
  session.status = "connected";
  session.connectedAt = now - 180000;
  api.decryptRecoveryState.set(session.sessionKey, { softReconnects: 1, lastSoftReconnectAt: now - 180000 });
  for (let i = 0; i < 8; i++) {
    api.observeLiveMessageHealth(session, { key: { id: String(i), remoteJid: i % 2 ? "5511@lid" : "5522@lid" },
      messageTimestamp: now / 1000, messageStubType: proto.WebMessageInfo.StubType.CIPHERTEXT,
      messageStubParameters: ["No session record"] }, now);
  }
  assert.equal(session.status, "connected");
  assert.ok(session.sock);
  assert.equal(requests.some((request) => request.method === "DELETE"), false);
});


test("history recovery requires a live session and selects the conversation within its workspace", async (t) => {
  const { api, session, sockets, routes, requests } = await runtime(t, { conversation: [{ whatsapp_jid: "5511888888888@s.whatsapp.net" }] });
  const handler = routes.get("/api/session/history").at(-1);
  const sessionKey = "38ced940-4340-433d-bdf0-a0df77a78bba";
  const conversationId = "9d1afe1d-0414-45fd-84df-940e005fb758";
  let status, body;
  const res = { status(value) { status = value; return this; }, json(value) { body = value; return this; } };
  await handler({ body: { sessionKey: "bad", conversationId } }, res);
  assert.equal(status, 400);
  await handler({ body: { sessionKey, conversationId } }, res);
  assert.equal(status, 409);
  // Register the fixture under the validated workspace ID.
  api.sessions.set(sessionKey, session);
  t.after(() => api.sessions.delete(sessionKey));
  session.status = "connected";
  let request;
  sockets[0].fetchMessageHistory = async (...args) => { request = args; };
  await handler({ body: { sessionKey, conversationId } }, res);
  assert.equal(status, 202);
  assert.equal(body.requested, true);
  assert.equal(request[0], 50);
  assert.equal(request[1].remoteJid, "5511888888888@s.whatsapp.net");
  assert.equal(request[1].id, "original-provider-id");
  assert.equal(request[1].fromMe, false);
  assert.equal(request[2], Date.parse("2026-12-01T10:51:41Z"));
  assert.ok(requests.some(r => r.url.includes("user_id=eq." + sessionKey + "&id=eq." + conversationId)));
  assert.equal(requests.some(r => r.method === "DELETE"), false);
});

test("a stalled offline sync reconnects only the affected session and retains its pairing", async (t) => {
  const { api, session, sockets, local, requests } = await runtime(t);
  session.status = "connected";
  assert.equal(await api.recoverStaleMessageListener(session), false);
  const ws = sockets[0].ws;
  ws.emit("CB:ib,,offline_preview", { content: [{ tag: "offline_preview", attrs: { count: "104", message: "20", status: "84" } }] });
  ws.emit("CB:status", {});
  assert.equal(api.effectiveSessionStatus(session), "connected");
  ws.emit("CB:ib,,offline", {});
  assert.equal(await api.recoverStaleMessageListener(session), false);
  ws.emit("CB:ib,,offline_preview", { content: [{ tag: "offline_preview", attrs: { count: "104" } }] });
  session.offlineSyncStartedAt = Date.now() - 121_000;
  ws.emit("CB:message", {});
  assert.equal(await api.recoverStaleMessageListener(session), false);
  session.offlineSyncProgressAt = Date.now() - 121_000;
  assert.equal(api.effectiveSessionStatus(session), "reconnecting");
  assert.equal(await api.recoverStaleMessageListener(session), true);
  await session.runLifecycle(() => {});
  assert.equal(session.status, "reconnecting");
  assert.equal(JSON.parse(await fs.readFile(path.join(local, "creds.json"))).nextPreKeyId, 99);
  assert.equal(requests.some((request) => request.method === "DELETE"), false);

  session.status = "connected";
  session.messageListenerRecoveryInProgress = false;
  assert.equal(await api.recoverStaleMessageListener(session), false);
  assert.equal(api.effectiveSessionStatus(session), "reconnecting");
});
