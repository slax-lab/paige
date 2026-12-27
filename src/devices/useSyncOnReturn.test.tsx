import { act, cleanup, render } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { call } from "../api";
import { setTheme } from "../ui/theme";
import { useSyncOnReturn } from "./useSyncOnReturn";

vi.mock("../api", () => ({ call: vi.fn(() => Promise.resolve()) }));

function Probe() {
  useSyncOnReturn();
  return null;
}

const calls = () => vi.mocked(call).mock.calls.splice(0) as unknown[];

function look(state: DocumentVisibilityState) {
  vi.spyOn(document, "visibilityState", "get").mockReturnValue(state);
  act(() => void document.dispatchEvent(new Event("visibilitychange")));
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.PaigeActivity;
  setTheme("system");
  calls();
});

test("the core knows what the user sees, and a return asks for the newest data", () => {
  render(<Probe />);
  expect(calls()).toEqual([["sync.screen", { screen: "normal" }]]);
  look("hidden");
  expect(calls()).toEqual([["sync.screen", { screen: "hidden" }]]);
  look("visible");
  expect(calls()).toEqual([["sync.screen", { screen: "normal" }], ["sync.now"]]);
});

test("electronic paper saves energy with its theme, and a BOOX device with each theme", () => {
  render(<Probe />);
  calls();
  act(() => setTheme("eink"));
  expect(calls()).toEqual([["sync.screen", { screen: "eink" }]]);
  act(() => setTheme("light"));
  expect(calls()).toEqual([["sync.screen", { screen: "normal" }]]);
  window.PaigeActivity = { isEink: () => true } as Window["PaigeActivity"];
  act(() => setTheme("light"));
  expect(calls()).toEqual([["sync.screen", { screen: "eink" }]]);
});
