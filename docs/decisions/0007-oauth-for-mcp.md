# ADR 0007: ReadingLite is an OAuth server for its MCP endpoint

- **Status:** Accepted
- **Date:** 2026-12-15
- **Decision owners:** Brian Bell
- **Relates to:** [ADR 0001](0001-tenant-control-plane.md), which keeps
  sign-in to email links and rules out OAuth and linked identities as a way to
  sign in to ReadingLite.

## Context

`/mcp` took only a pasted API key. ChatGPT cannot send one, so it could not
connect at all. Claude's custom connectors accept a pasted key as a header, and
Cursor and Grok Bot keep using one. An app that speaks OAuth finds `/mcp`,
sends the person to an approve page, and receives a credential without anyone
pasting it.

## Decision

ReadingLite is a minimal OAuth 2.1 authorization server whose only product is
an ordinary API key. Sign-in to ReadingLite stays the email link; this makes
ReadingLite the OAuth server, never a client of another provider.

- **The credential is an `api_tokens` row.** `POST /token` mints it with
  `createApiToken`: the granted scopes, 90 days, named after the app and the
  redirect host. Key checking, the keys list, revocation, the 10-key limit and
  account deletion are unchanged, and the "API key created" email is sent.
- **Stateless registration.** `POST /register` stores nothing. The client id is
  an HMAC-signed copy of the app's name and redirect URIs, keyed from the auth
  root (previous root accepted during rotation). `/authorize` and `/token`
  recover both by verifying the id.
- **Redirect rule (listed apps).** An https redirect must be Claude's
  (`claude.ai` or `claude.com`, `/api/mcp/auth_callback`) or ChatGPT's
  (`chatgpt.com/connector_platform_oauth_redirect` or
  `chatgpt.com/connector/oauth/*`). Loopback `http` addresses of any port and
  custom app schemes are allowed, because a stranger's site cannot receive them.
  A new web-hosted app needs one line in `src/oauth/policy.ts`. The alternative
  was to accept any registered address and rely on the person reading the site
  name on the approve page.
- **Approval is a ReadingLite page.** `/authorize` validates, then redirects to
  `/connect` in `app/` with a signed 10-minute request. The page names the app
  and, in bold, the destination, and lists the permissions the app asked for,
  all ticked. `POST /api/oauth/consent` needs a session, CSRF, the tenant pin
  and a sign-in from the last 24 hours (the rule for creating a key). It stores
  a single-use, 5-minute code in `oauth_codes` and returns the redirect with
  `code`, `state` and `iss` (RFC 9207).
- **One table.** `oauth_codes` holds the code's HMAC, never the code. A reused
  code answers `invalid_grant` and revokes the key it minted. Account teardown
  and the residue scan cover the table.
- **Scope of the surface.** OAuth is offered on `/mcp` only: a 401 there carries
  `WWW-Authenticate` with `resource_metadata`. `/api/mcp` advertises no OAuth, though it accepts any valid key, including one an approval created.
  PKCE S256 is the only method and the token endpoint takes no client secret.

## Not done

- **Refresh tokens.** A connection ends after 90 days and the app asks for
  approval again. Refresh tokens need their own table with rotation and reuse
  detection.
- **Client ID Metadata Documents.** The 2026-07-28 MCP specification prefers
  them and deprecates Dynamic Client Registration, but Claude and ChatGPT still
  accept registration. Supporting them means fetching and caching each app's
  document safely; they can sit beside registration later.
- **Cloudflare's `workers-oauth-provider`.** It would add a KV namespace in each
  environment, a bridge between its tokens and the API key checks, a new revoke
  list, and new deletion coverage.
- **A hosted sign-in service,** which ADR 0001 rules out.

## Consequences

- Connected apps count toward the 10-key limit. At the limit the approve page
  links to the keys list.
- `docs/product/reading-lite-scope.md` listed OAuth integrations as deferred;
  this decision is the agreement to expand the scope that line asked for.
- Changing the redirect rule, adding refresh tokens or adding Client ID
  Metadata Documents amends this record.
