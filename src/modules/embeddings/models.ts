// The embedding models and what each one's scores mean. A cosine score is only
// comparable with scores from the same model, so the floor and the band edges
// belong to the model, and every stored vector names the model that made it.
//
// Keep this module free of imports: app/vite.config.ts loads it at build time.

export type EmbeddingProvider = "openai" | "workers_ai";

export interface EmbeddingModel {
  id: string;
  provider: EmbeddingProvider;
  dimensions: number;
  /** Minimum cosine similarity for a neighbour to count as related. */
  floor: number;
  /** Where meaning search's closeness bands start; below `near` is faint. */
  bandEdges: { near: number; close: number };
}

/** A vector with the model that made it. */
export interface Embedding {
  model: string;
  vector: readonly number[];
}

export const OPENAI_EMBEDDING_MODEL = "text-embedding-3-small";
export const WORKERS_AI_EMBEDDING_MODEL = "@cf/qwen/qwen3-embedding-0.6b";

// The OpenAI floor was calibrated against the live corpus: 16 stored vectors
// queried back by id, self excluded, gave median scores by neighbour rank of
// 0.584, 0.538, 0.524, 0.515 and 0.510 (measured on the Vectorize index that
// preceded pgvector). The flat 0.51-0.54 tail across ranks 2-5 is the
// baseline similarity of same-domain prose, so a lower floor admits
// everything. 0.55 cuts just above it, keeping 38% of neighbours and leaving
// 5 of 16 readings able to come back novel; 0.60 left 9 of 16 with nothing.
// The band edges are each one 0.05 step above the last, the granularity that
// calibration measured at.
//
// Qwen3's values are those three carried over by percentile. Over the top-5
// neighbour scores of 815 summaries, OpenAI's 0.55, 0.60 and 0.65 sit at the
// 38.8th, 58.7th and 78.9th percentiles, and these are Qwen3's scores there.
const MODELS: readonly EmbeddingModel[] = [
  {
    id: OPENAI_EMBEDDING_MODEL,
    provider: "openai",
    dimensions: 1536,
    floor: 0.55,
    bandEdges: { near: 0.6, close: 0.65 },
  },
  {
    id: WORKERS_AI_EMBEDDING_MODEL,
    provider: "workers_ai",
    dimensions: 1024,
    floor: 0.605,
    bandEdges: { near: 0.648, close: 0.695 },
  },
];

/** The word the app shows for a question's score against a reading. */
export function closenessOf(score: number, model: EmbeddingModel): "close" | "near" | "faint" {
  if (score >= model.bandEdges.close) return "close";
  if (score >= model.bandEdges.near) return "near";
  return "faint";
}

export class UnknownEmbeddingModelError extends Error {
  constructor(readonly model: string | undefined) {
    super(
      model === undefined
        ? "EMBEDDING_MODEL is not set"
        : `EMBEDDING_MODEL names no known embedding model: ${model}`,
    );
    this.name = "UnknownEmbeddingModelError";
  }
}

export function embeddingModel(id: string | undefined): EmbeddingModel {
  const model = MODELS.find((candidate) => candidate.id === id);
  if (!model) throw new UnknownEmbeddingModelError(id);
  return model;
}

/** The environment's model. Fails closed: a typo must not pick a vector space. */
export function embeddingModelFor(env: { EMBEDDING_MODEL?: string }): EmbeddingModel {
  return embeddingModel(env.EMBEDDING_MODEL?.trim() || undefined);
}
