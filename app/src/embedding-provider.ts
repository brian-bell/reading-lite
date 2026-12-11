// Which provider makes this deployment's embeddings, fixed at build time from
// the backend's EMBEDDING_MODEL (vite.config.ts). It decides what the account
// pages and the legal pages say a reader's keys are for.

declare const __EMBEDDING_PROVIDER__: "openai" | "workers_ai" | undefined;

/** With Workers AI embeddings a reader's key is only for summaries, so either provider's will do. */
export const WORKERS_AI_EMBEDDINGS =
  typeof __EMBEDDING_PROVIDER__ !== "undefined" && __EMBEDDING_PROVIDER__ === "workers_ai";
