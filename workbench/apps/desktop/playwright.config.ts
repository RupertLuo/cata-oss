import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./tests",
  fullyParallel: false,
  workers: 1,
  timeout: 240_000,
  expect: { timeout: 30_000 },
  reporter: "line",
  outputDir: "../../target/playwright",
  projects: [
    { name: "desktop-contract", testDir: "./tests/desktop-contract" },
    { name: "desktop", testDir: "./tests/desktop" },
    { name: "live", testDir: "./tests/live" },
    { name: "layout", testDir: "./tests/layout" },
  ],
});
