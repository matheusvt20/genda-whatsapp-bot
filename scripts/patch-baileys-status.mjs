// Backport WhiskeySockets/Baileys#2883 to the locked rc14 distribution.
import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);
const lib = dirname(require.resolve("@whiskeysockets/baileys"));
const packageInfo = JSON.parse(await readFile(join(lib, "../package.json"), "utf8"));
if (packageInfo.version !== "7.0.0-rc14") {
  throw new Error("Review the Baileys Status ACK backport before changing the dependency version");
}

const filename = join(lib, "Socket/messages-recv.js");
let source = await readFile(filename, "utf8");
const listener = "    ws.on('CB:status', async (node) => {";
if (!source.includes(listener)) {
  const changes = [
    [
      "    const offlineNodeProcessor = makeOfflineNodeProcessor(new Map([",
      "    const handleStatus = async (node) => sendMessageAck(node);\n    const offlineNodeProcessor = makeOfflineNodeProcessor(new Map([",
    ],
    [
      "        ['notification', handleNotification]\n",
      "        ['notification', handleNotification],\n        ['status', handleStatus]\n",
    ],
    [
      "    ws.on('CB:ack,class:message', (node) => {",
      listener + "\n        await processNode('status', node, 'acking status stanza', handleStatus)\n            .catch(error => onUnexpectedError(error, 'acking status stanza'));\n    });\n    ws.on('CB:ack,class:message', (node) => {",
    ],
  ];
  for (const [anchor, replacement] of changes) {
    if (source.split(anchor).length !== 2) throw new Error("Baileys Status ACK backport does not match rc14");
    source = source.replace(anchor, replacement);
  }
  await writeFile(filename, source);
}
console.info("Baileys rc14 Status ACK backport installed");
