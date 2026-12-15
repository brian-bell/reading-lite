// A registered app, stateless: its client id is a signed copy of what it
// registered (name and redirect URIs), so nothing is stored and /authorize and
// /token recover both by verifying the id.
import { z } from "zod";
import type { AuthRoot } from "../control-plane/crypto";
import { signValue, verifyValue } from "./signed";

const TAG = "rlc1";

const ClientSchema = z.object({
  n: z.string().min(1),
  r: z.array(z.string().min(1)).min(1),
});

export interface OAuthClient {
  name: string;
  redirectUris: string[];
}

type Roots = { authRoot: AuthRoot; previousAuthRoot?: AuthRoot };

export function mintClientId(root: AuthRoot, client: OAuthClient): Promise<string> {
  return signValue(root, "oauth_client", TAG, { n: client.name, r: client.redirectUris });
}

export async function readClientId(roots: Roots, clientId: string): Promise<OAuthClient | null> {
  const value = await verifyValue(roots, "oauth_client", TAG, clientId);
  const parsed = ClientSchema.safeParse(value);
  return parsed.success ? { name: parsed.data.n, redirectUris: parsed.data.r } : null;
}
