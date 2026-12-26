import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { CallError, call, on } from "../api";
import type { UpdateState } from "../commands";
import { setLanguage } from "../ui/text";
import { Update, UpdateNotice } from "./Update";

vi.mock("../api", async (original) => ({ ...(await original<typeof import("../api")>()), call: vi.fn(), on: vi.fn() }));

let send: (state: UpdateState) => void;
const show = (state: UpdateState) => act(() => send(state));

beforeEach(() => {
  setLanguage("en");
  vi.mocked(call).mockReset().mockResolvedValue({ status: "none", version: null });
  vi.mocked(on).mockImplementation((_, handler) => {
    send = handler as typeof send;
    return () => {};
  });
});
afterEach(cleanup);

test("nothing shows without a new version, in a browser or on a phone", async () => {
  const { container, unmount } = render(<UpdateNotice />);
  await act(async () => {});
  expect(container.innerHTML).toBe("");
  unmount();
  vi.mocked(call).mockRejectedValue(new CallError("unknownCommand", ""));
  const phone = render(<UpdateNotice />);
  await act(async () => {});
  expect(phone.container.innerHTML).toBe("");
});

test("a new version installs only after a click", async () => {
  render(<UpdateNotice />);
  await act(async () => {});
  show({ status: "ready", version: "0.2.0" });
  screen.getByText("Version 0.2.0 is ready.");
  expect(call).not.toHaveBeenCalledWith("shell.installUpdate");
  await userEvent.click(screen.getByRole("button", { name: "Restart and update" }));
  expect(call).toHaveBeenCalledWith("shell.installUpdate");
  show({ status: "installing", version: "0.2.0" });
  expect(screen.queryByRole("button")).toBeNull();
});

test("a failure offers a second try and the download page", async () => {
  render(<UpdateNotice />);
  await act(async () => {});
  show({ status: "failed", version: "0.2.0" });
  screen.getByRole("alert");
  screen.getByRole("button", { name: "Restart and update" });
  expect(screen.getByRole("link").getAttribute("href")).toBe("https://github.com/slax-lab/paige/releases/latest");
});

test("“Later” hides the notice for this version, and the settings keep it", async () => {
  vi.mocked(call).mockResolvedValue({ status: "ready", version: "0.3.0" });
  const { container, unmount } = render(<UpdateNotice />);
  await userEvent.click(await screen.findByRole("button", { name: "Later" }));
  expect(container.innerHTML).toBe("");
  show({ status: "ready", version: "0.4.0" });
  screen.getByText("Version 0.4.0 is ready.");
  unmount();
  render(<Update />);
  await screen.findByText("Version 0.3.0 is ready.");
  expect(screen.queryByRole("button", { name: "Later" })).toBeNull();
});
