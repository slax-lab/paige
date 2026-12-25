import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";
import { licences } from "./scripts/licences.mjs";

// PAIGE_DEV_CORE is the address of paige-dev. The browser then uses the real core without Tauri.
const core = process.env.PAIGE_DEV_CORE ?? "http://127.0.0.1:4100";

export default defineConfig({
  plugins: [react(), licences()],
  clearScreen: false,
  server: {
    port: Number(process.env.PAIGE_DEV_PORT ?? 1420),
    strictPort: true,
    host: process.env.TAURI_DEV_HOST ?? "127.0.0.1",
    proxy: { "/core": core },
  },
  // Old Android and e-ink devices have old WebViews.
  build: { target: ["chrome105", "safari16"] },
  test: { environment: "jsdom", include: ["src/**/*.test.{ts,tsx}"] },
});
