import { expect, test } from "vitest";
import { findCode, showCode } from "./code";

test("finds the code in a pasted text", () => {
  expect(findCode("12345678")).toBe("12345678");
  expect(findCode(" 1234 5678\n")).toBe("12345678");
  expect(findCode("１２３４５６７８")).toBe("12345678");
  expect(findCode("2026 年 8 月 1 日，配对码是 0042 1789，5 分钟内有效。")).toBe("00421789");
});

test("keeps a code that is not complete", () => {
  expect(findCode("")).toBe("");
  expect(findCode("12a")).toBe("12");
  expect(findCode("123456789")).toBe("12345678");
});

test("shows two groups of digits", () => {
  expect(showCode("1234")).toBe("1234");
  expect(showCode("12345")).toBe("1234 5");
  expect(showCode("12345678")).toBe("1234 5678");
});
