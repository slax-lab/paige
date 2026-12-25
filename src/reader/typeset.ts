/**
 * Chinese typesetting for browsers without `text-spacing-trim` and `text-autospace`.
 * It only wraps characters in elements, so the plain text and all places stay the same.
 */

const closing = "，。、；：！？」』）》】〉〕”’";
const opening = "「『（《【〈〔“‘";

const isHan = (code: number) => (code >= 0x3400 && code <= 0x9fff) || (code >= 0xf900 && code <= 0xfaff);
const isLatin = (code: number) =>
  (code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);

export interface Needs {
  squeeze: boolean;
  space: boolean;
}

/** Measures in the page, because support also depends on the font. */
export function findNeeds(parent: HTMLElement): Needs {
  const probe = document.createElement("span");
  probe.style.cssText = "position:absolute;visibility:hidden;white-space:nowrap;letter-spacing:0;font-size:100px";
  parent.append(probe);
  const width = (text: string) => {
    probe.textContent = text;
    return probe.getBoundingClientRect().width;
  };
  // A font with narrow punctuation does not need less space.
  const full = width("。") > 95 && width("「") > 95;
  const needs = {
    squeeze: full && width("。「") > 195,
    space: width("中a") - width("中") - width("a") < 1,
  };
  probe.remove();
  return needs;
}

/** Returns the class for the character before the border of `a` and `b`, or for `b` itself. */
function rule(a: string, b: string, needs: Needs): "squeeze-end" | "squeeze-start" | "space" | undefined {
  if (needs.squeeze) {
    if (closing.includes(a) && !"”’".includes(a) && (closing.includes(b) || opening.includes(b))) return "squeeze-end";
    if (opening.includes(a) && !"“‘".includes(b) && opening.includes(b)) return "squeeze-start";
  }
  if (needs.space) {
    const [left, right] = [a.charCodeAt(0), b.charCodeAt(0)];
    if ((isHan(left) && isLatin(right)) || (isLatin(left) && isHan(right))) return "space";
  }
  return undefined;
}

export function typeset(root: HTMLElement, needs: Needs) {
  if (!needs.squeeze && !needs.space) return;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) nodes.push(node as Text);
  for (const node of nodes) {
    if (node.length < 2 || node.parentElement?.closest("pre, code, svg, math, rt")) continue;
    const text = node.data;
    const found: [number, string][] = [];
    for (let index = 1; index < text.length; index++) {
      const name = rule(text[index - 1] as string, text[index] as string, needs);
      if (name) found.push([name === "squeeze-start" ? index : index - 1, name]);
    }
    // From the end, so the positions in the rest of the node stay correct.
    let last = text.length;
    for (const [index, name] of found.reverse()) {
      if (index >= last) continue;
      last = index;
      const character = node.splitText(index);
      if (character.length > 1) character.splitText(1);
      const span = document.createElement("span");
      span.className = `reader-${name}`;
      character.replaceWith(span);
      span.append(character);
    }
  }
}
