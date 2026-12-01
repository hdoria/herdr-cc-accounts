import { defineConfig } from "oxfmt";
import ultracite from "ultracite/oxfmt";

export default defineConfig({
  ...ultracite,
  // The width the code was written to, which .editorconfig also sets.
  printWidth: 120,
  trailingComma: "all",
  ignorePatterns: [
    ...ultracite.ignorePatterns,
    "coverage/",
    "test/fixtures/",
    "pnpm-lock.yaml",
    "mods/*/gpui-kit.d.ts",
  ],
});
