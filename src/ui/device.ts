/** `true` on a phone or a tablet. A narrow window on a computer is not a phone. */
export function isPhone({ userAgent, maxTouchPoints } = navigator): boolean {
  // An iPad reports itself as a Mac, but no Mac has a touch screen.
  return /Android|iPhone|iPad/.test(userAgent) || (userAgent.includes("Macintosh") && maxTouchPoints > 1);
}
