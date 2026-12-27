import { expect, test } from "vitest";
import { isPhone } from "./device";

test.each([
  ["Mozilla/5.0 (Linux; Android 16; Pixel 9) AppleWebKit/537.36", 5, true],
  ["Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15", 5, true],
  // An iPad.
  ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15", 5, true],
  ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15", 0, false],
  // A laptop with a touch screen.
  ["Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36", 10, false],
  ["Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15", 0, false],
])("%s with %i touch points", (userAgent, maxTouchPoints, phone) => {
  expect(isPhone({ userAgent, maxTouchPoints } as Navigator)).toBe(phone);
});
