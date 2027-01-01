import { type UIEvent, useCallback } from "react";

/** A shorter movement in one direction is not a decision to read on or to go back. In pixels. */
const STEP = 8;
/** The bars come back this far above the end, where only the space that they need is left. In pixels. */
const END = 120;

/** The scroll areas that hide the bars. Lists, fields and dialogs inside them do not. */
const PAGES = ".frame > main:has(> .library), .learn-feed > section";

const last = new WeakMap<Element, number>();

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
  const moved = top - (last.get(page) ?? 0);
  const atEdge = top === 0 || end - top < END;
  if (!atEdge && Math.abs(moved) < STEP) return;
  last.set(page, top);
  page.closest(".frame")?.toggleAttribute("data-bars-hidden", !atEdge && moved > 0);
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
