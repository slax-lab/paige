import type { Page } from "@playwright/test";

/** Selects the first visible copy of a text. The browser reports it in the same way as a selection by hand. */
export async function select(page: Page, text: string) {
  await page.evaluate((wanted) => {
    const walker = document.createTreeWalker(document.querySelector(".reader-host") as Node, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const index = (node as Text).data.indexOf(wanted);
      const box = node.parentElement?.getBoundingClientRect();
      if (index < 0 || !box || box.left < 0 || box.left > innerWidth) continue;
      document.getSelection()?.setBaseAndExtent(node, index, node, index + wanted.length);
      return;
    }
    throw new Error(`${wanted} is not on the page`);
  }, text);
}

/** Makes the window of a computer a little narrower, so it shows one page and not two next to each other. */
export async function onePage(page: Page) {
  if (page.viewportSize()?.width === 1280) await page.setViewportSize({ width: 1200, height: 720 });
}
