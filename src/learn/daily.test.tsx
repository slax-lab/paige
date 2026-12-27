import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { dayOf, useDaily } from "./daily";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test("a day starts at five in the morning", () => {
  expect(dayOf(new Date(2026, 0, 31, 23, 59).getTime())).toBe("2026-01-31");
  expect(dayOf(new Date(2026, 1, 1, 4, 59).getTime())).toBe("2026-01-31");
  expect(dayOf(new Date(2026, 1, 1, 5, 0).getTime())).toBe("2026-02-01");
});

test("the choice of an AI during a check starts one more check", async () => {
  let send: (name: string) => void = () => {};
  vi.stubGlobal(
    "EventSource",
    class {
      set onmessage(handler: (event: { data: string }) => void) {
        send = (name) => handler({ data: JSON.stringify({ name, data: null }) });
      }
    },
  );
  const checks: ((ready: boolean) => void)[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    if (!url.endsWith("ai.startDaily")) return Response.json({ on: true, unread: 0 });
    return Response.json(await new Promise<boolean>((resolve) => checks.push(resolve)));
  });
  renderHook(() => useDaily("a"));
  await waitFor(() => expect(checks).toHaveLength(1));
  await act(async () => send("ai.selected"));
  expect(checks).toHaveLength(1);
  checks[0]?.(false);
  await waitFor(() => expect(checks).toHaveLength(2));
  checks[1]?.(true);
  await act(async () => {});
  expect(checks).toHaveLength(2);
});
