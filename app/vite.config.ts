import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { cloudflare } from "@cloudflare/vite-plugin";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// The backend's own configuration for the environment being built says which
// provider embeds, so the copy switches with it. The docker compose frontend
// mounts only app/, and then reads as OpenAI, which is what local runs.
async function embeddingProvider() {
  const config = fileURLToPath(new URL("../wrangler.toml", import.meta.url));
  if (!existsSync(config)) return "openai";
  const { unstable_readConfig } = await import("wrangler");
  const { embeddingModelFor } = await import("../src/modules/embeddings/models.ts");
  const { vars } = unstable_readConfig({ config, env: process.env.CLOUDFLARE_ENV }, { hideWarnings: true });
  return embeddingModelFor(vars as { EMBEDDING_MODEL?: string }).provider;
}

export default defineConfig(async () => ({
  define: { __EMBEDDING_PROVIDER__: JSON.stringify(await embeddingProvider()) },
  plugins: [cloudflare({ viteEnvironment: { name: "ssr" } }), tanstackStart(), react()],
  server: {
    // Browser calls reach the local backend (`npm run dev` at the repo root) as
    // same-origin /api. The app itself never proxies in deployed
    // environments; see ADR 0003.
    proxy: {
      "/api": "http://127.0.0.1:8787",
    },
  },
}));
