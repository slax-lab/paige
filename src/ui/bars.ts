import { type FocusEvent, type UIEvent, useCallback } from "react";

/** A shorter movement in one direction is not a decision to read on or to go back. In pixels. */
const STEP = 8;
/** The bars come back this far above the end, where only the space that they need is left. In pixels. */
const END = 120;

/** The scroll areas that hide the bars. Lists, fields and dialogs inside them do not. */
const PAGES = ".frame > main:has(> .library), .learn-feed > section";

/** The question box of the feed. */
const BOX = ".learn-feed > form";

const last = new WeakMap<Element, { top: number; height: number }>();

/**
 * Hides the bars of a phone while the user reads on, and shows them when the user goes back.
 * The page changes only an attribute of `.frame`, because a render of a large shelf would disturb the movement.
 */
export function onPageScroll({ target }: UIEvent) {
  const page = target as HTMLElement;
  if (!page.matches(PAGES)) return;
  const end = page.scrollHeight - page.clientHeight;
  // iOS moves past both ends and returns. That is not a movement of the user.
  const top = Math.min(Math.max(page.scrollTop, 0), end);
  const before = last.get(page) ?? { top: 0, height: page.scrollHeight };
  const moved = top - before.top;
  const atEdge = top === 0 || end - top < END;
  if (!atEdge && Math.abs(moved) < STEP) return;
  last.set(page, { top, height: page.scrollHeight });
  // A new post above the text moves the page too, so that the text keeps its place. That is not a movement of the user.
  if (!atEdge && page.scrollHeight !== before.height) return;
  const frame = page.closest(".frame");
  frame?.toggleAttribute("data-bars-hidden", !atEdge && moved > 0);
  const box = frame?.querySelector(BOX);
  if (!box?.contains(document.activeElement)) box?.removeAttribute("data-held");
}

/**
 * Keeps the question box while it has the focus, and after that until the next movement. During a press on one of its
 * buttons, the field loses the focus. If the box hid then, the button would lose the press.
 */
export function onPageFocus({ target }: FocusEvent) {
  target.closest(BOX)?.setAttribute("data-held", "");
}

/** Shows the bars without a movement of the page. */
export function showBars(inside: Element) {
  inside.closest(".frame")?.removeAttribute("data-bars-hidden");
}

/**
 * Gives the parent the height of the element as a CSS variable. A bar over the page needs that much space beside the text.
 * Rounded down, because a gap of a part of a pixel between two bars shows the text behind them.
 */
export function useHeight(name: `--${string}`) {
  return useCallback(
    (element: HTMLElement | null) => {
      const parent = element?.parentElement;
      if (!element || !parent) return;
      const observer = new ResizeObserver(() => parent.style.setProperty(name, `${Math.floor(element.getBoundingClientRect().height)}px`));
      observer.observe(element);
      return () => observer.disconnect();
    },
    [name],
  );
}
