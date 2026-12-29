import type { KnipConfig } from "knip";

export default {
  entry: ["smoke/*.spec.ts"],
  ignoreDependencies: ["gitzy"],
  ignoreExportsUsedInFile: true,
  // Specta always emits its helper types and `tauriEvents`, used or not.
  ignoreIssues: { "src/server/adapters/bindings.ts": ["exports", "types"] },
  project: ["src/**/*.{ts,tsx,css}!", "*.config.ts", "smoke/**/*.ts"],
} satisfies KnipConfig;
