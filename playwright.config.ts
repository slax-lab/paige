import { defineConfig, devices } from "@playwright/test";

// `npm run build` and `cargo build -p paige-dev -p paige-host -p paige-server` must run first.
export default defineConfig({
  testDir: "e2e",
  timeout: 30_000,
  fullyParallel: true,
  workers: 4,
  reporter: "line",
  use: { locale: "zh-CN" },
  projects: [
    {
      name: "desktop",
      use: {
        ...devices["Desktop Chrome"],
        // Chromium lays out in the real pixels of the screen. `deviceScaleFactor` does not change that, but this option does.
        // Without it, the tests do not see faults that only a fine screen has, such as a table that never ends.
        launchOptions: { args: ["--force-device-scale-factor=2"] },
      },
    },
    // WebKit is the engine of macOS, iOS and Linux.
    { name: "phone", use: { ...devices["iPhone 15"] } },
  ],
});
