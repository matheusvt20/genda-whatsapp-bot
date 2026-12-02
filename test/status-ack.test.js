import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { readFileSync } from "node:fs";
import { setImmediate as nextTurn } from "node:timers/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { makeOfflineNodeProcessor } from "../node_modules/@whiskeysockets/baileys/lib/Utils/offline-node-processor.js";
import { buildAckStanza } from "../node_modules/@whiskeysockets/baileys/lib/Utils/stanza-ack.js";

test("installed Baileys acknowledges Status, including queued frames, and continues after a failed ACK", async () => {
  const source = readFileSync(new URL("../node_modules/@whiskeysockets/baileys/lib/Socket/messages-recv.js", import.meta.url), "utf8");
  const sendAckStart = source.indexOf("    const sendMessageAck =");
  const sendAckEnd = source.indexOf("    const rejectCall =", sendAckStart);
  const receiveStart = source.indexOf("    const processNodeWithBuffer =");
  const receiveEnd = source.indexOf("    ev.on('call',", receiveStart);
  assert.ok(sendAckStart >= 0 && sendAckEnd > sendAckStart && receiveStart >= 0 && receiveEnd > receiveStart);

  const ws = Object.assign(new EventEmitter(), { isOpen: true });
  const events = new EventEmitter();
  const received = [];
  const errors = [];
  const noop = async () => {};
  runInNewContext(source.slice(sendAckStart, sendAckEnd) + source.slice(receiveStart, receiveEnd), {
    ws, setImmediate, makeOfflineNodeProcessor, buildAckStanza,
    ev: { buffer() {}, flush() {} },
    logger: { debug() {} },
    authState: { creds: { me: { id: "user@s.whatsapp.net" } } },
    sendNode: async (ack) => {
      if (ack.attrs.id === "bad-status") throw new Error("simulated transport failure");
      received.push([ack.tag, ack.attrs.class, ack.attrs.id, ack.attrs.type]);
    },
    handleMessage: async (node) => { received.push(["message", node.attrs.id]); events.emit("done"); },
    handleCall: noop, handleReceipt: noop, handleNotification: noop,
    onUnexpectedError: (_error, context) => errors.push(context),
    shouldIgnoreJid: () => false,
    S_WHATSAPP_NET: "s.whatsapp.net",
  });

  ws.emit("CB:status", { tag: "status", attrs: { from: "peer@s.whatsapp.net", type: "media", id: "live" } });
  await nextTurn();
  const done = once(events, "done");
  for (const id of ["queued", "bad-status"]) {
    ws.emit("CB:status", { tag: "status", attrs: { from: "peer@s.whatsapp.net", type: "media", id, offline: "1" } });
  }
  ws.emit("CB:message", { tag: "message", attrs: { from: "peer@s.whatsapp.net", id: "real-message", offline: "1" } });
  await done;

  assert.deepEqual(received, [
    ["ack", "status", "live", "media"],
    ["ack", "status", "queued", "media"],
    ["message", "real-message"],
  ]);
  assert.deepEqual(errors, ["processing offline status"]);
});
