import type { Page, Route } from "@playwright/test";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "./device";
import { connect, test as withPeers } from "./devices";
import { openSettings } from "./settings";

async function back(page: Page) {
  await page.evaluate(() => window.dispatchEvent(new Event("paige:back", { cancelable: true })));
}

async function choose(page: Page, name: string) {
  await page.getByRole("button", { name: /^服务商 / }).click();
  await page.getByRole("menuitemradio", { name, exact: true }).click();
  await expect(page.getByRole("button", { name: "服务商 " + name })).toBeEnabled();
}

test("the microphone needs both the switch and the selected provider's key", async ({ page, device }) => {
  const here = await device({ testLibrary: true, phone: true });
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto(here.url);
  const learn = page.getByRole("button", { name: "学习" });
  const mic = page.getByRole("button", { name: "语音输入" });
  const enable = page.getByRole("checkbox", { name: "启用语音识别" });
  await openSettings(page, "语音识别");
  await expect(enable).not.toBeChecked();
  await expect(page.getByRole("button", { name: "保存密钥" })).toHaveCount(0);
  await page.getByLabel("ElevenLabs API 密钥").fill("example-key");
  await page.getByRole("button", { name: "保存密钥" }).click();
  await expect(page.getByText("已保存", { exact: true })).toBeVisible();
  await expect(page.getByLabel("ElevenLabs API 密钥")).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await learn.click();
  await expect(page.getByLabel("想问什么")).toBeVisible();
  await expect(mic).toHaveCount(0);
  await openSettings(page, "语音识别");
  await enable.click();
  await expect(enable).toBeChecked();
  await expect(enable).toBeEnabled();
  await learn.click();
  await expect(mic).toBeVisible();
  await openSettings(page, "语音识别");
  await choose(page, "Soniox");
  await expect(page.getByLabel("Soniox API 密钥")).toHaveValue("");
  await learn.click();
  await expect(mic).toHaveCount(0);
  await openSettings(page, "语音识别");
  await choose(page, "ElevenLabs");
  await page.getByRole("button", { name: "管理密钥" }).click();
  await page.getByRole("button", { name: "删除密钥" }).click();
  await page.getByRole("button", { name: "确定删除" }).click();
  await expect(page.getByLabel("ElevenLabs API 密钥")).toHaveValue("");
  await learn.click();
  await expect(mic).toHaveCount(0);
});

test("the provider dropdown asks only for the selected service's credentials", async ({ page, device }) => {
  const here = await device({ testLibrary: true, phone: true });
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto(here.url);
  await openSettings(page, "语音识别");
  const provider = page.getByRole("button", { name: /^服务商 / });
  const save = page.getByRole("button", { name: "保存密钥" });
  await expect(provider).toBeVisible();
  await provider.click();
  const options = page.getByRole("menuitemradio");
  await expect(options).toHaveText(["ElevenLabs", "Soniox", "豆包语音", "阿里云百炼", "腾讯云", "科大讯飞"]);
  await expect(options.first()).toHaveAttribute("aria-checked", "true");
  await page.keyboard.press("ArrowDown");
  await expect(options.nth(1)).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(provider).toBeFocused();
  await expect(provider).toHaveText("ElevenLabs");
  await page.getByRole("checkbox", { name: "启用语音识别" }).click();
  await expect(provider).toBeEnabled();
  for (const [name, app, access, secret] of [
    ["豆包语音", "", "", "豆包语音 API 密钥"],
    ["阿里云百炼", "", "", "阿里云百炼 API 密钥"],
    ["腾讯云", "AppID", "SecretId", "SecretKey"],
    ["科大讯飞", "appId", "accessKeyId", "accessKeySecret"],
  ]) {
    await choose(page, name);
    const key = page.getByLabel(secret, { exact: true });
    await expect(key).toHaveValue("");
    await key.fill("example-secret");
    if (app) {
      await expect(save).toBeDisabled();
      await page.getByLabel(app, { exact: true }).fill("123456");
      await expect(save).toBeDisabled();
      await page.getByLabel(access, { exact: true }).fill("demoId");
    }
    await save.click();
    await expect(page.getByText("已保存", { exact: true })).toBeVisible();
    await expect(key).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.getByRole("button", { name: "学习" }).click();
    await expect(page.getByRole("button", { name: "语音输入" })).toBeVisible();
    await openSettings(page, "语音识别");
    await expect(provider).toHaveText(name);
  }
  const manage = page.getByRole("button", { name: "管理密钥" });
  await manage.click();
  const secret = page.getByLabel("accessKeySecret");
  // The form moves the focus one frame later. A faster `fill` would write into the first field.
  const first = page.getByLabel("appId", { exact: true });
  await expect(first).toBeFocused();
  await secret.fill("do-not-transfer");
  await provider.click();
  await page.keyboard.press("Escape");
  await expect(secret).toHaveValue("do-not-transfer");
  await provider.click();
  await back(page);
  await expect(options).toHaveCount(0);
  await expect(secret).toHaveValue("do-not-transfer");
  await back(page);
  await expect(manage).toBeVisible();
  await manage.click();
  await expect(first).toBeFocused();
  await expect(secret).toHaveValue("");
  await secret.fill("do-not-transfer");
  await choose(page, "ElevenLabs");
  await expect(page.getByLabel("ElevenLabs API 密钥")).toHaveValue("");
  await page.getByRole("button", { name: "学习" }).click();
  await expect(page.getByLabel("想问什么")).toBeVisible();
  await expect(page.getByRole("button", { name: "语音输入" })).toHaveCount(0);
});

test("a provider switch uses the saved settings even if another read fails", async ({ page, device }) => {
  const here = await device({ testLibrary: true, phone: true });
  await here.call("ai.setVoice", { enabled: true, provider: "elevenlabs", key: "example-key" });
  await page.goto(here.url);
  await openSettings(page, "语音识别");
  await expect(page.getByRole("button", { name: "管理密钥" })).toBeVisible();
  await page.route("**/call/ai.voice", (route) => route.abort());
  await choose(page, "Soniox");
  await page.getByLabel("Soniox API 密钥").fill("new-example");
  await page.getByRole("button", { name: "保存密钥" }).click();
  await expect(page.getByRole("button", { name: "管理密钥" })).toBeVisible();
  expect(await here.call("ai.voice")).toEqual({ enabled: true, provider: "soniox", hasKey: true, shared: true, chosen: true });
});

test("a delayed switch cannot transfer a key from a reopened form", async ({ page, device }) => {
  const here = await device({ testLibrary: true, phone: true });
  await page.setViewportSize({ width: 390, height: 820 });
  await page.goto(here.url);
  await openSettings(page, "语音识别");
  let switchRequest: Route | undefined;
  await page.route("**/call/ai.setVoice", (route) => { switchRequest = route; });
  await page.getByRole("button", { name: "服务商 ElevenLabs" }).click();
  await page.getByRole("menuitemradio", { name: "Soniox" }).click();
  await expect.poll(() => !!switchRequest).toBe(true);
  await back(page);
  await openSettings(page, "语音识别");
  const key = page.getByLabel("ElevenLabs API 密钥");
  await key.fill("eleven-example");
  await expect(key).toHaveValue("eleven-example");
  await switchRequest!.continue();
  await expect(page.getByLabel("Soniox API 密钥")).toHaveValue("");
  await expect(page.getByRole("button", { name: "保存密钥" })).toHaveCount(0);
});

test("a saved key stays private during edits and failed saves", async ({ page, device }) => {
  const here = await device({ testLibrary: true, phone: true });
  await here.call("ai.setVoice", { provider: "elevenlabs", enabled: true, key: "first-example" });
  await page.goto(here.url);
  await openSettings(page, "语音识别");
  const manage = page.getByRole("button", { name: "管理密钥" });
  const key = page.getByLabel("ElevenLabs API 密钥");
  await manage.click();
  await expect(key).toHaveValue("");
  await key.fill("second-example");
  await page.getByRole("button", { name: "取消" }).click();
  await expect(key).toHaveCount(0);
  await manage.click();
  await expect(key).toHaveValue("");
  await key.fill("bad value");
  await page.getByRole("button", { name: "保存密钥" }).click();
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(key).toHaveValue("bad value");
  expect(await here.call("ai.voice")).toMatchObject({ hasKey: true });
  await key.fill("replacement");
  await key.press("Enter");
  await expect(manage).toBeVisible();
  await manage.click();
  await page.getByRole("button", { name: "删除密钥" }).click();
  await key.focus();
  await expect(page.getByRole("button", { name: "确定删除" })).toHaveCount(0);
  await key.press("Escape");
  await expect(manage).toBeVisible();
  expect(await here.call("ai.voice")).toMatchObject({ hasKey: true });
});

test("a late frame does not move the focus while the user types a key", async ({ page, device }) => {
  const here = await device({ testLibrary: true, phone: true });
  const saved = { provider: "iflytek", enabled: true, appId: "123456", accessId: "demoId", key: "example-secret" };
  await here.call("ai.setVoice", saved);
  await page.goto(here.url);
  await openSettings(page, "语音识别");
  // A busy device draws the next frame late. The test decides when it comes.
  await page.evaluate(() => {
    const late: FrameRequestCallback[] = [];
    window.requestAnimationFrame = (run) => late.push(run);
    Object.assign(window, { drawLate: () => late.splice(0).forEach((run) => run(performance.now())) });
  });
  await page.getByRole("button", { name: "管理密钥" }).click();
  await expect(page.getByLabel("appId")).toBeFocused();
  const secret = page.getByLabel("accessKeySecret");
  await secret.click();
  await page.keyboard.type("do-not-");
  await page.evaluate(() => (window as unknown as { drawLate: () => void }).drawLate());
  await page.keyboard.type("transfer");
  await expect(secret).toHaveValue("do-not-transfer");
  // This field shows its text.
  await expect(page.getByLabel("appId")).toHaveValue("");
});

async function microphone(page: Page) {
  await page.addInitScript(() => {
    // Exercise the real audio worklet without a hardware microphone.
    const tracks: MediaStreamTrack[] = [];
    Object.assign(window, { tracks });
    Object.defineProperty(navigator, "mediaDevices", { value: {
      getUserMedia: async () => {
        // The Android permission dialog can hide the web view before it grants access.
        await Promise.resolve();
        Object.defineProperty(document, "hidden", { configurable: true, value: true });
        document.dispatchEvent(new Event("visibilitychange"));
        Reflect.deleteProperty(document, "hidden");
        document.dispatchEvent(new Event("visibilitychange"));
        const context = new AudioContext({ sampleRate: 16000 });
        const tone = context.createOscillator();
        const target = context.createMediaStreamDestination();
        tone.connect(target);
        tone.start();
        await context.resume();
        tracks.push(target.stream.getAudioTracks()[0]);
        return target.stream;
      },
    } });
  });
}

test("an empty draft opens the microphone and Back cancels the recording", async ({ page, device }) => {
  const here = await device({ testLibrary: true, phone: true });
  await here.call("ai.setVoice", { provider: "doubao", enabled: true, key: "example-key" });
  await page.setViewportSize({ width: 320, height: 640 });
  await microphone(page);
  await page.route("**/call/ai.startVoice", (route) => route.fulfill({ json: "local-stream" }));
  await page.route("**/call/ai.voiceChunk", (route) => route.fulfill({ json: "一段语音" }));
  await page.route("**/call/ai.cancelVoice", (route) => route.fulfill({ body: "null", contentType: "application/json" }));
  await page.goto(here.url);
  await page.getByRole("button", { name: "学习" }).click();
  const mic = page.getByRole("button", { name: "语音输入" });
  const send = page.locator(".learn-composer button[type=submit]");
  await expect(mic).toBeVisible();
  await expect(send).toHaveCount(0);
  await mic.click();
  await page.getByRole("button", { name: "开始录音" }).click();
  await expect(page.getByRole("timer")).toBeVisible();
  await expect(page.getByText("一段语音")).toBeVisible();
  await expect(page.locator(".learn-voice-meter path").last()).toHaveAttribute("d", / 2v28$/);
  await back(page);
  await expect(mic).toBeVisible();
  await expect(page.getByLabel("想问什么")).toHaveValue("");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await mic.click();
  await expect(page.getByText("正在录音")).toBeVisible();
  await expect(page.getByText("一段语音")).toBeVisible();
  await expect(page.locator(".learn-voice-meter svg")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(mic).toBeVisible();
  await expect(page.getByLabel("想问什么")).toHaveValue("");
  expect(await here.call("ai.questions")).toEqual([]);
});

test("a dialog over the feed stops recording and keeps the draft", async ({ page, device }) => {
  const here = await device({ testLibrary: true, phone: true });
  await here.call("ai.ask", { question: "这座桥有多长？" });
  await here.call("ai.setVoice", { provider: "doubao", enabled: true, key: "example-key" });
  await microphone(page);
  let cancelled = 0;
  await page.route("**/call/ai.startVoice", (route) => route.fulfill({ json: "local-stream" }));
  let last: Route | undefined;
  await page.route("**/call/ai.voiceChunk", (route) => {
    if (route.request().postDataJSON().last) last = route;
    else return route.fulfill({ json: "一段语音" });
  });
  await page.route("**/call/ai.cancelVoice", (route) => {
    cancelled++;
    return route.fulfill({ body: "null", contentType: "application/json" });
  });
  await page.goto(here.url);
  await page.getByRole("button", { name: "学习" }).click();
  const input = page.getByLabel("想问什么");
  await expect(page.getByRole("button", { name: "语音输入" })).toBeVisible();
  await input.click();
  await input.fill("保留这段文字");
  await expect(input).toHaveValue("保留这段文字");
  for (const [i, name] of ["聊聊", "阅读记录"].entries()) {
    await page.getByRole("button", { name: "语音输入" }).click();
    if (!i) await page.getByRole("button", { name: "开始录音" }).click();
    await expect(page.getByText("一段语音")).toBeVisible();
    await page.getByRole("button", { name, exact: true }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await expect.poll(() => page.evaluate(() =>
      (window as unknown as { tracks: MediaStreamTrack[] }).tracks.at(-1)?.readyState
    )).toBe("ended");
    await expect.poll(() => cancelled).toBe(i + 1);
    await back(page);
    await expect(input).toHaveValue("保留这段文字");
    await expect(page.getByRole("timer")).toHaveCount(0);
  }
  // The last frame has left the microphone. The result belongs to this draft.
  await page.getByRole("button", { name: "语音输入" }).click();
  await expect(page.getByText("一段语音")).toBeVisible();
  await input.click();
  await input.fill("修改后的草稿");
  await expect(input).toHaveValue("修改后的草稿");
  await page.getByRole("button", { name: "结束录音" }).click();
  await expect.poll(() => !!last).toBe(true);
  const talk = page.getByRole("button", { name: "聊聊", exact: true });
  await talk.click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await last!.fulfill({ json: "识别结果" });
  await back(page);
  const insert = page.getByRole("button", { name: "插入文字" });
  await expect(insert).toBeVisible();
  // Escape belongs to the dialog while the feed has a transcript for review.
  await talk.click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(insert).toBeVisible();
  await expect(input).toHaveValue("修改后的草稿");
  expect(await here.call("ai.questions")).toHaveLength(1);
});

for (const provider of ["elevenlabs", "soniox", "doubao", "aliyun", "tencent", "iflytek"]) {
  test(`${provider} transcribes synthetic audio and protects edits`, async ({ page, device }) => {
    const here = await device({ testLibrary: true });
    const ids = ["tencent", "iflytek"].includes(provider) ? { appId: "123456", accessId: "demoId" } : {};
    await here.call("ai.setVoice", { enabled: true, provider, key: "example-key", ...ids });
    const native = provider !== "elevenlabs" && provider !== "soniox";
    let rejectKey = false;
    let cancelled = 0;
    if (native) {
      await page.route("**/call/ai.startVoice", (route) => {
        expect(route.request().postDataJSON()).toEqual({ provider });
        return route.fulfill({ json: "local-stream" });
      });
      await page.route("**/call/ai.voiceChunk", (route) => {
        const { audio, last, id } = route.request().postDataJSON();
        expect(id).toBe("local-stream");
        const bytes = Buffer.from(audio, "base64");
        expect(bytes.length).toBeGreaterThan(0);
        if (!last) expect(bytes.length).toBe(provider === "iflytek" ? 1280 : provider === "aliyun" ? 3200 : 6400);
        return rejectKey
          ? route.fulfill({ status: 400, json: { code: "badKey", message: "rejected" } })
          : route.fulfill({ json: last ? "agency" : "agen" });
      });
      await page.route("**/call/ai.cancelVoice", (route) => {
        expect(route.request().postDataJSON()).toEqual({ id: "local-stream" });
        cancelled++;
        return route.fulfill({ body: "null", contentType: "application/json" });
      });
    }
    await page.route("**/call/ai.voiceToken", (route) => {
      expect(native).toBe(false);
      expect(route.request().postDataJSON()).toEqual({ provider });
      return rejectKey
        ? route.fulfill({ status: 400, json: { code: "badKey", message: "rejected" } })
        : route.fulfill({ json: "temporary" });
    });
    await microphone(page);
    const stopped = () => page.evaluate(() =>
      (window as unknown as { tracks: MediaStreamTrack[] }).tracks.map((track) => track.readyState)
    );
    let started = false;
    await page.routeWebSocket(/wss:.*(elevenlabs|soniox)/, (ws) => {
      const soniox = provider === "soniox";
      expect(ws.url()).toContain(provider);
      if (!soniox) expect(ws.url()).toContain("token=temporary");
      ws.onMessage((data) => {
        if (soniox && typeof data === "string" && data) {
          expect(JSON.parse(data)).toMatchObject({ api_key: "temporary", model: "stt-rt-v6" });
          started = true;
          return;
        }
        const final = soniox ? data === "" : JSON.parse(String(data)).commit;
        if (soniox) expect(started).toBe(true);
        else expect(JSON.parse(String(data)).audio_base_64).toBeTruthy();
        const text = final ? "agency" : "agen";
        ws.send(JSON.stringify(soniox ? { tokens: [{ text, is_final: final }], finished: final } :
          { message_type: final ? "committed_transcript" : "partial_transcript", text }));
      });
    });
    await page.goto(here.url);
    await page.getByRole("button", { name: "学习" }).click();
    const mic = page.getByRole("button", { name: "语音输入" });
    const input = page.getByLabel("想问什么");
    await input.fill("说说？");
    await input.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(2, 2));
    await mic.click();
    await page.getByRole("button", { name: "开始录音" }).click();
    await expect(page.getByText("agen", { exact: true })).toBeVisible();
    await expect(input).toHaveValue("说说？");
    await expect(page.getByRole("timer")).toHaveText(/^0:\d\d$/);
    await expect(page.locator(".learn-composer button[type=submit]")).toBeHidden();
    await page.getByRole("button", { name: "结束录音" }).click();
    await expect(input).toHaveValue("说说agency？");
    await expect(page.getByRole("timer")).toHaveCount(0);
    await mic.click();
    await expect(page.getByText("agen", { exact: true })).toBeVisible();
    await input.fill("改过的草稿");
    await input.press("Enter");
    await page.getByRole("button", { name: "结束录音" }).click();
    await expect(page.getByRole("button", { name: "插入文字" })).toBeVisible();
    await page.getByRole("button", { name: "取消" }).click();
    await expect(input).toHaveValue("改过的草稿");
    await mic.click();
    await expect(page.getByText("agen", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "取消" }).click();
    await expect(input).toHaveValue("改过的草稿");
    await expect.poll(stopped).toEqual(Array(3).fill("ended"));
    rejectKey = true;
    await mic.click();
    await expect(page.getByRole("alert")).toContainText("API 密钥");
    await expect.poll(stopped).toEqual(Array(4).fill("ended"));
    await expect(input).toHaveValue("改过的草稿");
    rejectKey = false;
    await mic.click();
    await expect(page.getByText("agen", { exact: true })).toBeVisible();
    await page.getByRole("navigation").getByRole("button", { name: "设置" }).click();
    await expect.poll(stopped).toEqual(Array(5).fill("ended"));
    if (native) await expect.poll(() => cancelled).toBe(3);
    expect(await here.call("ai.questions")).toEqual([]);
  });
}

test("the reader keeps its draft if consent or microphone access is denied", async ({ page, device }) => {
  const here = await device({ testLibrary: true, firstRun: true, packs: "tests/fixtures/packs" });
  await here.call("ai.setVoice", { enabled: true, provider: "elevenlabs", key: "example-key" });
  let tokens = 0;
  await page.route("**/call/ai.voiceToken", (route) => {
    tokens++;
    return route.abort();
  });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "mediaDevices", { value: {
      getUserMedia: async () => { throw new DOMException("Denied", "NotAllowedError"); },
    } });
  });
  await page.goto(here.url);
  await page.locator(".reader-panel").getByRole("button", { name: "关闭" }).click();
  await expect(async () => {
    if (!(await page.locator(".reader-bottom").isVisible())) await page.keyboard.press("Escape");
    await expect(page.locator(".reader-bottom")).toBeVisible({ timeout: 300 });
  }).toPass();
  await page.locator(".reader-bar").getByRole("button", { name: "提问" }).click();
  const mic = page.getByRole("button", { name: "语音输入" });
  const input = page.getByLabel("想问什么");
  await expect(mic).toBeVisible();
  await input.click();
  await input.fill("这是谁？");
  await expect(page.locator(".learn-composer button[type=submit]")).toBeEnabled();
  await expect(input).toHaveValue("这是谁？");
  await mic.click();
  await page.getByRole("dialog").filter({ hasText: "ElevenLabs" }).getByRole("button", { name: "取消" }).click();
  await expect(input).toHaveValue("这是谁？");
  await mic.click();
  await page.getByRole("button", { name: "开始录音" }).click();
  await expect(page.getByText(/无法使用麦克风/)).toBeVisible();
  await expect(input).toHaveValue("这是谁？");
  await expect(mic).toBeEnabled();
  expect(tokens).toBe(0);
});

test("the model, the level, the microphone and the send button share one line", async ({ page, device }) => {
  const efforts = ["low", "medium", "high", "xhigh"];
  const long = { id: "long", name: "GPT-6.2-Sol-Extended-Preview", isDefault: false, efforts, effort: "high" };
  const models = { claude: [], codex: [{ id: "sol", name: "GPT-6.2-Sol", isDefault: true, efforts, effort: "high" }, long] };
  let selected: object = { type: "codex" };
  const answer = (name: string, reply: (args: { source: object }) => unknown) =>
    page.route(`**/call/${name}`, (route) =>
      route.fulfill({ body: JSON.stringify(reply(route.request().postDataJSON())), contentType: "application/json" }),
    );
  await answer("ai.route", () => ({ via: "computer", name: "书房" }));
  await answer("ai.remote", () => ({ claude: true, codex: true, selected, recent: [selected], models }));
  await answer("ai.selectRemote", ({ source }) => {
    selected = source;
    return null;
  });
  const question = { id: "q", bookId: "", question: "它是谁？", answer: "一只", status: "answering", createdAt: 1 };
  let questions: object[] = [];
  await answer("ai.questions", () => questions);
  const here = await device({ testLibrary: true, phone: true });
  await here.call("ai.setVoice", { provider: "doubao", enabled: true, key: "example-key" });
  await page.setViewportSize({ width: 360, height: 780 });
  await page.goto(here.url);
  await page.getByRole("button", { name: "学习" }).click();
  const card = page.locator(".learn-composer");
  const model = card.getByRole("button", { name: /^模型/ });
  const level = card.getByRole("button", { name: /^思考强度/ });
  const mic = card.getByRole("button", { name: "语音输入" });
  const send = card.getByRole("button", { name: "提问" });
  const shot = (name: string) =>
    process.env.SHOT && page.screenshot({ path: `${process.env.SHOT}-${test.info().project.name}-${name}.png` });

  const check = async (parts: (typeof card)[]) => {
    // The line below the box is hidden during a change of the model, and then the box moves.
    await expect(page.getByText("问题由你的电脑“书房”回答")).toBeVisible();
    // All boxes come from one moment.
    const others = await Promise.all(parts.map(async (part) => (await part.elementHandle())!));
    const [frame, field, ...boxes] = await card.evaluate((element, others) => {
      const all = [element, element.querySelector("textarea")!, ...others];
      return all.map((one) => (one as Element).getBoundingClientRect().toJSON() as DOMRect);
    }, others);
    const middle = boxes[0].y + boxes[0].height / 2;
    let right = frame.x;
    for (const box of boxes) {
      expect(Math.abs(box.y + box.height / 2 - middle)).toBeLessThan(2);
      expect(box.x).toBeGreaterThanOrEqual(right);
      expect(box.y).toBeGreaterThanOrEqual(field.y + field.height);
      right = box.x + box.width;
    }
    expect(right).toBeLessThan(frame.x + frame.width);
  };

  await expect(level).toHaveText("High");
  await expect(mic).toBeVisible();
  await check([model, level, mic]);
  await shot("empty");
  await card.getByLabel("想问什么").fill("桥那边是什么？");
  await check([model, level, mic, send]);
  await shot("draft");

  // The narrowest phone with a long name: only the name gets shorter.
  await page.setViewportSize({ width: 320, height: 640 });
  await model.click();
  const list = (await page.getByRole("menu").boundingBox())!;
  expect(list.y).toBeGreaterThanOrEqual(0);
  expect(list.x + list.width).toBeLessThanOrEqual(320);
  await expect(page.getByRole("menuitemradio", { name: /^Claude/ })).toBeVisible();
  await shot("menu");
  const saved = page.waitForResponse("**/call/ai.remote");
  await page.getByRole("menuitemradio", { name: /Extended/ }).click();
  await saved;
  await expect(model).toHaveText(/Extended/);
  await check([model, level, mic, send]);
  expect(await level.locator(".menu-value").evaluate((e) => e.scrollWidth <= e.clientWidth)).toBe(true);
  await shot("long");
  await page.evaluate(() => (document.documentElement.dataset.theme = "dark"));
  await shot("dark");
  await page.evaluate(() => (document.documentElement.dataset.theme = "eink"));
  await shot("eink");

  // The reason of a failed choice is below the pill, and the buttons stay next to the pill.
  await page.route("**/call/ai.selectRemote", (route) =>
    route.fulfill({ status: 400, json: { code: "noComputer", message: "x" } }),
  );
  await model.click();
  await page.getByRole("menuitemradio", { name: /^Claude/ }).click();
  await expect(card.getByRole("alert")).toBeVisible();
  await check([model, level, mic, send]);
  await shot("error");

  // A draft during an answer needs three buttons. The level leaves its space to the name.
  questions = [question];
  await page.reload();
  await page.getByRole("button", { name: "学习" }).click();
  await card.getByLabel("想问什么").fill("桥那边是什么？");
  const stop = card.getByRole("button", { name: "停止" });
  await expect(stop).toBeVisible();
  await expect(model).toHaveText(/Extended/);
  await expect(level).toBeHidden();
  await check([model, mic, send, stop]);
  expect((await model.boundingBox())!.width).toBeGreaterThan(90);
  await shot("answering");
});

withPeers("a key that the user saves on a computer is ready on the phone", async ({ page, device }) => {
  const computer = await device({ testLibrary: true });
  const phone = await device({ testLibrary: true, phone: true });
  await connect(phone, computer);
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto(phone.url);
  await openSettings(page, "语音识别");
  await expect(page.getByText("保存后，密钥会同步到你的其他设备")).toBeVisible();
  await computer.call("ai.setVoice", { enabled: true, provider: "soniox", key: "shared-example" });
  await expect(page.getByRole("button", { name: "服务商 Soniox" })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole("button", { name: "管理密钥" })).toBeVisible();
  await expect(page.getByText("密钥会同步到你的其他设备", { exact: true })).toBeVisible();
  const enable = page.getByRole("checkbox", { name: "启用语音识别" });
  await expect(enable).not.toBeChecked();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}-synced-${test.info().project.name}.png` });
  await enable.click();
  await expect(enable).toBeChecked();
  await page.getByRole("button", { name: "学习" }).click();
  const mic = page.getByRole("button", { name: "语音输入" });
  await expect(mic).toBeVisible();

  // The microphone goes away with the key, also while the app asks for permission.
  await mic.click();
  await expect(page.getByRole("button", { name: "开始录音" })).toBeVisible();
  await computer.call("ai.setVoice", { enabled: true, provider: "soniox", deleteKey: true });
  await expect(page.getByRole("button", { name: "开始录音" })).toHaveCount(0, { timeout: 15_000 });
  await expect(mic).toHaveCount(0);
  await page.getByLabel("想问什么").fill("Why?");
  await expect(page.getByLabel("想问什么")).toHaveValue("Why?");
  // The question about the recording does not come back by itself.
  await computer.call("ai.setVoice", { enabled: true, provider: "soniox", key: "new-example" });
  await expect(mic).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole("button", { name: "开始录音" })).toHaveCount(0);
});

withPeers("a key from another device does not hide the fields while the user types", async ({ page, device }) => {
  const computer = await device({ testLibrary: true });
  const phone = await device({ testLibrary: true, phone: true });
  await connect(phone, computer);
  await phone.call("ai.setVoice", { enabled: true, provider: "soniox" });
  await page.goto(phone.url);
  await openSettings(page, "语音识别");
  const key = page.getByLabel("Soniox API 密钥");
  await key.fill("typed-example");
  const save = page.getByRole("button", { name: "保存密钥" });
  await save.focus();
  await computer.call("ai.setVoice", { enabled: true, provider: "soniox", key: "shared-example" });
  await expect(page.getByRole("button", { name: "取消" })).toBeVisible({ timeout: 15_000 });
  await expect(key).toHaveValue("typed-example");
  await expect(save).toBeFocused();
  // An empty field does not close the form, and the user can cancel.
  await key.fill("");
  await expect(key).toBeFocused();
  await page.getByRole("button", { name: "取消" }).click();
  await expect(page.getByRole("button", { name: "管理密钥" })).toBeVisible();
});

withPeers("a key for another service does not replace the form while the user types", async ({ page, device }) => {
  const computer = await device({ testLibrary: true });
  const phone = await device({ testLibrary: true, phone: true });
  await connect(phone, computer);
  await page.goto(phone.url);
  await openSettings(page, "语音识别");
  const key = page.getByLabel("ElevenLabs API 密钥");
  await key.fill("typed-example");
  const arrives = page.waitForResponse(async (response) =>
    response.url().endsWith("/call/ai.voice") && (await response.json()).provider === "soniox", { timeout: 15_000 });
  await computer.call("ai.setVoice", { enabled: true, provider: "soniox", key: "shared-example" });
  await arrives;
  await expect(key).toHaveValue("typed-example");
  await expect(key).toBeFocused();
  await page.getByRole("button", { name: "保存密钥" }).click();
  await expect(page.getByRole("button", { name: "管理密钥" })).toBeVisible();
  expect(await phone.call("ai.voice")).toMatchObject({ provider: "elevenlabs", hasKey: true, chosen: true });
});

test("a key of an older app stays here until the user shares it", async ({ page, device }) => {
  const here = await device({ testLibrary: true });
  await here.call("ai.setVoice", { enabled: true, provider: "soniox" });
  await here.quit();
  await writeFile(path.join(here.data, "accounts/test/secrets.json"), JSON.stringify({ "voice.soniox": "old-example" }));
  await here.restart();
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto(here.url);
  await openSettings(page, "语音识别");
  await expect(page.getByText("密钥仅保存在本机")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}-local-${test.info().project.name}.png` });
  await page.getByRole("button", { name: "同步到其他设备" }).click();
  await expect(page.getByText("密钥会同步到你的其他设备", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "同步到其他设备" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "管理密钥" })).toBeFocused();
  await page.getByRole("button", { name: "管理密钥" }).click();
  await expect(page.getByText("保存或删除密钥后，你的其他设备也会更新。")).toBeVisible();
  if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}-edit-${test.info().project.name}.png` });
});
