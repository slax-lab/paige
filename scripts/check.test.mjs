import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const script = path.join(import.meta.dirname, "check.mjs");
const header = "---\nname: demo\ndescription: Demo skill.\n---\n";
const valid = {
  "AGENTS.md": "[demo](.agents/skills/demo/SKILL.md)\n",
  "CLAUDE.md": "[rules](AGENTS.md)\n",
  ".github/copilot-instructions.md": "[rules](../AGENTS.md)\n",
  ".agents/skills/demo/SKILL.md": `${header}Body.\n`,
  ".claude/skills/demo/SKILL.md": `${header}[body](../../../.agents/skills/demo/SKILL.md)\n`,
};

function check(t, changes = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "paige-check-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd: root });
  for (const [file, text] of Object.entries({ ...valid, ...changes })) {
    if (text === null) continue;
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
  // Bypass the developer's global ignore file, which can hide CLAUDE.md.
  execFileSync("git", ["add", "-f", "."], { cwd: root });
  return spawnSync(process.execPath, [script, root], { encoding: "utf8" });
}

test("accepts a valid repository", (t) => {
  const result = check(t, { ".env.example": "KEY=\n", "README.md": "[web](https://example.com) [here](#a) [rules](AGENTS.md#b)\n" });
  assert.equal(result.status, 0, result.stderr);
});

const failures = {
  "a broken link": [{ "README.md": "[gone](gone.md)\n" }, /README\.md: broken link to gone\.md/],
  "a link outside the repository": [{ "README.md": "[out](../out.md)\n" }, /broken link to \.\.\/out\.md/],
  "a missing entry file": [{ "CLAUDE.md": null }, /CLAUDE\.md: file is missing/],
  "an entry that does not link to AGENTS.md": [{ "CLAUDE.md": "Rules.\n" }, /CLAUDE\.md: must link to AGENTS\.md/],
  "a skill that AGENTS.md does not list": [{ "AGENTS.md": "Rules.\n" }, /AGENTS\.md: must link to \.agents/],
  "a skill without a Claude entry": [{ ".claude/skills/demo/SKILL.md": null }, /\.claude\/skills\/demo\/SKILL\.md: file is missing/],
  "a skill with a different name": [{ ".agents/skills/demo/SKILL.md": header.replace("demo", "other") }, /name must be demo/],
  "a Claude entry with a different header": [{ ".claude/skills/demo/SKILL.md": `${header.replace("Demo", "Old")}[body](../../../.agents/skills/demo/SKILL.md)\n` }, /header must match/],
  "a secret file": [{ "app/.env.local": "KEY=1\n" }, /app\/\.env\.local: secret files/],
  "a private key": [{ "certs/dev.pem": "x\n" }, /certs\/dev\.pem: secret files/],
};
for (const [name, [changes, message]] of Object.entries(failures)) {
  test(`rejects ${name}`, (t) => {
    const result = check(t, changes);
    assert.equal(result.status, 1);
    assert.match(result.stderr, message);
  });
}
