import { expect, signIn, test } from "./accounts";
import { epub, importBook } from "./epub";

// Tests of the independent review. Each test describes the correct behaviour.

test("the next account does not see the question that the last user typed", async ({ page, device, server }) => {
  const one = await device();
  // Two users have the same file, for example a book of the app.
  const book = epub({ title: "同一本书", chapters: { "a.xhtml": { title: "一", body: "<p>今天晚上，很好的月光。</p>" } } });
  await page.goto(one.url);
  const field = page.locator("textarea").first();
  const openPanel = async (email: string) => {
    await signIn(one, server, email);
    await importBook(one, book);
    await page.getByText("同一本书").first().click();
    await expect(page.locator(".reader-foot")).toContainText("%");
    const size = page.viewportSize() ?? { width: 0, height: 0 };
    await page.mouse.click(size.width / 2, size.height / 2);
    await page.getByRole("button", { name: "提问" }).click();
    await expect(field).toBeVisible();
  };
  await openPanel("first@example.com");
  await field.fill("我的私人问题");
  await one.call("account.signOut");
  await expect(page.locator(".account-page")).toBeVisible();
  await openPanel("second@example.com");
  await expect(field).toHaveValue("");
});

test("the next account does not see the file names of the last user", async ({ page, device, server }) => {
  const one = await device();
  let release = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  // A large file on a slow disk: the import still runs when the next user signs in.
  await page.route("**/core/import/**", async (route) => {
    if (route.request().url().includes("private")) await released;
    await route.fulfill({ status: 500, json: { code: "badBook", message: "" } });
  });
  await signIn(one, server, "first@example.com");
  await page.goto(one.url);
  const choose = (name: string) =>
    page.evaluate(
      (name) => window.dispatchEvent(new CustomEvent("paige:open-files", { detail: [new File(["x"], name)] })),
      name,
    );
  const status = page.locator(".library-import");
  await choose("private.epub");
  await expect(status).toContainText("private.epub");
  await one.call("account.signOut");
  await expect(page.locator(".account-page")).toBeVisible();
  await signIn(one, server, "second@example.com");
  await choose("other.epub");
  await expect(status).toBeVisible();
  await expect(status).not.toContainText("private.epub");
  release();
  await expect(status.getByRole("listitem")).toContainText(["other.epub"]);
  await expect(status).not.toContainText("private.epub");
});
