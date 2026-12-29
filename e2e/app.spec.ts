import { expect, test } from "./device";
import { makeEpub } from "./library-epub";
import { openSettings, settingsRow } from "./settings";
import { openDetails } from "./shelf";

test("the user sees the three pages", async ({ page, device }) => {
  const { url } = await device({ testLibrary: true });
  await page.goto(url);
  for (const name of ["书架", "学习", "设置"]) {
    await page.getByRole("button", { name }).click();
    await expect(page.getByRole("button", { name })).toHaveAttribute("aria-current", "page");
  }
});

test("the bottom bar puts icons above labels and marks the current page", async ({ page, device }) => {
  const { url } = await device({ phone: true, testLibrary: true });
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto(url);
  const nav = page.getByRole("navigation");
  const learn = nav.getByRole("button", { name: "学习" });
  expect((await nav.boundingBox())!.width).toBe(320);
  const indicator = learn.locator(".nav-icon");
  await learn.hover();
  const idle = await indicator.evaluate((el) => getComputedStyle(el).backgroundColor);
  await page.mouse.down();
  await expect(learn).toHaveCSS("background-color", idle);
  await expect(indicator).toHaveCSS("background-color", idle);
  await page.mouse.up();
  await expect(learn).toHaveAttribute("aria-current", "page");
  for (const name of ["书架", "学习", "设置"]) {
    const button = nav.getByRole("button", { name, exact: true });
    await button.locator("svg").click();
    await expect(button).toHaveAttribute("aria-current", "page");
    const icon = (await button.locator("svg").boundingBox())!;
    const target = (await button.boundingBox())!;
    expect(target.height).toBeGreaterThanOrEqual(44);
    expect(target.width).toBeCloseTo(320 / 3, 0);
    expect(icon.x + icon.width / 2).toBeCloseTo(target.x + target.width / 2, 0);
    const label = (await button.getByText(name, { exact: true }).boundingBox())!;
    expect(icon.y + icon.height).toBeLessThanOrEqual(label.y);
    await expect(button).toHaveCSS("background-color", idle);
    await expect(button.locator(".nav-icon")).not.toHaveCSS("background-color", idle);
    for (const other of await nav.locator("button:not([aria-current])").all()) {
      await expect(other.locator(".nav-icon")).toHaveCSS("background-color", idle);
    }
  }
  await page.setViewportSize({ width: 720, height: 640 });
  await expect(nav.locator("svg:visible")).toHaveCount(0);
  await expect(nav.getByRole("button", { name: "设置" })).toBeVisible();
});

test("the app says when the data does not open", async ({ page, device }) => {
  const { url } = await device();
  await page.route("**/devices.state", (route) => route.fulfill({ json: { status: "closed" } }));
  await page.goto(url);
  await expect(page.getByRole("alert")).toContainText("没有打开你的书和笔记。");
  await page.getByRole("button", { name: "查看日志" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
});

test("the back button of Android closes a dialog, then goes to the shelf, then leaves the app", async ({ page, device }, { project }) => {
  const { url } = await device({ testLibrary: true });
  await page.goto(url);
  // `true`: nothing used the event, so MainActivity.kt puts the app in the background.
  const back = () => page.evaluate(() => window.dispatchEvent(new Event("paige:back", { cancelable: true })));
  const current = (name: string) => expect(page.getByRole("button", { name })).toHaveAttribute("aria-current", "page");
  for (const name of ["学习", "设置"]) {
    await page.getByRole("button", { name }).click();
    expect(await back()).toBe(false);
    await current("书架");
  }
  await openSettings(page, "设备与同步");
  await page.getByRole("button", { name: "连接设备" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  expect(await back()).toBe(false);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await current("设置");
  // A narrow window goes back to the list first.
  if (project.name === "phone") {
    expect(await back()).toBe(false);
    await current("设置");
    await expect(settingsRow(page, "设备与同步")).toBeVisible();
  }
  expect(await back()).toBe(false);
  await current("书架");
  expect(await back()).toBe(true);
  await current("书架");
});

test("the back button of Android goes from the notes and the book search to the shelf first", async ({ page, device }) => {
  const { url } = await device({ testLibrary: true });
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
    await openDetails(page, "边城");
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
