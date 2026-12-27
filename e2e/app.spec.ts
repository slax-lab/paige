import { expect, test } from "./device";
import { makeEpub } from "./library-epub";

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

test("the back button of Android closes a dialog, then goes to the shelf, then leaves the app", async ({ page, device }) => {
  const { url } = await device({ signedIn: true });
  await page.goto(url);
  // `true`: nothing used the event, so MainActivity.kt puts the app in the background.
  const back = () => page.evaluate(() => window.dispatchEvent(new Event("paige:back", { cancelable: true })));
  const current = (name: string) => expect(page.getByRole("button", { name })).toHaveAttribute("aria-current", "page");
  for (const name of ["学习", "设置"]) {
    await page.getByRole("button", { name }).click();
    expect(await back()).toBe(false);
    await current("书架");
  }
  await page.getByRole("button", { name: "设置" }).click();
  await page.getByRole("button", { name: "注销账号" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  expect(await back()).toBe(false);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await current("设置");
  expect(await back()).toBe(false);
  await current("书架");
  expect(await back()).toBe(true);
  await current("书架");
});

test("the back button of Android goes from the notes and the book search to the shelf first", async ({ page, device }) => {
  const { url } = await device({ signedIn: true });
  await fetch(`${url}/core/import/a.epub`, { method: "POST", body: new Uint8Array(makeEpub({ title: "边城" })) });
  await page.goto(url);
  const back = () => page.evaluate(() => window.dispatchEvent(new Event("paige:back", { cancelable: true })));
  const view = (name: string) => page.getByRole("button", { name, exact: true });
  const isShown = (name: string) => expect(view(name)).toHaveAttribute("aria-pressed", "true");
  const visit = async () => {
    for (const name of ["笔记", "找书"]) {
      await view(name).click();
      await isShown(name);
      expect(await back()).toBe(false);
      await isShown("我的书");
    }
    // An open dialog closes first, and the page behind it stays.
    await page.getByRole("button", { name: "“边城”的详细信息" }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    expect(await back()).toBe(false);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await isShown("我的书");
    expect(await back()).toBe(true);
    await isShown("我的书");
  };
  await visit();
  // After a visit to another page, the listeners are there in another order.
  await view("设置").click();
  await view("书架").click();
  await visit();
});
