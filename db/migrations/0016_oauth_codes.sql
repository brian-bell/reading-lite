-- OAuth authorization codes (ADR 0007). A person's approval on the connect
-- page writes one row; POST /token exchanges it, once, for an API key minted
-- with createApiToken. Only the HMAC of the code is stored. `token_id` names
-- the key the exchange minted, so presenting the code again can revoke it.
-- No cascade: account teardown deletes these rows before `api_tokens` and
-- `users`, which both name them.
CREATE TABLE oauth_codes (
  code_hmac text PRIMARY KEY,
  user_id text NOT NULL REFERENCES users (id),
  client_id text NOT NULL,
  client_name text NOT NULL,
  redirect_uri text NOT NULL,
  code_challenge text NOT NULL,
  scopes text[] NOT NULL,
  resource text NOT NULL,
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  token_id text REFERENCES api_tokens (id)
);

CREATE INDEX oauth_codes_user_id ON oauth_codes (user_id);
