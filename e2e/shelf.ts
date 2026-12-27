import type { Page } from "@playwright/test";

/** Opens the information of a book. A phone has no button on the book, so the user selects the book first. */
export async function openDetails(page: Page, title: string) {
  const button = page.getByRole("button", { name: `“${title}”的详细信息` });
  const card = page.locator(".library-book-open", { hasText: title });
  await card.waitFor();
  if (await button.count()) return button.click();
  await page.getByRole("button", { name: "选择", exact: true }).click();
  await card.click();
  await page.getByRole("button", { name: "书的信息" }).click();
}
