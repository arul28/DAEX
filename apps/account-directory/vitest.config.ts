import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // The Workers runtime's own module, which Node does not have.
    alias: { "cloudflare:workers": fileURLToPath(new URL("./test/cloudflareWorkers.ts", import.meta.url)) },
    setupFiles: ["./test/noOutsideNetwork.ts"],
  },
});
