import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { playwright } from "@vitest/browser-playwright";
import { configDefaults, defineConfig } from "vitest/config";

const BROWSER_SPECS = "src/**/*.browser.spec.tsx";

const EXCLUDE = [
  ...configDefaults.exclude,
  ".claude/**",
  ".delta/**",
  ".worktrees/**",
  "src-tauri/**",
  "smoke/**",
];

export default defineConfig({
  plugins: [react({ compiler: true })],
  resolve: {
    tsconfigPaths: true,
  },
  test: {
    coverage: {
      exclude: [
        ...(configDefaults.coverage.exclude ?? []),
        "{vite,vitest,knip}.config.*",
        "smoke/**",
        "smoke.config.ts",
      ],
    },
    exclude: EXCLUDE,
    projects: [
      {
        extends: true,
        test: {
          environment: "happy-dom",
          exclude: [...EXCLUDE, BROWSER_SPECS],
          name: "unit",
          setupFiles: ["./vitest.unit.setup.ts"],
        },
      },
      {
        extends: true,
        // Panel layout comes from Tailwind classes, which only a real browser lays out.
        plugins: [tailwindcss()],
        test: {
          browser: {
            enabled: true,
            headless: true,
            instances: [{ browser: "chromium" }],
            provider: playwright(),
          },
          include: [BROWSER_SPECS],
          name: "browser",
          setupFiles: ["./vitest.browser.setup.ts"],
        },
      },
    ],
    setupFiles: ["./vitest.setup.ts"],
  },
});
