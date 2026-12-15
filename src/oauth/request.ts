// The signed request that carries a validated /authorize call to the approve
// page and back to the consent endpoint. It holds everything consent needs, so
// the frontend and the person's browser decide nothing about it.
import { z } from "zod";
import type { AuthRoot } from "../control-plane/crypto";
import { OAUTH_SCOPES } from "./policy";
import { signValue, verifyValue } from "./signed";

const TAG = "rlr1";

const RequestSchema = z.object({
  c: z.string().min(1),
  ru: z.string().min(1),
  st: z.string().nullable(),
  cc: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  sc: z.array(z.enum(OAUTH_SCOPES as unknown as [string, ...string[]])).min(1),
  rs: z.string().min(1),
  iss: z.string().min(1),
  exp: z.number().int(),
});

export interface AuthorizationRequest {
  clientId: string;
  redirectUri: string;
  state: string | null;
  codeChallenge: string;
  scopes: string[];
  resource: string;
  issuer: string;
  expiresAtMs: number;
}

type Roots = { authRoot: AuthRoot; previousAuthRoot?: AuthRoot };

export function signRequest(root: AuthRoot, request: AuthorizationRequest): Promise<string> {
  return signValue(root, "oauth_request", TAG, {
    c: request.clientId,
    ru: request.redirectUri,
    st: request.state,
    cc: request.codeChallenge,
    sc: request.scopes,
    rs: request.resource,
    iss: request.issuer,
    exp: request.expiresAtMs,
  });
}

/** The request when its signature verifies and it has not expired. */
export async function readRequest(roots: Roots, text: string, nowMs: number): Promise<AuthorizationRequest | null> {
  const parsed = RequestSchema.safeParse(await verifyValue(roots, "oauth_request", TAG, text));
  if (!parsed.success || parsed.data.exp <= nowMs) return null;
  const d = parsed.data;
  return {
    clientId: d.c,
    redirectUri: d.ru,
    state: d.st,
    codeChallenge: d.cc,
    scopes: d.sc,
    resource: d.rs,
    issuer: d.iss,
    expiresAtMs: d.exp,
  };
}
