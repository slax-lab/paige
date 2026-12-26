import assert from "node:assert/strict";
import { test } from "node:test";
import { isSigned, packages } from "./release.mjs";

// A key made only for this test signed these bytes with `tauri signer sign --app-version 2.0.0`.
const KEY = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDFDQjlFRTAzOTVCMDkyOUUKUldTZWtyQ1ZBKzY1SERFYlYyaUpTeUJmZmxvZFNGMHVLK3lJcDQ5R0g4UE16WVpmeUdQVHNYZmYK";
const SIGNATURE = "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVTZWtyQ1ZBKzY1SEtLUmFyazUvTlEzYzc3Q2VLczJtbEhDb0xNVG1FV3RrSU5OUWJyYTlpeEhrV1ZXemhYc2dNL2U3VzJkSWFlMzlNdFQyMWVYSGFXa3doNFgxdEo3K3dVPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk4MjU1MzEzCWZpbGU6ZmlsZQl2ZXJzaW9uOjIuMC4wCnFLSGNpbC9HTGNkMXEvK0FQVWN0MG9DVzY4OURHdStWVEdyaTNxVU9qQitWMzhGVWVTcm9XZ2lOczR5cURmcjFGTWt1Z0gzY2VVd0J0c0ppVmdwRENBPT0K";
const CONTENT = Buffer.from("synthetic package");

test("a signature belongs to one key, one content and one version", () => {
  assert.equal(isSigned(CONTENT, SIGNATURE, KEY, "2.0.0"), true);
  assert.equal(isSigned(CONTENT, SIGNATURE, KEY, "2.0.1"), false);
  assert.equal(isSigned(Buffer.from("changed package"), SIGNATURE, KEY, "2.0.0"), false);
  const lines = Buffer.from(KEY, "base64").toString().split("\n");
  const other = Buffer.from(lines[1], "base64");
  other[20] ^= 1;
  const otherKey = Buffer.from([lines[0], other.toString("base64"), ""].join("\n")).toString("base64");
  assert.equal(isSigned(CONTENT, SIGNATURE, otherKey, "2.0.0"), false);
});

test("both kinds of Mac get the same package", () => {
  const names = packages("1.2.3");
  assert.equal(names["darwin-aarch64"], "Paige_1.2.3_universal.app.tar.gz");
  assert.equal(names["darwin-x86_64"], names["darwin-aarch64"]);
  assert.equal(names["linux-x86_64-rpm"], "Paige-1.2.3-1.x86_64.rpm");
});
