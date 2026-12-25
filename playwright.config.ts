import { defineConfig, devices } from "@playwright/test";

// `npm run build` and `cargo build -p paige-dev -p paige-server` must run first.
export default defineConfig({
  testDir: "e2e",
  timeout: 30_000,
  fullyParallel: true,
  workers: 4,
  reporter: "line",
  use: { locale: "zh-CN" },
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"] } },
    // WebKit is the engine of macOS, iOS and Linux.
    { name: "phone", use: { ...devices["iPhone 15"] } },
  ],
});
