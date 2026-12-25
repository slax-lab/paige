// The check of the key store of the system. The app started again after the sign-in.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

/**
 * `data` is the data directory of the app. `has(name)` tells if the key store has an entry, where a check can see this.
 * The server answers only with the token from the key store, so its answer proves that the app can read it.
 */
export async function checkSecrets(app, data, has) {
  const call = (name, args = {}) => app.run(`return window.__TAURI_INTERNALS__.invoke("call", ${JSON.stringify({ name, args })})`);
  const { accountId } = await call("account.state");
  const file = path.join(data, "accounts", accountId, "secrets.json");
  // A name without a value means that the key store has the value.
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { session: null });
  if (has) assert.ok(has(`${accountId}/session`), "the key store has the entry");
  // Without the token this is an error. The server knows no such device, and then the app has nothing to remove.
  await call("account.removeDevice", { deviceId: "0".repeat(accountId.length) });
  await call("account.signOut");
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), {});
  if (has) assert.ok(!has(`${accountId}/session`), "the entry is deleted");
  console.log("ok the key store keeps the session after a restart and deletes it at the sign-out");
}
