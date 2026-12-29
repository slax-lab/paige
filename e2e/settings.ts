import type { Page } from "@playwright/test";

/** A row in the list of the settings. */
export const settingsRow = (page: Page, name: string) =>
  page.locator(".settings-menu .row").filter({ has: page.locator(".row-text").getByText(name, { exact: true }) });

/** Opens a page of the settings, on a wide and on a narrow window. */
export async function openSettings(page: Page, name: string) {
  await page.getByRole("navigation").getByRole("button", { name: "设置", exact: true }).click();
  await settingsRow(page, name).click();
}
