import { expect, test } from "./device";

test("a signed-in user sees the three pages", async ({ page, device }) => {
  const { url } = await device({ signedIn: true });
  await page.goto(url);
  for (const name of ["书架", "学习", "设置"]) {
    await page.getByRole("button", { name }).click();
    await expect(page.getByRole("button", { name })).toHaveAttribute("aria-current", "page");
  }
});

test("a new device asks for an account", async ({ page, device }) => {
  const { url } = await device();
  await page.goto(url);
  await expect(page.locator("nav")).toHaveCount(0);
});
