// The checks of the shell that are the same on every platform.
import assert from "node:assert/strict";

/** `app` comes from app.mjs. */
export async function checkShell(app) {
  await app.wait("document.readyState === 'complete' && !!document.querySelector('#root')");
  const step = async (name, run) => {
    const start = Date.now();
    await run();
    console.log(`ok ${name} (${Date.now() - start} ms)`);
  };
  const invoke = "window.__TAURI_INTERNALS__.invoke";

  await step("the interface calls the core", async () => {
    const state = await app.run(`return ${invoke}("call", { name: "devices.state", args: {} })`);
    assert.match(state.status, /^open$/);
  });
  await step("an error has a code", async () => {
    const error = await app.run(`return ${invoke}("call", { name: "no.such", args: {} }).catch((error) => error)`);
    assert.equal(error.code, "unknownCommand");
  });
  await step("the core gets a file and its name", async () => {
    const error = await app.run(`
      const headers = { "x-file-name": encodeURIComponent("书 100%.epub") };
      // The same choice as in src/api.ts.
      const body = navigator.userAgent.includes("Android") ? { base64: btoa("A".repeat(30000)) } : new Uint8Array(300000).fill(65).buffer;
      return ${invoke}("import", body, { headers }).then(() => "imported", (error) => error)`);
    assert.ok(error.code && error.code !== "unknown", JSON.stringify(error));
  });
  await step("the scheme of the books answers", async () => {
    const url = `window.__TAURI_INTERNALS__.convertFileSrc("${"0".repeat(32)}/图 1.png", "paige")`;
    assert.equal(await app.run(`return (await fetch(${url})).status`), 404);
  });
  await step("the policy stops other servers, scripts and frames", async () => {
    const violations = await app.run(`
      const seen = [];
      document.addEventListener("securitypolicyviolation", (event) => seen.push(event.effectiveDirective));
      await fetch("https://example.com/").catch(() => 0);
      const script = document.createElement("script");
      script.textContent = "window.__evil = 1";
      document.head.append(script);
      await new Promise((resolve) => setTimeout(resolve, 300));
      script.remove();
      return [...seen, window.__evil ?? "safe"]`);
    assert.ok(violations.some((name) => name.startsWith("connect-src")), String(violations));
    assert.ok(violations.some((name) => name.startsWith("script-src")), String(violations));
    assert.equal(violations.at(-1), "safe");
  });
  await step("the reader can show book styles and an inner page", async () => {
    const result = await app.run(`
      const frame = document.createElement("iframe");
      frame.srcdoc = "<style>p { font-size: 33px }</style><p>text</p><script>parent.__evil = 1</script>";
      const loaded = new Promise((resolve) => frame.addEventListener("load", resolve));
      document.body.append(frame);
      await loaded;
      const size = getComputedStyle(frame.contentDocument.querySelector("p")).fontSize;
      frame.remove();
      return [size, window.__evil ?? "safe"]`);
    assert.deepEqual(result, ["33px", "safe"]);
  });
}

/** Counts the files that arrive. Call it after the files were opened, to prove that early files wait. */
export async function receiveFiles(app) {
  await app.evaluate(`(window.__files ??= [], window.addEventListener("paige:open-files", (event) => {
    for (const file of event.detail) file.text().then((text) => window.__files.push([file instanceof File, file.name, text]));
  }), 1)`);
}

/** The checkbox of a setting, as JavaScript for the page. The labels are the Chinese and the English one. */
const checkbox = (...labels) =>
  `([...document.querySelectorAll(".settings-check")].find((item) => ${JSON.stringify(labels)}.includes(item.textContent.trim()))?.querySelector("input"))`;
export const KEEP_RUNNING = checkbox("关闭窗口后继续运行", "Keep running after the window closes");
export const START_AT_LOGIN = checkbox("登录电脑后自动启动", "Start when you log in to this computer");

/** Clicks a link to another site. */
export const OPEN_LINK = `(() => { const link = document.createElement("a"); link.href = "https://example.com/"; link.target = "_blank"; document.body.append(link); link.click(); link.remove(); return 1 })()`;

/** Opens the log from the settings and shares it. A synthetic click on iOS counts as a tap, because WebKit runs the script for the app. */
export async function shareLog(app) {
  await app.click("设置", "Settings");
  await app.click("关于", "About");
  await app.click("查看日志", "View log");
  await app.wait(`!!document.querySelector(".log-lines li")`);
  const text = await app.evaluate(`document.querySelector(".log-lines").textContent`);
  assert.match(text, /devices\.state ok/);
  await app.click("分享日志", "Share log");
}
