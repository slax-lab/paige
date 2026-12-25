import { expect, test } from "vitest";
import { findCode } from "./code";

test("finds the code in a pasted text", () => {
  expect(findCode("123456")).toBe("123456");
  expect(findCode(" 123 456\n")).toBe("123456");
  expect(findCode("１２３４５６")).toBe("123456");
  expect(findCode("2026 年 8 月 1 日，你的验证码是 004217，10 分钟内有效。")).toBe("004217");
});

test("keeps a code that is not complete", () => {
  expect(findCode("")).toBe("");
  expect(findCode("12a")).toBe("12");
  expect(findCode("1234567")).toBe("123456");
});
