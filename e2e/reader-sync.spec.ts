import type { Page } from "@playwright/test";
import { type AccountServer, eventually, expect, pair, signIn, test } from "./accounts";
import type { Device } from "./device";
import { epub, importBook } from "./epub";
import { onePage, select } from "./select";

test("an open book goes to the newer place of another device until the user moves", async ({ page, device, server }) => {
  await onePage(page);
  const { computer, phone } = await pair(device, server);
  const body = Array.from({ length: 200 }, (_, index) => `<p>第${index}段。今天晚上，很好的月光。</p>`).join("");
  const id = await importBook(computer, epub({ title: "位置", chapters: { "a.xhtml": { title: "一", body } } }));
  await eventually(async () => (await phone.call<{ ready: boolean }[]>("library.list"))[0]?.ready).toBe(true);
  const save = (start: number) =>
    computer.call("book.savePlace", {
      id,
      place: { unit: "a.xhtml", start, end: start, quote: "" },
      progress: start / 3400,
      seconds: 1,
    });
  const saved = async (on: typeof phone) => (await on.call<{ place?: { start: number } }>("book.open", { id })).place?.start;

  await page.goto(phone.url);
  await page.locator(".library-book-open", { hasText: "位置" }).click();
  const percent = page.getByTestId("percent");
  await expect(percent).toHaveText("0.0%");
  await save(1700);
  await expect(percent).toHaveText(/^[45]\d%$/, { timeout: 15_000 });
  // The phone only showed the place, so the record is still the one of the computer.
  await page.waitForTimeout(1200);
  expect(await saved(phone)).toBe(1700);
  expect(await saved(computer)).toBe(1700);

  // After a page turn, this device has its own place.
  await page.keyboard.press("PageDown");
  await expect.poll(() => saved(phone)).not.toBe(1700);
  const here = await percent.textContent();
  await save(100);
  await eventually(() => saved(phone)).toBe(100);
  await page.waitForTimeout(500);
  await expect(percent).toHaveText(here ?? "");
});

test("an unsaved note stays with its account", async ({ page, device, server }) => {
  const one = await device();
  // Two users have the same file, for example a book of the app.
  const book = epub({ title: "同一本书", chapters: { "a.xhtml": { title: "一", body: "<p>今天晚上，很好的月光。</p>" } } });
  await page.goto(one.url);
  const open = async (email: string) => {
    await signIn(one, server, email);
    const id = await importBook(one, book);
    await page.getByText("同一本书").first().click();
    await expect(page.locator(".reader-foot")).toContainText("%");
    return id;
  };
  const offer = page.getByRole("button", { name: "继续写批注" });
  const field = page.locator(".reader-note-editor textarea");
  const bookId = await open("first@example.com");
  await select(page, "很好的月光");
  await page.getByRole("button", { name: "写批注" }).click();
  await field.pressSequentially("我的私人批注");
  // The app stores the text while the user writes. No user signs out before the last letter is stored.
  await expect.poll(async () => (await one.call<{ note: string }[]>("notes.drafts", { bookId })).map(({ note }) => note)).toEqual(["我的私人批注"]);
  // The save starts after the account is closed, so it fails.
  await one.call("account.signOut");
  await expect(page.locator(".account-page")).toBeVisible();

  const id = await open("second@example.com");
  await page.waitForTimeout(500);
  await expect(offer).toHaveCount(0);
  expect(await one.call("notes.drafts", { bookId: id })).toEqual([]);
  expect(await one.call("notes.list", {})).toEqual({ highlights: [], bookmarks: [] });

  await one.call("account.signOut");
  await expect(page.locator(".account-page")).toBeVisible();
  await open("first@example.com");
  await offer.click();
  await expect(field).toHaveValue("我的私人批注");
});

const paragraphs = Array.from({ length: 300 }, (_, index) => `<p>第${index}段。今天晚上，很好的月光。</p>`).join("");
const chapters = Object.fromEntries(
  ["第一章", "第二章", "第三章"].map((title, index) => [`${index}.xhtml`, { title, body: `<h1>${title}</h1>${paragraphs}` }]),
);

/** One book is open on the phone. The computer reads the same book. */
async function readOnTwo(page: Page, device: (options?: { phone?: boolean }) => Promise<Device>, server: AccountServer) {
  const { computer, phone } = await pair(device, server);
  const id = await importBook(computer, epub({ title: "两处读", chapters }));
  await eventually(async () => (await phone.call<{ ready: boolean }[]>("library.list"))[0]?.ready).toBe(true);
  await page.goto(phone.url);
  await page.locator(".library-book-open", { hasText: "两处读" }).click();
  await expect(page.getByTestId("percent")).toHaveText("0.0%");
  return {
    computer,
    phone,
    id,
    foot: page.locator(".reader-foot"),
    head: page.locator(".reader-head"),
    offer: page.locator(".reader-elsewhere"),
    read: (unit: string, start: number, progress: number) =>
      computer.call("book.savePlace", { id, place: { unit, start, end: start, quote: "" }, progress, seconds: 1 }),
    saved: async (on: Device) => (await on.call<{ place?: { unit: string; start: number } }>("book.open", { id })).place,
  };
}

test("after a movement, one tap goes to the newer place of another device", async ({ page, device, server }) => {
  const { computer, phone, foot, head, offer, read, saved } = await readOnTwo(page, device, server);
  await page.keyboard.press("PageDown");
  await expect(foot).toContainText("第 2 /");
  await eventually(async () => (await saved(computer))?.start).toBeGreaterThan(0);
  await expect(offer).toHaveCount(0);

  await read("2.xhtml", 1200, 0.8);
  await expect(offer).toContainText("第三章", { timeout: 15_000 });
  await expect(foot).toContainText("第 2 /");
  await expect(head).toHaveText("第一章");
  // A page turn still saves the place of this device.
  await page.keyboard.press("PageDown");
  await eventually(async () => (await saved(phone))?.unit).toBe("0.xhtml");
  await eventually(async () => (await saved(computer))?.unit).toBe("0.xhtml");
  await expect(offer).toBeVisible();

  await offer.click();
  await expect(head).toHaveText("第三章");
  await expect(offer).toHaveCount(0);
  await expect.poll(async () => await saved(phone)).toMatchObject({ unit: "2.xhtml" });
  await page.getByRole("button", { name: "回到原处" }).click();
  await expect(head).toHaveText("第一章");
  await expect(foot).toContainText("第 3 /");
  await expect(offer).toHaveCount(0);
});

test("the offer of another device goes away after 5 pages", async ({ page, device, server }) => {
  const { phone, foot, offer, read, saved } = await readOnTwo(page, device, server);
  await page.keyboard.press("PageDown");
  await expect(foot).toContainText("第 2 /");
  // The place of the computer must be the newer one.
  await eventually(async () => (await saved(phone))?.start).toBeGreaterThan(0);
  // In the same chapter, the name of the chapter says nothing.
  await read("0.xhtml", 3000, 0.27);
  await expect(offer).toContainText("27%", { timeout: 15_000 });
  for (let number = 3; number <= 6; number++) {
    await page.keyboard.press("PageDown");
    await expect(foot).toContainText(`第 ${number} /`);
  }
  await expect(offer).toBeVisible();
  await page.keyboard.press("PageDown");
  await expect(foot).toContainText("第 7 /");
  await expect(offer).toHaveCount(0);
});

test("a newer place does not move the page under a menu", async ({ page, device, server }) => {
  const { phone, foot, offer, read, saved } = await readOnTwo(page, device, server);
  await select(page, "很好的月光");
  const menu = page.getByRole("button", { name: "写批注" });
  await menu.click();
  const field = page.locator(".reader-note-editor textarea");
  await field.fill("想法");
  await read("1.xhtml", 500, 0.4);
  await eventually(async () => (await saved(phone))?.unit).toBe("1.xhtml");
  await page.waitForTimeout(500);
  await expect(field).toHaveValue("想法");
  await expect(page.getByTestId("percent")).toHaveText("0.0%");
  await page.getByRole("button", { name: "保存" }).click();
  await expect(offer).toContainText("第二章");
  await expect(foot).toContainText("第 1 /");
  await offer.click();
  await expect(page.locator(".reader-head")).toHaveText("第二章");
});

test("reading another book on another device brings no offer", async ({ page, device, server }) => {
  const { computer, phone, foot, offer } = await readOnTwo(page, device, server);
  const other = await importBook(computer, epub({ title: "另一本书", chapters }));
  await page.keyboard.press("PageDown");
  await expect(foot).toContainText("第 2 /");
  await page.waitForTimeout(1000);
  // The next places are not saved yet when the news about the other book arrives.
  let stopped = 0;
  await page.route("**/core/call/book.savePlace", (route) => {
    stopped++;
    return route.abort();
  });
  await page.keyboard.press("PageDown");
  await page.keyboard.press("PageDown");
  await expect.poll(() => stopped).toBe(2);
  const place = { unit: "1.xhtml", start: 500, end: 500, quote: "" };
  await computer.call("book.savePlace", { id: other, place, progress: 0.4, seconds: 1 });
  type Shelf = { id: string; progress: number }[];
  await eventually(async () => (await phone.call<Shelf>("library.list")).find(({ id }) => id === other)?.progress).toBe(0.4);
  await page.waitForTimeout(500);
  await expect(offer).toHaveCount(0);
});
