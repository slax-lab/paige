import type { Page } from "@playwright/test";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test as base } from "./device";
import { makeEpub } from "./library-epub";
import { openDetails } from "./shelf";
import { openSettings } from "./settings";

interface Online {
  url: string;
  requests: string[];
  /** The password that the catalog wants now. */
  password: string;
  /** Ends the download that waits. */
  finish: () => void;
}

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);
const atom = (body: string) => `<feed xmlns="http://www.w3.org/2005/Atom">${body}</feed>`;
const folder = (title: string, href: string) =>
  `<entry><title>${title}</title><link rel="subsection" type="application/atom+xml" href="${href}"/></entry>`;
const found = (number: number, title: string, author: string) =>
  `<entry><title>${title}</title><content type="text">${author}</content><link rel="subsection" type="application/atom+xml" href="/ebooks/${number}.opds"/></entry>`;
const entry = (title: string, href: string) =>
  `<entry><title>${title}</title><author><name>沈从文</name></author><summary type="html">&lt;p&gt;茶峒的故事&lt;/p&gt;&lt;script&gt;window.bad = 1&lt;/script&gt;</summary><link rel="http://opds-spec.org/image" type="image/png" href="/cover.png"/><link rel="http://opds-spec.org/acquisition" type="application/epub+zip" href="${href}"/></entry>`;

/** A local stand-in for Project Gutenberg, Open Library and a catalog with a password at `/opds`. */
const test = base.extend<{ online: Online }>({
  online: async ({}, use) => {
    const online: Online = { url: "", requests: [], password: "secret", finish: () => {} };
    const server = createServer((request, response) => {
      const path = decodeURIComponent(request.url ?? "");
      online.requests.push(path);
      const login = `Basic ${Buffer.from(`me:${online.password}`).toString("base64")}`;
      const pages: Record<string, () => string | Buffer> = {
        "/ebooks/search.opds/?query=pride": () => atom(found(1342, "Pride and Prejudice", "Jane Austen")),
        "/ebooks/search.opds/?query=alice": () =>
          atom(
            `${found(11, "Alice in Wonderland", "Lewis Carroll")}<link rel="next" href="/ebooks/search.opds/?query=alice&amp;start_index=26"/>`,
          ),
        "/ebooks/search.opds/?query=alice&start_index=26": () => atom(found(12, "Looking-Glass", "Lewis Carroll")),
        "/ebooks/search.opds/?query=snail": () =>
          atom(`${found(21, "Snail", "A")}<link rel="next" href="/ebooks/search.opds/?query=snail&amp;start_index=26"/>`),
        // A part without books that leads to itself.
        "/ebooks/search.opds/?query=snail&start_index=26": () =>
          atom('<link rel="next" href="/ebooks/search.opds/?query=snail&amp;start_index=26"/>'),
        // A page that leads to itself, and a page whose next page fails.
        "/ebooks/search.opds/?query=circle": () =>
          atom(`${found(31, "Circle", "A")}<link rel="next" href="/ebooks/search.opds/?query=circle&amp;start_index=26"/>`),
        "/ebooks/search.opds/?query=circle&start_index=26": () =>
          atom(`${found(31, "Circle", "A")}<link rel="next" href="/ebooks/search.opds/?query=circle&amp;start_index=26"/>`),
        "/ebooks/search.opds/?query=broken": () =>
          atom(`${found(41, "Broken", "A")}<link rel="next" href="/ebooks/search.opds/?query=broken&amp;start_index=26"/>`),
        "/ebooks/search.opds/?query=nothing": () => atom(""),
        "/ebooks/11.epub3.images": () => makeEpub({ title: "Alice", author: "Lewis Carroll", language: "en" }),
        "/cache/epub/1342/pg1342.cover.medium.jpg": () => png,
        "/plain": () => "<html></html>",
        "/b/id/7-L.jpg": () => png,
      };
      const locked: Record<string, () => string | Buffer> = {
        "/opds": () => atom(`<link rel="search" type="application/atom+xml" href="/find?q={searchTerms}"/>${folder("中国小说", "/novels")}`),
        "/novels": () => atom(entry("边城", "/1.epub")),
        "/find?q=边城": () => atom(entry("边城", "/1.epub")),
        "/find?q=snail": () => atom(`${entry("蜗牛一", "/1.epub")}<link rel="next" href="/find?q=snail&amp;page=2"/>`),
        "/find?q=snail&page=2": () => atom(entry("蜗牛二", "/1.epub")),
        "/cover.png": () => png,
        "/1.epub": () => makeEpub({ title: "边城", author: "沈从文" }),
      };
      const info = { docs: [{ title: "呐喊", author_name: ["鲁迅"], cover_i: 7, first_publish_year: 1923, description: "短篇小说集" }] };
      if (path.startsWith("/search.json")) return response.end(JSON.stringify(info));
      if (path in locked && request.headers.authorization !== login) return response.writeHead(401).end();
      if (path === "/ebooks/1342.epub3.images") {
        response.writeHead(200, { "content-length": 1000 });
        response.write("PK");
        online.finish = () => response.destroy();
        return;
      }
      const page = locked[path] ?? pages[path];
      if (!page) return response.writeHead(404).end();
      response.end(page());
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    online.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    await use(online);
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  },
});

async function searchFor(page: Page, words: string) {
  await page.getByRole("searchbox").fill(words);
  await page.getByRole("searchbox").press("Enter");
}

test("finds a book at Project Gutenberg and downloads it", async ({ page, device, online }) => {
  const { url } = await device({ testLibrary: true, online: online.url });
  await page.goto(url);
  expect(online.requests).toEqual([]);
  await page.getByRole("button", { name: "找一本书" }).click();
  const search = page.getByRole("searchbox");
  await expect(search).toBeVisible();
  await search.fill("alice");
  await search.press("Enter");
  const results = page.locator(".library-result");
  // The next page of the service loads without a button.
  await expect(results).toHaveCount(2);
  await expect(page.getByRole("button", { name: "更多" })).toHaveCount(0);
  await results.first().getByRole("button", { name: "下载" }).click();
  await expect(results.first().getByRole("button", { name: "阅读" })).toBeVisible();

  // The second book has no file at the service.
  await results.nth(1).getByRole("button", { name: "下载" }).click();
  await expect(results.nth(1)).toContainText("这个地址上没有内容。");

  await page.getByRole("button", { name: "我的书" }).click();
  await expect(page.locator(".library-book-title")).toHaveText(["Alice"]);
  await page.getByRole("button", { name: "找书" }).click();
  await expect(results).toHaveCount(2);

  await search.fill("nothing");
  await search.press("Enter");
  await expect(page.getByText("没有找到书。换一个词试试。")).toBeVisible();
});

test("the search results are there again after reading a book", async ({ page, device, online }) => {
  const { url } = await device({ testLibrary: true, online: online.url });
  await page.goto(url);
  await page.getByRole("button", { name: "找书" }).click();
  await page.getByRole("searchbox").fill("alice");
  await page.getByRole("button", { name: "搜索", exact: true }).click();
  const results = page.locator(".library-result");
  await expect(results).toHaveCount(2);
  const row = results.first();
  await row.getByRole("button", { name: "下载" }).click();
  await row.getByRole("button", { name: "阅读" }).click();
  await page.locator(".reader-host p").first().waitFor();
  await page.locator(".reader-stage").click();
  const asked = online.requests.length;
  await page.getByRole("button", { name: "返回书架" }).click();
  await page.getByRole("button", { name: "找书" }).click();
  await expect(page.getByRole("searchbox")).toHaveValue("alice");
  await expect(results).toHaveCount(2);
  expect(online.requests.slice(asked).filter((path) => path.includes("search.opds"))).toEqual([]);
  await page.getByRole("button", { name: "← 返回" }).click();
  // The start page shows no books, and it does not say that something is empty.
  await expect(page.getByRole("button", { name: "← 返回" })).toHaveCount(0);
  await expect(results).toHaveCount(0);
  await expect(page.getByText("这里没有书。")).toHaveCount(0);
});

test("only the last list of a search loads its next page alone", async ({ page, device, online }) => {
  const { url, call } = await device({ testLibrary: true, online: online.url });
  await call("sources.save", { name: "家里的书", url: `${online.url}/opds`, username: "me", password: "secret" });
  await page.goto(url);
  await page.getByRole("button", { name: "找书" }).click();
  await searchFor(page, "snail");
  const list = (name: string) => page.locator("section", { has: page.getByRole("heading", { name }) });
  const next = (name: string) => list(name).getByRole("button", { name: "更多" });
  const asked = (part: string) => online.requests.filter((path) => path.endsWith(part)).length;

  // An empty part does not start an endless chain of requests.
  await expect(next("古登堡计划")).toBeVisible();
  expect(asked("start_index=26")).toBe(1);

  // A list above another list must not push it away.
  await expect(list("家里的书").locator(".library-result")).toHaveCount(1);
  expect(asked("page=2")).toBe(0);
  await next("家里的书").click();
  await expect(list("家里的书").locator(".library-result")).toHaveCount(2);
});

test("a next page that repeats or fails waits for the user", async ({ page, device, online }) => {
  const { url } = await device({ testLibrary: true, online: online.url });
  await page.goto(url);
  await page.getByRole("button", { name: "找书" }).click();
  const asked = (query: string) => online.requests.filter((path) => path.endsWith(`${query}&start_index=26`)).length;

  await searchFor(page, "circle");
  await expect(page.getByRole("button", { name: "更多" })).toBeVisible();
  await expect(page.locator(".library-result")).toHaveCount(2);
  expect(asked("circle")).toBe(1);

  await searchFor(page, "broken");
  const retry = page.getByRole("button", { name: "重试" });
  await expect(retry).toBeVisible();
  await expect(page.locator(".library-result")).toHaveCount(1);
  expect(asked("broken")).toBe(1);
  await retry.click();
  await expect.poll(() => asked("broken")).toBe(2);
  await expect(retry).toBeVisible();
  expect(asked("broken")).toBe(2);
});

test("the start page asks no service for books", async ({ page, device, online }) => {
  const { url, call } = await device({ testLibrary: true, online: online.url });
  await call("sources.save", { name: "家里的书", url: `${online.url}/opds`, username: "me", password: "secret" });
  const asked = online.requests.length;
  await page.goto(url);
  await page.getByRole("button", { name: "找书" }).click();
  await expect(page.getByRole("button", { name: "家里的书" })).toBeVisible();
  await expect(page.getByText("这里没有书。")).toHaveCount(0);
  // The search is the first request, so the start page made none.
  await searchFor(page, "alice");
  await expect(page.locator(".library-result")).toContainText(["Alice in Wonderland", "Looking-Glass"]);
  expect(online.requests.slice(asked).filter((path) => path.includes("search.opds"))).toEqual([
    "/ebooks/search.opds/?query=alice",
    "/ebooks/search.opds/?query=alice&start_index=26",
  ]);
});

test("a running download is there again after a visit to another page", async ({ page, device, online }) => {
  const { url } = await device({ testLibrary: true, online: online.url });
  await page.goto(url);
  await page.getByRole("button", { name: "找书" }).click();
  await searchFor(page, "pride");
  const result = page.locator(".library-result", { hasText: "Pride and Prejudice" });
  await result.getByRole("button", { name: "下载", exact: true }).click();
  await expect(result.getByRole("status")).toContainText("正在下载");
  await page.getByRole("button", { name: "设置" }).click();
  await page.getByRole("button", { name: "书架" }).click();
  await page.getByRole("button", { name: "找书" }).click();
  await expect(result).toHaveCount(1);
  await expect(result.getByRole("status")).toContainText("正在下载");

  // It also stays when the list shows other books.
  await page.getByRole("searchbox").fill("alice");
  await page.getByRole("searchbox").press("Enter");
  await expect(page.locator(".library-result")).toHaveCount(3);
  const cancel = result.getByRole("button", { name: "取消下载“Pride and Prejudice”" });
  await expect(cancel).toBeVisible();

  // A failure during a visit to another page is not lost.
  await page.getByRole("button", { name: "我的书" }).click();
  online.finish();
  await page.getByRole("button", { name: "找书" }).click();
  await expect(result).toHaveCount(1);
  await expect(result.getByRole("alert")).toBeVisible();
  await result.getByRole("button", { name: "下载", exact: true }).click();
  await cancel.click();
  await expect(result).toHaveCount(0);
});

test("the page loads nothing from an outside address", async ({ page, device, online }) => {
  const outside: string[] = [];
  const { url, call } = await device({ testLibrary: true, online: online.url });
  page.on("request", (request) => {
    if (/^(https?|wss?):/.test(request.url()) && !request.url().startsWith(`${url}/`)) outside.push(request.url());
  });
  // The security rule stops a request before it starts, so the page must report it.
  await page.exposeFunction("blocked", (address: string) => outside.push(address));
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (event) => {
      void (window as unknown as { blocked: (address: string) => void }).blocked(event.blockedURI);
    });
  });
  await call("sources.save", { name: "家里的书", url: `${online.url}/opds`, username: "me", password: "secret" });
  await fetch(`${url}/core/import/a.epub`, { method: "POST", body: new Uint8Array(makeEpub({ title: "吶喊" })) });
  await page.goto(url);

  // Each step waits for a real picture, so the test cannot pass without covers.
  const cover = page.locator("img.library-cover");
  await page.getByRole("button", { name: "找书" }).click();
  await searchFor(page, "pride");
  await expect(cover).toHaveAttribute("src", /^data:image\/png/);
  await page.getByRole("button", { name: "← 返回" }).click();
  await page.getByRole("button", { name: "家里的书" }).click();
  await page.getByRole("button", { name: "中国小说" }).click();
  await expect(page.locator(".library-result")).toContainText("边城");
  await expect(cover).toHaveAttribute("src", /^data:image\/png/);

  await page.getByRole("button", { name: "我的书" }).click();
  await openDetails(page, "吶喊");
  await page.getByRole("button", { name: "联网查找信息" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.locator("img.library-cover")).toHaveAttribute("src", /^data:image\/png/);
  await dialog.getByRole("button", { name: /呐喊/ }).click();
  await expect(dialog.locator("img.library-cover")).toHaveAttribute("src", /^data:image\/png/);
  await dialog.getByRole("button", { name: "替换" }).click();
  await dialog.getByRole("button", { name: "保存" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator(".library-book img.library-cover")).toHaveJSProperty("naturalWidth", 1);
  expect(outside).toEqual([]);

  // The policy itself is the second barrier.
  await page.evaluate(() => {
    new Image().src = "https://outside.example/a.png";
  });
  await expect.poll(() => outside).toEqual(["https://outside.example/a.png"]);
});

test("cancels a running download", async ({ page, device, online }) => {
  const phone = await device({ testLibrary: true, online: online.url });
  await page.goto(phone.url);
  await page.getByRole("button", { name: "找书" }).click();
  await searchFor(page, "pride");
  const result = page.locator(".library-result");
  await result.getByRole("button", { name: "下载", exact: true }).click();
  await expect(result.getByRole("status")).toContainText("正在下载");
  await result.getByRole("button", { name: "取消下载“Pride and Prejudice”" }).click();
  await expect(result.getByRole("button", { name: "下载", exact: true })).toBeVisible();
  await expect(result.getByRole("alert")).toHaveCount(0);
  expect(await phone.call("library.list")).toEqual([]);
});

test("adds a catalog with a password, and browses, searches and downloads", async ({ page, device, online }) => {
  const phone = await device({ testLibrary: true, online: online.url });
  await page.goto(phone.url);
  await openSettings(page, "书库");
  await page.getByRole("button", { name: "添加书库" }).click();
  await page.getByLabel("地址", { exact: true }).fill(`${online.url}/opds`);
  await page.getByLabel("名称", { exact: true }).fill("家里的书");
  await page.getByLabel("用户名", { exact: true }).fill("me");
  await page.getByLabel("密码", { exact: true }).fill("wrong");
  await page.getByRole("button", { name: "保存" }).click();
  await expect(page.getByRole("alert").first()).toContainText("请检查用户名和密码。");
  await page.getByLabel("用户名", { exact: true }).fill("me");
  await page.getByLabel("密码", { exact: true }).fill("secret");
  await page.getByRole("button", { name: "保存" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(await phone.call("sources.list")).toMatchObject([{ name: "家里的书", hasPassword: true }]);

  await page.getByRole("button", { name: "书架" }).click();
  await page.getByRole("button", { name: "找书" }).click();
  await page.getByRole("button", { name: "家里的书" }).click();
  await page.getByRole("button", { name: "中国小说" }).click();
  const results = page.locator(".library-result", { hasText: "边城" });
  await expect(results).toHaveCount(1);
  await expect(results.locator("img")).toHaveAttribute("src", /^data:image\/png/);
  await expect(results).toContainText("茶峒的故事");
  await expect(results).not.toContainText("window.bad");
  await page.getByRole("button", { name: "← 返回" }).click();
  await expect(page.getByRole("button", { name: "中国小说" })).toBeVisible();

  await page.getByRole("searchbox").fill("边城");
  await page.getByRole("button", { name: "搜索", exact: true }).click();
  await results.getByRole("button", { name: "下载" }).click();
  await results.getByRole("button", { name: "阅读" }).click();
  await expect(page.locator(".frame")).toHaveCount(0);
});

test("a new user name for a catalog keeps the saved password", async ({ page, device, online }) => {
  const phone = await device({ testLibrary: true, online: online.url });
  await phone.call("sources.save", { name: "家里的书", url: `${online.url}/opds`, username: "old", password: "secret" });
  await page.goto(phone.url);
  await openSettings(page, "书库");
  await page.getByRole("button", { name: "修改“家里的书”" }).click();
  await page.getByLabel("用户名", { exact: true }).fill("me");
  await page.getByRole("button", { name: "保存" }).click();
  // The stand-in accepts only "me" with "secret". The dialog closes after a good answer.
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("explains a wrong address of a catalog", async ({ page, device, online }) => {
  const { url } = await device({ testLibrary: true, online: online.url });
  await page.goto(url);
  await openSettings(page, "书库");
  await page.getByRole("button", { name: "添加书库" }).click();
  await page.getByLabel("地址", { exact: true }).fill("http://books.example.org/opds");
  await page.getByRole("button", { name: "保存" }).click();
  await expect(page.getByRole("alert")).toContainText("地址需要以 https:// 开头");
  await page.getByLabel("地址", { exact: true }).fill(`${online.url}/plain`);
  await page.getByRole("button", { name: "保存" }).click();
  await expect(page.getByRole("alert")).toContainText("这个地址不是书库");
  await page.getByRole("button", { name: "关闭" }).click();
  await page.getByRole("button", { name: "修改“127.0.0.1”" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "删除" }).click();
  await expect(page.getByRole("dialog")).toContainText("删除书库“127.0.0.1”？");
  await page.getByRole("dialog").getByRole("button", { name: "删除" }).click();
  await expect(page.getByText("还没有添加书库。")).toBeVisible();
});

test("looks up a book and replaces only the selected parts", async ({ page, device, online }) => {
  const phone = await device({ testLibrary: true, online: online.url });
  await fetch(`${phone.url}/core/import/a.epub`, { method: "POST", body: new Uint8Array(makeEpub({ title: "吶喊" })) });
  await page.goto(phone.url);
  await openDetails(page, "吶喊");
  expect(online.requests).toEqual([]);
  await page.getByRole("button", { name: "联网查找信息" }).click();
  await page.getByRole("button", { name: /呐喊.*鲁迅 · 1923 年/ }).click();
  await expect(page.getByLabel("书名和作者")).not.toBeChecked();
  await page.getByLabel("书名和作者").check();
  await page.getByLabel(/^简介/).uncheck();
  await page.getByRole("button", { name: "替换" }).click();
  await expect(page.getByLabel("书名", { exact: true })).toHaveValue("呐喊");
  await expect(page.getByLabel("简介", { exact: true })).toHaveValue("");
  await page.getByRole("button", { name: "保存" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.locator(".library-book-title")).toHaveText(["呐喊"]);
  const cover = page.locator("img.library-cover");
  await expect(cover).toHaveJSProperty("naturalWidth", 1);
});

test("the settings change the language and the appearance, and keep them", async ({ page, device }) => {
  const { url } = await device({ testLibrary: true });
  await page.goto(url);
  await openSettings(page, "外观与语言");
  await page.getByRole("radio", { name: /墨水屏/ }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "eink");
  await page.getByRole("radio", { name: "English" }).click();
  await expect(page.getByRole("heading", { name: "Appearance and language" })).toBeVisible();
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "eink");
  await expect(page.locator(".library-views").getByRole("button", { name: "Books" })).toBeVisible();
});

test("the about page has the full licences", async ({ page, device }) => {
  const { url } = await device({ testLibrary: true });
  await page.goto(url);
  await openSettings(page, "关于");
  await page.getByText("使用的开源软件").click();
  const parts = page.locator(".settings-licences > li");
  for (const [name, words] of [
    ["react-dom", "Permission is hereby granted, free of charge"],
    ["rusqlite", "Permission is hereby granted, free of charge"],
    ["selectors", "Mozilla Public License Version 2.0"],
    ["objc2-app-kit", "TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION"],
  ]) {
    const part = parts.filter({ has: page.getByText(name, { exact: true }) });
    await part.locator("summary").click();
    await expect(part.locator("pre").first()).toContainText(words);
  }
  // Tools that only build or test the app are not a part of it.
  await expect(parts.getByText(/^(vite|vitest|jsdom|tauri-build)$/)).toHaveCount(0);
});

/** A local stand-in for the DeepSeek API. */
interface DeepSeek {
  url: string;
  requests: any[];
}

async function deepseek(handle: (body: any, response: ServerResponse, request: IncomingMessage) => void): Promise<DeepSeek> {
  const requests: any[] = [];
  const server = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => (raw += chunk));
    request.on("end", () => {
      const body = JSON.parse(raw);
      requests.push(body);
      handle(body, response, request);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests };
}

const sse = (value: object) => {
  const chunk = (delta: object, finish: string | null) =>
    `data: ${JSON.stringify({ choices: [{ delta, finish_reason: finish }] })}\n\n`;
  return chunk({ content: JSON.stringify(value) }, null) + chunk({}, "stop") + "data: [DONE]\n\n";
};

const DEEPSEEK = { type: "openai", baseUrl: "https://api.deepseek.com", model: "deepseek-chat" };

test("the AI finds a book on the web, and the user downloads it", async ({ page, device, online }) => {
  const book = { kind: "epub", title: "Alice", author: "Lewis Carroll", language: "en" };
  const ai = await deepseek((_, response) =>
    response.end(sse({ ...book, url: `${online.url}/ebooks/11.epub3.images`, sourcePage: "https://books.example.org/11" })),
  );
  const here = await device({ testLibrary: true, online: online.url, deepseek: ai.url });
  await here.call("ai.select", { source: DEEPSEEK, key: "k" });
  await page.goto(here.url);
  await page.getByRole("button", { name: "找书" }).click();
  await expect(page.getByText("搜索的文字会发给 DeepSeek")).toBeVisible();
  await page.getByRole("searchbox").fill("alice");
  await page.getByRole("searchbox").press("Enter");
  const found = page.locator("section", { hasText: "网上找到的" });
  await expect(found.getByRole("link")).toHaveAttribute("href", "https://books.example.org/11");
  await expect(found.getByRole("link")).toHaveText("来自 books.example.org");
  await expect.poll(() => ai.requests.length).toBe(1);
  const body = ai.requests[0];
  expect(body.model).toBe("deepseek-flash");
  expect(body.thinking).toEqual({ type: "enabled" });
  expect(body.tools).toEqual([{ type: "deepseek_web_search" }, { type: "deepseek_read_url" }]);
  expect(body.messages.at(-1).content).toBe("alice");
  // The direct search is there too.
  await expect(page.locator("section", { hasText: "古登堡计划" })).toContainText("Alice in Wonderland");
  await found.getByRole("button", { name: "下载" }).click();
  await found.getByRole("button", { name: "阅读" }).click();
  await page.locator(".reader-host p").first().waitFor();
});

test("the AI shows where to buy or borrow a book", async ({ page, device, online }) => {
  const ai = await deepseek((_, response) =>
    response.end(sse({ kind: "store", title: "新书", author: "某人", url: "https://shop.example.org/1" })),
  );
  const here = await device({ testLibrary: true, online: online.url, deepseek: ai.url });
  await here.call("ai.select", { source: DEEPSEEK, key: "k" });
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto(here.url);
  await page.getByRole("button", { name: "找书" }).click();
  await page.getByRole("searchbox").fill("nothing");
  await page.getByRole("searchbox").press("Enter");
  const link = page.getByRole("link", { name: "在 shop.example.org 购买或借阅" });
  await expect(link).toHaveAttribute("href", "https://shop.example.org/1");
  await expect(page.getByText("没有找到书。换一个词试试。")).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
});

test("the direct search stays when the AI finds nothing or fails", async ({ page, device, online }) => {
  const ai = await deepseek((body, response) => {
    if (body.messages.at(-1).content === "alice") {
      response.writeHead(500, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "busy", type: "api_error" } }));
      return;
    }
    response.end(sse({ kind: "none" }));
  });
  const here = await device({ testLibrary: true, online: online.url, deepseek: ai.url });
  await here.call("ai.select", { source: DEEPSEEK, key: "k" });
  await page.goto(here.url);
  await page.getByRole("button", { name: "找书" }).click();
  await page.getByRole("searchbox").fill("alice");
  await page.getByRole("searchbox").press("Enter");
  await expect(page.getByRole("alert")).toHaveText("AI 没有完成这次搜索。 服务很忙。请过一会儿再试。");
  await expect(page.getByRole("button", { name: "重试" })).toBeVisible();
  await expect(page.locator(".library-result")).toContainText(["Alice in Wonderland", "Looking-Glass"]);
  await page.getByRole("searchbox").fill("nothing");
  await page.getByRole("searchbox").press("Enter");
  await expect(page.getByText("没有找到书。换一个词试试。")).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("a phone searches only the catalogs", async ({ page, device, online }) => {
  const phone = await device({ phone: true, testLibrary: true, online: online.url });
  await page.goto(phone.url);
  await page.getByRole("button", { name: "找书" }).click();
  await page.getByRole("searchbox").fill("alice");
  await page.getByRole("searchbox").press("Enter");
  await expect(page.locator(".library-result")).toHaveCount(2);
  await expect(page.getByText("正在全网找这本书…")).toHaveCount(0);
  await expect(page.getByText("搜索的文字会发给")).toHaveCount(0);
});

test("the same words search again, also after the user chooses an AI", async ({ page, device, online }) => {
  const ai = await deepseek((_, response) =>
    response.end(sse({ kind: "store", title: "新书", url: "https://shop.example.org/1" })),
  );
  const runs = () => ai.requests.length;
  const here = await device({ testLibrary: true, online: online.url, deepseek: ai.url });
  await page.goto(here.url);
  await page.getByRole("button", { name: "找书" }).click();
  const search = page.getByRole("searchbox");
  await search.fill("nothing");
  await search.press("Enter");
  await expect(page.getByText("没有找到书。换一个词试试。")).toBeVisible();
  // The old result was without an AI, so it does not count any more.
  await here.call("ai.select", { source: DEEPSEEK, key: "k" });
  const link = page.getByRole("link", { name: "在 shop.example.org 购买或借阅" });
  await expect(link).toBeVisible();
  expect(runs()).toBe(1);
  // Another model for the questions does not start a good search again.
  await here.call("ai.select", { source: { ...DEEPSEEK, model: "deepseek-v4-pro" }, key: "k" });
  await expect(link).toBeVisible();
  expect(runs()).toBe(1);
  await search.press("Enter");
  await expect.poll(runs).toBe(2);
  await expect(link).toBeVisible();
});

test("the user stops the search of the AI", async ({ page, device, online }) => {
  let started = 0;
  let closed = 0;
  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      started++;
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(": keep open\n\n");
      response.on("close", () => closed++);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const here = await device({ testLibrary: true, online: online.url, deepseek: url });
  await here.call("ai.select", { source: DEEPSEEK, key: "k" });
  await page.goto(here.url);
  await page.getByRole("button", { name: "找书" }).click();
  await page.getByRole("searchbox").fill("alice");
  await page.getByRole("searchbox").press("Enter");
  await expect.poll(() => started).toBe(1);
  await page.getByRole("button", { name: "停止", exact: true }).click();
  await expect(page.getByText("已停止在网上找书。")).toBeVisible();
  await expect.poll(() => closed).toBe(1);
  await expect(page.locator(".library-result")).toContainText(["Alice in Wonderland", "Looking-Glass"]);

  await page.getByRole("button", { name: "重试" }).click();
  await expect.poll(() => started).toBe(2);
  await page.getByRole("button", { name: "← 返回" }).click();
  await expect.poll(() => closed).toBe(2);
  server.closeAllConnections();
  server.close();
});

test("a website that refuses a download does not ask for a password", async ({ page, device, online }) => {
  // The catalog at this address answers with status 401.
  const book = { kind: "epub", title: "边城", url: `${online.url}/1.epub`, sourcePage: "https://books.example.org/1" };
  const ai = await deepseek((_, response) => response.end(sse(book)));
  const here = await device({ testLibrary: true, online: online.url, deepseek: ai.url });
  await here.call("ai.select", { source: DEEPSEEK, key: "k" });
  await page.goto(here.url);
  await page.getByRole("button", { name: "找书" }).click();
  await page.getByRole("searchbox").fill("nothing");
  await page.getByRole("searchbox").press("Enter");
  await page.getByRole("button", { name: "下载" }).click();
  await expect(page.getByRole("alert")).toContainText("这个网站拒绝了下载。请打开来源页面");
  await expect(page.getByRole("link", { name: "来自 books.example.org" })).toBeVisible();
});
