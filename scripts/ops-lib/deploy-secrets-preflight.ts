/** The secret check `ops deploy worker --execute` runs before an upload.
 * Which secrets a Worker needs follows its environment's TENANT_PROVIDER_KEYS
 * switch (ADR 0004). With it on, PROVIDER_KEY_SECRET seals and opens every
 * reader's key: a Worker without it refuses each connect and fails every paid
 * stage with provider_key_undecryptable. With it off, the deployment keys pay.
 * Secrets are never in wrangler.toml, so only the Cloudflare API can say
 * whether the target Worker holds them; this reads names only, never values.
 */
import { z } from "zod";
import { tenantProviderKeysEnabled } from "../../src/control-plane/tenant-provider-keys";
import { parseSummarizerProvider } from "../../src/modules/summarizer/config";
import { CONTROL_PLANE_REQUIRED_SECRETS, type DeployEnvName } from "../control-plane-env";
import { cloudflareActivationRequest, resolveActivationAuth } from "./tenant-activation-preflight";

export interface DeploySecretRequirement {
  tenantProviderKeys: boolean;
  /** The Worker must hold every one of these before an upload. */
  required: string[];
  /** Deployment keys that only switching TENANT_PROVIDER_KEYS off would use. */
  rollback: string[];
}

export interface DeploySecretTarget extends DeploySecretRequirement {
  worker: string;
  accountId: string;
}

export interface DeploySecretCheck { ok: boolean; message: string }

type Request = (path: string) => Promise<unknown>;

export function deploySecretRequirement(vars: Record<string, string | undefined>): DeploySecretRequirement {
  const tenantProviderKeys = tenantProviderKeysEnabled(vars);
  const deploymentKeys = [
    "OPENAI_API_KEY",
    ...(parseSummarizerProvider(vars.SUMMARIZER_PROVIDER) === "anthropic" ? ["ANTHROPIC_API_KEY"] : []),
  ];
  const runtime = [...CONTROL_PLANE_REQUIRED_SECRETS.runtime];
  return tenantProviderKeys
    ? { tenantProviderKeys, required: [...runtime, "PROVIDER_KEY_SECRET"], rollback: deploymentKeys }
    : { tenantProviderKeys, required: [...runtime, ...deploymentKeys], rollback: [] };
}

export async function readDeploySecretTarget(env: DeployEnvName): Promise<DeploySecretTarget> {
  // Wrangler's own config reader, as the activation preflight uses: vars are
  // not inherited by environments, and only Wrangler resolves that the way
  // the upload will.
  const { unstable_readConfig } = await import("wrangler");
  const config = unstable_readConfig({ config: "wrangler.toml", env }, { hideWarnings: true });
  const vars: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(config.vars ?? {})) {
    if (typeof value === "string") vars[name] = value;
  }
  return {
    ...deploySecretRequirement(vars),
    worker: config.name ?? "",
    accountId: process.env.CLOUDFLARE_ACCOUNT_ID || config.account_id || "",
  };
}

const secretsSchema = z.array(z.object({ name: z.string().min(1), type: z.string() }).passthrough());

export async function inspectWorkerSecrets(target: DeploySecretTarget, request: Request): Promise<DeploySecretCheck> {
  let held: Set<string>;
  try {
    const secrets = secretsSchema.parse(await request(`workers/scripts/${encodeURIComponent(target.worker)}/secrets`));
    held = new Set(secrets.map((secret) => secret.name));
  } catch (error) {
    // Fail closed: an unread secret list is not evidence the secrets exist.
    const reason = error instanceof z.ZodError ? "invalid Cloudflare secrets response" :
      error instanceof Error ? error.message : "secret inspection failed";
    return { ok: false, message: `could not read ${target.worker}'s secret names (${reason})` };
  }
  const missing = target.required.filter((name) => !held.has(name));
  const rollbackMissing = target.rollback.filter((name) => !held.has(name));
  const rollbackNote = rollbackMissing.length === 0 ? "" :
    `; rollback unavailable, switching TENANT_PROVIDER_KEYS off would need ${rollbackMissing.join(", ")}`;
  if (missing.length > 0) {
    return { ok: false, message: `${target.worker} is missing ${missing.join(", ")}${rollbackNote}` };
  }
  return { ok: true, message: `${target.worker} holds ${target.required.join(", ")}${rollbackNote}` };
}

export async function checkDeploySecrets(target: DeploySecretTarget): Promise<DeploySecretCheck> {
  try {
    const { accountId, auth } = await resolveActivationAuth(target.accountId);
    return await inspectWorkerSecrets(target, cloudflareActivationRequest(accountId, auth, ""));
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : "secret inspection failed" };
  }
}
