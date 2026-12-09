import { defineConfig } from "@playwright/test";

const origin = "http://127.0.0.1:3177";

export default defineConfig({
  testDir: "./tests/browser",
  testMatch: "**/*.pw.ts",
  workers: 1,
  retries: 0,
  timeout: 180_000,
  reporter: [["list", { printSteps: true }]],
  use: {
    baseURL: origin,
    browserName: "chromium",
    screenshot: "only-on-failure",
    serviceWorkers: "block",
  },
  projects: [
    { name: "desktop", use: { viewport: { width: 1280, height: 900 } } },
    { name: "phone", use: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } },
  ],
  webServer: {
    command: "npm run start -- --hostname 127.0.0.1 --port 3177",
    url: `${origin}/login`,
    reuseExistingServer: false,
  },
});
