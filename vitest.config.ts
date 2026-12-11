import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Keep vitest's built-in excludes (node_modules, dist, .git, …) and also
    // skip the .tmp scratch dir (external clones used for ad-hoc debugging).
    exclude: [...configDefaults.exclude, "dist/**", ".tmp/**"],
    // durable.ts loads .env on import; pin memory flags so a local .env
    // can't switch tests onto the memory bank or the embedding worker.
    env: { USE_MEMORY_BANK: "", MEMORY_EMBEDDINGS: "" },
  },
});
