# ADR 0006: Embeddings on Workers AI, chosen per environment

- **Status:** Accepted. Staging and production embed with Workers AI. Production
  switched on 2026-12-11 (REL-24), and its OpenAI vectors and the OpenAI
  embedding path were removed on 2026-12-14 (REL-25).
- **Date:** 2026-12-11
- **Decision owners:** Brian Bell
- **Amends:** [ADR 0004](0004-tenant-provider-credentials.md), which made the
  reader's OpenAI key pay for every embedding, and
  [ADR 0005](0005-postgresql-storage.md), whose embeddings table held one
  1536-dimension space.

## Context

Embeddings were the only reason a reader who summarizes with Anthropic needed
an OpenAI key. Workers AI serves embedding models through a Worker binding, so
the Worker needs no new secret, and the cost moves to the operator's Cloudflare
account. Qwen3-Embedding-0.6B is the Workers AI embedding model with a
published quality score (MTEB-en v2 70.7), at $0.012 per million input tokens.

## Decision

- **A switch per environment.** The `EMBEDDING_MODEL` Wrangler variable names
  the model. An unknown or missing value fails closed.
- **A model registry** (`src/modules/embeddings/models.ts`) holds each model's
  provider, dimensions, similarity floor, and closeness band edges. Scores are
  only comparable within one model, so the floor and the bands belong to it.
- **Vectors carry their model.** `reading_embeddings` has a `model` column in
  its primary key and an unsized `vector` (migration 0013). Every read filters
  by the environment's model. Publication deletes a reading's vectors of other
  models, since they came from the content it replaces.
- **Prompts.** Readings embed as documents. A meaning-search question embeds as
  a query with the model's retrieval instruction.
- **One paid-dispatch seam.** HTTP requests and binding calls both take a
  processing lease, reserve, mark, run, and settle. A Workers AI call reports no
  token usage, so it settles at its reserved maximum. The payer is `operator`
  and the provider `workers_ai`; the reader's and the global daily caps bound
  it like any other call.
- **The key gate follows the model.** With Workers AI, a reader needs only the
  summarization provider's key, meaning search needs none, and connecting an
  Anthropic key without an OpenAI key selects Anthropic.
- **Re-embedding** is `npm run ops -- corpus reembed`, which embeds the ready
  readings that have no vector of the target model and is safe to repeat.
- `POST /api/readings/similar`, which took a caller's 1536-dimension vector,
  answers 410. Meaning search and `GET /api/readings/:id/similar` replace it.

## Floor and bands

OpenAI keeps floor 0.55 and band edges 0.60 and 0.65. Qwen3 has floor 0.605
and edges 0.648 and 0.695: the scores at the same percentiles (38.8, 58.7 and
78.9) of its own top-5 neighbour scores over one reader's 815 summaries. That
calibrates one model; it does not compare models.

## Consequences

- Switching an environment needs a re-embed before and after the switch:
  readings published between the first run and the deploy have only the old
  model's vector. See [switching the embedding model](../operations.md#switching-the-embedding-model).
- Rolling the Worker back across migration 0013 leaves a version whose
  publication names the old primary key, so it cannot publish. Roll forward
  instead, or restore the old key first.
- Manifests of readings processed after this change carry usage v3, which the
  previous Worker cannot parse.

## Rejected

- Zero-padding 1024-dimension vectors to 1536, which hides the model behind a
  column type.
- Switching production at merge, which would leave minutes with no related
  readings.
- The Workers AI REST API, which needs an account token on the Worker.
