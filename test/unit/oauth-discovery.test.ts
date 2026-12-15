// REL-69 ("figure out how we can support OAuth in the ReadingLite MCP server"):
// ReadingLite is its own OAuth server on /mcp. This file owns the two metadata
// documents' shapes and the paths that must keep answering a JSON 404, so
// clients fall back cleanly (PR #627, #628). The flow and its refusals are
// owned by test/integration/oauth-guards.test.ts.
import { expect, it } from "vitest";
import type { Env } from "../../src/index";
import { createApp } from "../../src/router";

const STILL_NOT_FOUND_DISCOVERY_PATHS = [
  "/.well-known/oauth-authorization-server/mcp",
  "/.well-known/openid-configuration",
  "/.well-known/openid-configuration/mcp",
] as const;

const STILL_NOT_FOUND_FALLBACK_PATHS = ["/sse", "/.well-known/mcp.json", "/.well-known/oauth-authorization-server.json"] as const;

const SCOPES = ["readings:read", "readings:write", "readings:import", "readings:delete"];

const env = { CORS_ALLOWED_ORIGINS: "" } as Env;

const get = (url: string, init?: RequestInit) => createApp().fetch(new Request(url, init), env);

it.each(["https://readinglite.ai", "https://readinglite.app", "https://staging.readinglite.ai", "http://127.0.0.1:8787"])(
  "describes the protected resource at both well-known paths on %s",
  async (origin) => {
    for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
      const response = await get(`${origin}${path}`);
      expect(response.status, path).toBe(200);
      expect(response.headers.get("content-type")).toMatch(/^application\/json\b/);
      expect(await response.json(), path).toEqual({
        resource: `${origin}/mcp`,
        authorization_servers: [origin],
        scopes_supported: SCOPES,
        bearer_methods_supported: ["header"],
        resource_name: "ReadingLite",
      });
    }
  },
);

it("describes the authorization server: S256 only, no client secret, iss on the redirect", async () => {
  const origin = "https://readinglite.ai";
  const response = await get(`${origin}/.well-known/oauth-authorization-server`);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    issuer: origin,
    authorization_endpoint: `${origin}/authorize`,
    token_endpoint: `${origin}/token`,
    registration_endpoint: `${origin}/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: SCOPES,
    authorization_response_iss_parameter_supported: true,
  });
});

it("advertises no host the project does not serve", async () => {
  for (const url of [
    "https://reading-lite.example.workers.dev/.well-known/oauth-protected-resource",
    "https://www.readinglite.ai/.well-known/oauth-authorization-server",
  ]) {
    const response = await get(url);
    expect([response.status, await response.json()], url).toEqual([404, { error: "not found" }]);
  }
});

it("answers the paths that stay unsupported with a JSON 404 for HTML and JSON clients", async () => {
  for (const path of STILL_NOT_FOUND_DISCOVERY_PATHS) {
    for (const accept of ["text/html", "application/json"]) {
      const response = await get(`https://readinglite.ai${path}`, { headers: { accept } });
      expect(response.status, `${accept} ${path}`).toBe(404);
      expect(response.headers.get("content-type"), `${accept} ${path}`).toMatch(/^application\/json\b/);
      expect(await response.json(), `${accept} ${path}`).toEqual({ error: "not found" });
    }
  }
});

it("answers the MCP fallback paths with a JSON 404 for every method", async () => {
  for (const path of STILL_NOT_FOUND_FALLBACK_PATHS) {
    for (const method of ["GET", "POST", "PUT", "DELETE"]) {
      const response = await get(`https://readinglite.ai${path}`, { method });
      expect(response.status, `${method} ${path}`).toBe(404);
      expect(response.headers.get("content-type"), `${method} ${path}`).toMatch(/^application\/json\b/);
      expect(await response.json(), `${method} ${path}`).toEqual({ error: "not found" });
    }
  }
});

it("answers a method the OAuth endpoints do not take with a JSON 404", async () => {
  for (const [method, path] of [
    ["POST", "/.well-known/oauth-authorization-server"],
    ["DELETE", "/.well-known/oauth-protected-resource"],
    ["GET", "/register"],
    ["POST", "/authorize"],
    ["GET", "/token"],
  ] as const) {
    const response = await get(`https://readinglite.ai${path}`, { method });
    expect([response.status, await response.json()], `${method} ${path}`).toEqual([404, { error: "not found" }]);
  }
});

it("does not claim a neighboring well-known path", async () => {
  for (const path of ["/.well-known/security.txt", "/registered", "/tokens"]) {
    const response = await get(`https://readinglite.ai${path}`);
    const type = response.headers.get("content-type") ?? "";
    expect(type, path).not.toMatch(/^application\/json\b/);
    expect(await response.text(), path).not.toBe('{"error":"not found"}');
  }
});
