#!/usr/bin/env node
// Signs the packages for computers and writes latest.json, the list that the app reads.
// Usage: node packaging/release.mjs <directory with the packages>. It puts the files for GitHub in dist-packages/release.
// The key is in TAURI_SIGNING_PRIVATE_KEY, or its file is in TAURI_SIGNING_PRIVATE_KEY_PATH. This script publishes nothing.
import { execFileSync } from "node:child_process";
import { createHash, createPublicKey, verify } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(import.meta.dirname, "..");
const json = (file) => JSON.parse(fs.readFileSync(path.join(root, file), "utf8"));

/** The packages that the app installs itself, with the names that the updater plugin looks for. */
export function packages(version) {
  const mac = `Paige_${version}_universal.app.tar.gz`;
  return {
    "darwin-aarch64": mac,
    "darwin-x86_64": mac,
    "windows-x86_64-nsis": `Paige_${version}_x64-setup.exe`,
    "linux-x86_64-deb": `Paige_${version}_amd64.deb`,
    "linux-x86_64-rpm": `Paige-${version}-1.x86_64.rpm`,
    "linux-x86_64-appimage": `Paige_${version}_amd64.AppImage`,
  };
}

/** Checks a minisign signature like the app does, so a wrong key stops the release and not the updates. */
export function isSigned(content, signature, publicKey, version) {
  const lines = (text) => Buffer.from(text, "base64").toString().split("\n");
  const key = Buffer.from(lines(publicKey)[1], "base64");
  const [, first, comment, second] = lines(signature);
  const sign = Buffer.from(first, "base64");
  // The prefix of an Ed25519 key in the format SPKI.
  const der = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), key.subarray(10)]);
  const ed25519 = createPublicKey({ key: der, format: "der", type: "spki" });
  const trusted = comment.replace("trusted comment: ", "");
  return (
    sign.subarray(2, 10).equals(key.subarray(2, 10)) &&
    verify(null, createHash("blake2b512").update(content).digest(), ed25519, sign.subarray(10)) &&
    verify(null, Buffer.concat([sign.subarray(10), Buffer.from(trusted)]), ed25519, Buffer.from(second, "base64")) &&
    trusted.split("\t").includes(`version:${version}`)
  );
}

function release(from) {
  const { version } = json("package.json");
  const { endpoints, pubkey } = json("src-tauri/tauri.conf.json").plugins.updater;
  const address = endpoints[0].replace("latest/download/latest.json", `download/v${version}`);
  const out = path.join(root, "dist-packages/release");
  const found = new Map(
    fs
      .readdirSync(from, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => [entry.name, path.join(entry.parentPath, entry.name)]),
  );
  const targets = packages(version);
  // People use the disk image for the first installation on macOS. They install and update paige-host themselves.
  const names = new Set([...Object.values(targets), `Paige_${version}_universal.dmg`, `paige-host_${version}_linux_x86_64.tar.gz`]);
  const missing = [...names].filter((name) => !found.has(name));
  if (missing.length > 0) throw new Error(`These packages are missing: ${missing.join(", ")}`);

  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });
  for (const name of names) fs.copyFileSync(found.get(name), path.join(out, name));

  const signatures = new Map();
  for (const name of new Set(Object.values(targets))) {
    const file = path.join(out, name);
    const tauri = path.join(root, "node_modules/@tauri-apps/cli/tauri.js");
    const env = { TAURI_SIGNING_PRIVATE_KEY_PASSWORD: "", ...process.env };
    execFileSync(process.execPath, [tauri, "signer", "sign", "--app-version", version, file], { env, stdio: ["ignore", "ignore", "inherit"] });
    const signature = fs.readFileSync(`${file}.sig`, "utf8").trim();
    fs.rmSync(`${file}.sig`);
    if (!isSigned(fs.readFileSync(file), signature, pubkey, version)) throw new Error(`${name}: the key does not match the key of the app`);
    signatures.set(name, signature);
  }
  const platforms = Object.fromEntries(
    Object.entries(targets).map(([target, name]) => [target, { signature: signatures.get(name), url: `${address}/${name}` }]),
  );
  const list = { version, pub_date: new Date().toISOString(), platforms };
  fs.writeFileSync(path.join(out, "latest.json"), `${JSON.stringify(list, null, 2)}\n`);
  console.log(fs.readdirSync(out).join("\n"));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (!process.argv[2]) throw new Error("Usage: node packaging/release.mjs <directory with the packages>");
  release(process.argv[2]);
}
