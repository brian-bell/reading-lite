// `ops corpus reembed` — give published readings a vector from another
// embedding model, so the environment can switch EMBEDDING_MODEL without its
// readings dropping out of search and related readings. Vectors are stored per
// model: this adds beside what exists and removes nothing, and a rerun embeds
// only what is still missing. Plan-first; the plan calls no provider.

import { parseArgs } from "node:util";
import { loadDotVars } from "../../lib/dotvars";
import type { SpendRpc } from "../../../src/control-plane/paid-dispatch";
import { embed, INPUTS_PER_CALL } from "../../../src/modules/embeddings";
import {
  embeddingModel,
  UnknownEmbeddingModelError,
  WORKERS_AI_EMBEDDING_MODEL,
  type EmbeddingModel,
} from "../../../src/modules/embeddings/models";
import { DATABASE_URL_ENV_FLAG_HELP, openOperatorSql, type OpenOperatorSql } from "../../pg-lib/operator-db";
import { addEmbedding, readingsWithoutEmbedding, withOperatorCorpus } from "../../pg-lib/operator-corpus";
import { UsageError, type CommandDefinition, type CommandIo, type BaseDeps } from "../contract";
import { openWorkersAi, withOperatorEmbedder, type WorkersAiSession } from "../operator-embedding";
import {
  BILLING_TENANT_FLAG_HELP,
  refuseUnguardedFetch,
  resolveBillingTenant,
  spendEnvironmentForBucket,
  withOperatorPaidFetch,
  type OperatorPaidFetchDeps,
} from "../operator-spend";
import { requireOperatorTenant, TENANT_FLAG_HELP } from "../tenant-flag";

export interface CorpusReembedDeps extends BaseDeps, OperatorPaidFetchDeps {
  env: Record<string, string | undefined>;
  openSql: OpenOperatorSql;
  openAi: () => Promise<WorkersAiSession>;
}

function defaultDeps(io: CommandIo): CorpusReembedDeps {
  return {
    io,
    env: process.env,
    openSql: openOperatorSql,
    openAi: openWorkersAi,
    openSpend: async (env) => (await import("../../system-lib/spend")).openRemoteOperatorSpend(env),
    fetch: globalThis.fetch ?? refuseUnguardedFetch,
    now: () => Date.now(),
  };
}

function targetModel(id: string): EmbeddingModel {
  try {
    return embeddingModel(id);
  } catch (error) {
    if (error instanceof UnknownEmbeddingModelError) throw new UsageError(error.message);
    throw error;
  }
}

async function runReembed(argv: string[], deps: CorpusReembedDeps): Promise<number> {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        tenant: { type: "string" },
        model: { type: "string" },
        bucket: { type: "string" },
        "database-url-env": { type: "string" },
        "billing-tenant": { type: "string" },
        execute: { type: "boolean" },
      },
      allowPositionals: false,
    }));
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
  const execute = values.execute === true;
  const tenant = requireOperatorTenant(values.tenant);
  const model = targetModel(values.model ?? WORKERS_AI_EMBEDDING_MODEL);
  const env = { ...loadDotVars(".dev.vars"), ...deps.env };
  const bucket = values.bucket ?? env.READING_LITE_BUCKET ?? "reading-lite";
  const billingTenant = resolveBillingTenant(values["billing-tenant"], { tenant, execute });
  const apiKey = env.OPENAI_API_KEY;
  if (execute && model.provider === "openai" && !apiKey) {
    throw new UsageError("--execute with an OpenAI model requires OPENAI_API_KEY");
  }

  return withOperatorCorpus(
    {
      bucket,
      tenant,
      ...(values["database-url-env"] === undefined ? {} : { databaseUrlEnv: values["database-url-env"] }),
    },
    env,
    deps.openSql,
    async ({ sql, tenantId }) => {
      const missing = await readingsWithoutEmbedding(sql, tenantId, model.id);
      const size = INPUTS_PER_CALL[model.provider];
      const summary = {
        executed: execute,
        model: model.id,
        missing: missing.length,
        calls: Math.ceil(missing.length / size),
        characters: missing.reduce((total, reading) => total + reading.tldr.length, 0),
        embedded: 0,
        changed: 0,
      };
      if (execute && missing.length > 0) {
        await withOperatorPaidFetch(
          deps,
          { env: spendEnvironmentForBucket(bucket), billingTenant, command: "corpus-reembed" },
          (paidFetch: typeof fetch, spend: { tenantId: string; rpc: SpendRpc }) => withOperatorEmbedder(
            {
              model,
              command: "corpus-reembed",
              paid: { fetch: paidFetch, spend },
              ...(apiKey === undefined ? {} : { apiKey }),
              now: deps.now,
              openAi: deps.openAi,
            },
            async (embeddings) => {
              // One call's vectors are stored before the next is paid for, so
              // an interrupted run keeps what it bought.
              for (let at = 0; at < missing.length; at += size) {
                const batch = missing.slice(at, at + size);
                const result = await embed(batch.map((reading) => reading.tldr), "document", embeddings);
                for (const [i, reading] of batch.entries()) {
                  const added = await addEmbedding(sql, tenantId, reading, {
                    model: model.id,
                    vector: result.embeddings[i]!,
                  });
                  summary[added ? "embedded" : "changed"] += 1;
                }
              }
            },
          ),
        );
      }
      deps.io.stdout(JSON.stringify(summary, null, 2));
      return 0;
    },
  );
}

export const corpusReembedCommand: CommandDefinition<CorpusReembedDeps> = {
  group: "corpus",
  name: "reembed",
  summary: "Add an embedding model's vectors to published readings",
  safety: "plan-first",
  helpText: `Embed the TL;DR of every ready reading that owns its URL and has no vector from
the target model. Adds vectors; removes none. Rerunning embeds only what is
still missing. Run it before pointing an environment's EMBEDDING_MODEL at the
model, and again after the switch for readings published in between.

Options:
  ${TENANT_FLAG_HELP}
  --model <id>      Target model. Default: ${WORKERS_AI_EMBEDDING_MODEL}.
  --bucket <name>   Data bucket; selects the database. Default: reading-lite.
${DATABASE_URL_ENV_FLAG_HELP}
  ${BILLING_TENANT_FLAG_HELP}

A Workers AI model runs on the Cloudflare account \`wrangler login\` signed in
to; an OpenAI model needs OPENAI_API_KEY.`,
  defaultDeps,
  run: runReembed,
};
