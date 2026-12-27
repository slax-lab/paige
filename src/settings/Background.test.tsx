import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { CallError, call } from "../api";
import type { ShellState } from "../commands";
import { setLanguage } from "../ui/text";
import { Background } from "./index";

vi.mock("../api", async (original) => ({ ...(await original<typeof import("../api")>()), call: vi.fn(), on: vi.fn(() => () => {}) }));

let state: ShellState;
let refuses: boolean;

beforeEach(() => {
  setLanguage("en");
  state = { keepRunning: true, canKeepRunning: true, startAtLogin: false };
  refuses = false;
  vi.mocked(call).mockImplementation((async (name: string, args: { on: boolean }) => {
    if (name === "shell.setStartAtLogin") {
      if (refuses) throw new CallError("startup", "");
      state = { ...state, startAtLogin: args.on };
    }
    return state;
  }) as typeof call);
});
afterEach(cleanup);

const box = () => screen.findByRole<HTMLInputElement>("checkbox", { name: "Start when you log in to this computer" });

test("the start at login is off until the user turns it on", async () => {
  render(<Background />);
  expect((await box()).checked).toBe(false);
  await userEvent.click(await box());
  await vi.waitFor(async () => expect((await box()).checked).toBe(true));
  expect(call).toHaveBeenCalledWith("shell.setStartAtLogin", { on: true });
  expect(call).not.toHaveBeenCalledWith("shell.setKeepRunning", expect.anything());
});

test("a refused change stays off and shows a message", async () => {
  refuses = true;
  render(<Background />);
  await userEvent.click(await box());
  await screen.findByRole("alert");
  expect((await box()).checked).toBe(false);
});

test("a computer without a tray can also start at login", async () => {
  state = { ...state, canKeepRunning: false };
  render(<Background />);
  await box();
  expect(screen.getAllByRole("checkbox")).toHaveLength(1);
});
