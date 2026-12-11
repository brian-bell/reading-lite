// What an operator command needs to embed: the model its corpus runs under,
// which is the one the Worker serving that bucket is configured with, and the
// shared embedder admitted against the billing tenant's spend caps. A Workers
// AI model is reached through Wrangler's platform proxy, on the account
// `wrangler login` signed in to.

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getPlatformProxy, unstable_readConfig } from "wrangler";
import { createPaidAi, type SpendRpc } from "../../src/control-plane/paid-dispatch";
import type { AiRunner } from "../../src/modules/ai-runner";
import type { EmbeddingsDeps } from "../../src/modules/embeddings";
import { embeddingModelFor, type EmbeddingModel } from "../../src/modules/embeddings/models";
import { databaseTargetForBucket } from "../pg-lib/operator-db";

export function embeddingModelForBucket(bucket: string, local = false): EmbeddingModel {
  const env = local ? undefined : databaseTargetForBucket(bucket).env;
  const config = unstable_readConfig(
    { config: "wrangler.toml", ...(env === undefined ? {} : { env }) },
    { hideWarnings: true },
  );
  return embeddingModelFor(config.vars as { EMBEDDING_MODEL?: string });
}

export interface WorkersAiSession {
  ai: AiRunner;
  dispose(): Promise<void>;
}

// Its own one-binding config: the Worker's would start Hyperdrive, R2 and
// queue emulators this never uses, and local dev declares no AI binding.
export async function openWorkersAi(): Promise<WorkersAiSession> {
  const dir = await mkdtemp(join(tmpdir(), "reading-lite-ai-"));
  const configPath = join(dir, "wrangler.json");
  await writeFile(configPath, JSON.stringify({
    name: "reading-lite-operator",
    compatibility_date: "2024-12-30",
    ai: { binding: "AI", remote: true },
  }));
  const proxy = await getPlatformProxy<{ AI: { run(model: string, input: unknown): Promise<unknown> } }>({
    configPath,
    persist: false,
    envFiles: [],
  });
  return {
    ai: { run: (model, input) => proxy.env.AI.run(model, input) },
    dispose: async () => {
      await proxy.dispose();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

export interface OperatorEmbeddingOptions {
  model: EmbeddingModel;
  command: string;
  /** The spend-admitted fetch, and the route Workers AI calls are admitted through. */
  paid: { fetch: typeof fetch; spend: { tenantId: string; rpc: SpendRpc } };
  apiKey?: string;
  now?: () => number;
  openAi?: () => Promise<WorkersAiSession>;
}

export async function withOperatorEmbedder<T>(
  options: OperatorEmbeddingOptions,
  run: (deps: EmbeddingsDeps) => Promise<T>,
): Promise<T> {
  const { model, paid } = options;
  const session = model.provider === "workers_ai"
    ? await (options.openAi ?? openWorkersAi)()
    : null;
  const ai: AiRunner = session
    ? createPaidAi({
      tenantId: paid.spend.tenantId,
      attemptId: `operator:${options.command}`,
      stage: "operator",
      rpc: paid.spend.rpc,
      now: options.now ?? (() => Date.now()),
      ai: session.ai,
    })
    : { run: async () => { throw new Error("this embedding model is not served by Workers AI"); } };
  try {
    return await run({
      model,
      fetch: paid.fetch,
      ai,
      ...(options.apiKey === undefined ? {} : { apiKey: options.apiKey }),
    });
  } finally {
    await session?.dispose();
  }
}
