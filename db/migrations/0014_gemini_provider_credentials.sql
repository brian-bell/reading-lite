-- Gemini tenant keys (ADR 0004, amended 2026-12-11).
--
-- A tenant may store a Gemini key beside its OpenAI and Anthropic keys, one row
-- per (tenant_id, provider), and choose Gemini to summarize. Removing the key
-- resets the choice to openai in the same transaction, as for Anthropic.
ALTER TABLE tenant_provider_credentials
  DROP CONSTRAINT tenant_provider_credentials_provider_check,
  ADD CONSTRAINT tenant_provider_credentials_provider_check
    CHECK (provider IN ('openai', 'anthropic', 'gemini'));

ALTER TABLE user_settings
  DROP CONSTRAINT user_settings_summarization_provider_check,
  ADD CONSTRAINT user_settings_summarization_provider_check
    CHECK (summarization_provider IN ('openai', 'anthropic', 'gemini'));
