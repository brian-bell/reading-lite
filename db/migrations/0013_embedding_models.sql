-- A vector is only comparable with vectors from the same model, so each row
-- names its model and a reading may hold one vector per model. The column is
-- left without a dimension because models differ; src/modules/embeddings/models.ts
-- owns each model's dimension, and the similarity queries filter by model before
-- comparing. Rows that predate the column came from text-embedding-3-small, and
-- the default keeps them, and any insert that names no model, in that space.
ALTER TABLE reading_embeddings
  ADD COLUMN model text NOT NULL DEFAULT 'text-embedding-3-small';

ALTER TABLE reading_embeddings
  ALTER COLUMN embedding TYPE vector;

ALTER TABLE reading_embeddings
  DROP CONSTRAINT reading_embeddings_pkey,
  ADD CONSTRAINT reading_embeddings_pkey PRIMARY KEY (tenant_id, reading_id, model);
