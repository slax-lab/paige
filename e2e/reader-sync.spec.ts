import { eventually, expect, pair, test } from "./accounts";
import { epub, importBook } from "./epub";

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
