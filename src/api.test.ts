import { afterEach, expect, test, vi } from "vitest";
import { call, resourceUrl } from "./api";

afterEach(() => vi.unstubAllGlobals());

test("a failed command keeps the error code", async () => {
  vi.stubGlobal("fetch", async () => Response.json({ code: "notFound", message: "x" }, { status: 400 }));
  await expect(call("library.list")).rejects.toMatchObject({ code: "notFound" });
});

test("resource addresses escape special characters", () => {
  expect(resourceUrl("b1", "图 片/a?b.png")).toBe("/core/book/b1/%E5%9B%BE%20%E7%89%87/a%3Fb.png");
});
