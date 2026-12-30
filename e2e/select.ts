import { expect, type Page } from "@playwright/test";

/**
 * Selects the first visible copy of a text. On a computer, the browser reports it in the same way as a selection by hand.
 * On a phone, a finger presses the text and moves the two handles.
 */
export async function select(page: Page, text: string) {
  await page.evaluate(async (wanted) => {
    const host = document.querySelector(".reader-host") as HTMLElement;
    const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const index = (node as Text).data.indexOf(wanted);
      const box = node.parentElement?.getBoundingClientRect();
      if (index < 0 || !box || box.left < 0 || box.left > innerWidth) continue;
      if (!host.hasAttribute("data-touch")) {
        document.getSelection()?.setBaseAndExtent(node, index, node, index + wanted.length);
        return;
      }
      const letter = (at: number) => {
        const range = document.createRange();
        range.setStart(node, at);
        range.setEnd(node, at + 1);
        const { left, right, top, bottom } = [...range.getClientRects()].at(-1) as DOMRect;
        return { left, right, middle: (top + bottom) / 2 };
      };
      const send = (target: Element, type: string, x: number, y: number) => {
        const point = { clientX: x, clientY: y };
        const event = new Event(type, { bubbles: true, cancelable: true });
        target.dispatchEvent(Object.assign(event, { touches: type === "touchend" ? [] : [point], changedTouches: [point] }));
      };
      const [first, last] = [letter(index), letter(index + wanted.length - 1)];
      const press = [host, (first.left + first.right) / 2, first.middle] as const;
      send(press[0], "touchstart", press[1], press[2]);
      while (!document.querySelector(".reader-handle")) await new Promise((resolve) => setTimeout(resolve, 20));
      send(press[0], "touchend", press[1], press[2]);
      for (const [end, x, y] of [["end", last.right, last.middle], ["start", first.left, first.middle]] as const) {
        const handle = document.querySelector(`.reader-handle[data-end="${end}"]`) as Element;
        const line = handle.getBoundingClientRect();
        send(handle, "touchstart", (line.left + line.right) / 2, (line.top + line.bottom) / 2);
        send(handle, "touchmove", x, y);
        send(handle, "touchend", x, y);
      }
      return;
    }
    throw new Error(`${wanted} is not on the page`);
  }, text);
}

/** Makes the window of a computer a little narrower, so it shows one page and not two next to each other. */
export async function onePage(page: Page) {
  if (page.viewportSize()?.width === 1280) await page.setViewportSize({ width: 1200, height: 720 });
}

/** Opens the menu at the right of the top bar and clicks one of its items. The bars must be visible. */
export async function clickTool(page: Page, name: string) {
  await page.getByRole("button", { name: "更多", exact: true }).click();
  const menu = page.getByRole("dialog", { name: "更多" });
  await menu.getByRole("button", { name, exact: true }).click();
  await expect(menu).toHaveCount(0);
}

/** Opens a menu of the app and clicks one of its choices. */
export async function chooseIn(page: Page, label: string, name: string) {
  await page.getByRole("button", { name: new RegExp(`^${label} `) }).click();
  await page.getByRole("menu", { name: label }).getByRole("menuitemradio", { name, exact: true }).click();
  await expect(page.getByRole("button", { name: `${label} ${name}`, exact: true })).toBeFocused();
}
