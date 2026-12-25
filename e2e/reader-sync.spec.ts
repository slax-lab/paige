import { eventually, expect, pair, signIn, test } from "./accounts";
import { epub, importBook } from "./epub";
import { select } from "./select";

test("an open book goes to the newer place of another device until the user moves", async ({ page, device, server }) => {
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
