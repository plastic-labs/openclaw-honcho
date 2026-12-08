import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Keep every test away from the developer's real ~/.honcho files.
    setupFiles: ["./test/setup.ts"],
  },
});
