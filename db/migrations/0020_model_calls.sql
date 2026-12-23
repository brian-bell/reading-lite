-- One row per paid model request (hosted provider HTTP call or Workers AI
-- binding call), written by dispatchPaid after the send. It records what the
-- provider reported, so a reader can see where their tokens went; spend
-- admission and settlement do not read it.
--
-- Tenant-first like 0001, with no foreign key to readings or users: a row
-- outlives a dropped reading and is deleted only with the account (the wipe
-- deletes it with the reading rows, and teardown refuses while any remain).
--
-- `id` is the paid operation id, so a replayed record is a no-op. Token
-- columns are NULL when the reply stated no usage (Workers AI, an error
-- reply, a malformed envelope); `charged_microdollars` is what the spend
-- guard holds for the call, the reservation maximum when usage is unknown.
-- `input_tokens` counts all input including cached and cache-write tokens;
-- `output_tokens` includes reasoning tokens.
CREATE TABLE model_calls (
  tenant_id text NOT NULL,
  id text NOT NULL,
  called_at timestamptz NOT NULL,
  step text NOT NULL CHECK (step IN (
    'embed_source', 'summarize', 'embed_summary', 'embed_query',
    'judge_connections', 'judge_tension', 'operator'
  )),
  reading_id text,
  partner_reading_id text,
  attempt_id text NOT NULL,
  provider text NOT NULL CHECK (provider IN ('openai', 'anthropic', 'gemini', 'workers_ai')),
  model text NOT NULL,
  payer text NOT NULL CHECK (payer IN ('tenant', 'operator')),
  input_tokens integer CHECK (input_tokens >= 0),
  cached_input_tokens integer CHECK (cached_input_tokens >= 0),
  cache_write_tokens integer CHECK (cache_write_tokens >= 0),
  output_tokens integer CHECK (output_tokens >= 0),
  reasoning_tokens integer CHECK (reasoning_tokens >= 0),
  charged_microdollars integer CHECK (charged_microdollars >= 0),
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX model_calls_called_at ON model_calls (tenant_id, called_at);
CREATE INDEX model_calls_reading ON model_calls (tenant_id, reading_id);
-- Diagnostics also match a tension pair's partner.
CREATE INDEX model_calls_partner ON model_calls (tenant_id, partner_reading_id) WHERE partner_reading_id IS NOT NULL;
