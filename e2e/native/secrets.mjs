// The check of the key store of the system: the app writes the secrets, starts again and reads them.
import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer } from "node:http";
import path from "node:path";

const KEY = "native-test-key";
const caller = (app) => (name, args = {}) =>
  app.run(`return window.__TAURI_INTERNALS__.invoke("call", ${JSON.stringify({ name, args })})`);

/** Saves the key of this device, and on a computer also the key of an AI service. `checkSecrets` needs the result. */
export async function saveSecrets(app, { computer = true } = {}) {
  const call = caller(app);
  // The first code makes the key of this device.
  await call("devices.showCode");
  await call("devices.hideCode");
  if (!computer) return;
  const keys = [];
  const service = createServer((request, response) => {
    keys.push(request.headers.authorization);
    request.resume().on("end", () => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(`data: ${JSON.stringify({ choices: [{ delta: { content: "ok" } }] })}\n\ndata: [DONE]\n\n`);
    });
  });
  await new Promise((resolve) => service.listen(0, "127.0.0.1", resolve));
  const source = { type: "openai", baseUrl: `http://127.0.0.1:${service.address().port}`, model: "m" };
  await call("ai.select", { source, key: KEY });
  return { keys, close: () => service.close() };
}

/** `data` is the data directory of the app. `has(name)` tells if the key store has an entry, where a check can see this. */
export async function checkSecrets(app, data, service, has = () => true) {
  const call = caller(app);
  const { libraryId } = await call("devices.state");
  const names = () => JSON.parse(fs.readFileSync(path.join(data, "accounts", libraryId, "secrets.json"), "utf8"));
  // A name without a value means that the key store has the value.
  assert.ok(Object.values(names()).every((value) => value === null), "no value is in the file");
  assert.equal(names().session, null);
  assert.ok(has(`${libraryId}/session`), "the key store has the key of this device");
  // Without a good answer of the key store this is an error.
  await call("devices.showCode");
  await call("devices.hideCode");
  if (service) {
    await call("ai.test");
    assert.equal(service.keys.at(-1), `Bearer ${KEY}`, "the service gets the key from the key store");
    const [{ id }] = (await call("ai.sources")).keys;
    assert.ok(has(`${libraryId}/${id}`), "the key store has the key of the service");
    await call("ai.deleteKey", { id });
    assert.deepEqual(names(), { session: null });
    if (has.length > 0) assert.ok(!has(`${libraryId}/${id}`), "the entry is deleted");
    service.close();
  }
  console.log("ok the key store keeps the secrets after a restart");
}
