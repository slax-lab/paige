import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test as base } from "./device";
import { makeEpub } from "./library-epub";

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
        "/ebooks/search.opds/?sort_order=downloads": () => atom(found(1342, "Pride and Prejudice", "Jane Austen")),
        "/ebooks/search.opds/?query=alice": () =>
          atom(
            `${found(11, "Alice in Wonderland", "Lewis Carroll")}<link rel="next" href="/ebooks/search.opds/?query=alice&amp;start_index=26"/>`,
          ),
        "/ebooks/search.opds/?query=alice&start_index=26": () => atom(found(12, "Looking-Glass", "Lewis Carroll")),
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

test("finds a book at Project Gutenberg and downloads it", async ({ page, device, online }) => {
  const { url } = await device({ testLibrary: true, online: online.url });
  await page.goto(url);
  expect(online.requests).toEqual([]);
  await page.getByRole("button", { name: "找一本公版书" }).click();
  await expect(page.getByText("Pride and Prejudice").first()).toBeVisible();
  const search = page.getByRole("searchbox");
  await search.fill("alice");
  await search.press("Enter");
  const results = page.locator(".library-result");
  await expect(results).toHaveCount(1);
  await page.getByRole("button", { name: "更多" }).click();
  await expect(results).toHaveCount(2);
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
  await page.getByRole("button", { name: "更多" }).click();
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
  await expect(results.first()).toContainText("Pride and Prejudice");
});

test("a running download is there again after a visit to another page", async ({ page, device, online }) => {
  const { url } = await device({ testLibrary: true, online: online.url });
  await page.goto(url);
  await page.getByRole("button", { name: "找书" }).click();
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
  await expect(page.locator(".library-result")).toHaveCount(2);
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
  await expect(cover).toHaveAttribute("src", /^data:image\/png/);
  await page.getByRole("button", { name: "家里的书" }).click();
  await page.getByRole("button", { name: "中国小说" }).click();
  await expect(page.locator(".library-result")).toContainText("边城");
  await expect(cover).toHaveAttribute("src", /^data:image\/png/);

  await page.getByRole("button", { name: "我的书" }).click();
  await page.getByRole("button", { name: "“吶喊”的详细信息" }).click();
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
  await page.getByRole("button", { name: "找书" }).click();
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
  // On a phone, the button for the catalog must not take the place of the search text.
  const size = page.viewportSize()!;
  await page.setViewportSize({ width: 320, height: 640 });
  expect((await page.getByRole("searchbox").boundingBox())!.width).toBeGreaterThanOrEqual(200);
  await page.setViewportSize(size);

  await page.getByRole("button", { name: "中国小说" }).click();
  const results = page.locator(".library-result");
  await expect(results).toContainText("边城");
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
  await page.getByRole("button", { name: "设置" }).click();
  await page.getByRole("button", { name: "修改“家里的书”" }).click();
  await page.getByLabel("用户名", { exact: true }).fill("me");
  await page.getByRole("button", { name: "保存" }).click();
  // The stand-in accepts only "me" with "secret". The dialog closes after a good answer.
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("explains a wrong address of a catalog", async ({ page, device, online }) => {
  const { url } = await device({ testLibrary: true, online: online.url });
  await page.goto(url);
  await page.getByRole("button", { name: "设置" }).click();
  await page.getByRole("button", { name: "添加书库" }).click();
  await page.getByLabel("地址", { exact: true }).fill("http://books.example.org/opds");
  await page.getByRole("button", { name: "保存" }).click();
  await expect(page.getByRole("alert")).toContainText("地址需要以 https:// 开头");
  await page.getByLabel("地址", { exact: true }).fill(`${online.url}/plain`);
  await page.getByRole("button", { name: "保存" }).click();
  await expect(page.getByRole("alert")).toContainText("这个地址不是书库");
  await page.getByRole("button", { name: "关闭" }).click();
  await page.getByRole("button", { name: "删除“127.0.0.1”" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "删除" }).click();
  await expect(page.getByText("还没有添加书库。")).toBeVisible();
});

test("looks up a book and replaces only the selected parts", async ({ page, device, online }) => {
  const phone = await device({ testLibrary: true, online: online.url });
  await fetch(`${phone.url}/core/import/a.epub`, { method: "POST", body: new Uint8Array(makeEpub({ title: "吶喊" })) });
  await page.goto(phone.url);
  await page.getByRole("button", { name: "“吶喊”的详细信息" }).click();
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
  await page.getByRole("button", { name: "设置" }).click();
  await page.getByText("墨水屏").click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "eink");
  await page.getByText("English").click();
  await expect(page.getByRole("heading", { name: "Appearance" })).toBeVisible();
  await expect(page.getByText(/Version \d/)).toBeVisible();
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "eink");
  await expect(page.getByRole("button", { name: "My books" })).toBeVisible();
});

test("the about page has the full licences", async ({ page, device }) => {
  const { url } = await device({ testLibrary: true });
  await page.goto(url);
  await page.getByRole("button", { name: "设置" }).click();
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
