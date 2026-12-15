import { z } from "zod";
import type { AccountRefusal } from "./account-state";
import { ApiError } from "./api/errors";
import { actingTenantOf, messageOf } from "./reading";

// The approve page's two reads of the backend (src/oauth/consent.ts). The
// backend verifies the signed request and is the only source of the app's
// name, the destination and the scopes: this page shows them and decides
// nothing, so a doctored link cannot make it say something the request does
// not do.

export const ConnectRequestSchema = z.looseObject({
  client_name: z.string().min(1),
  destination: z.string().min(1),
  scopes: z.array(z.string()).min(1),
  recent_auth: z.boolean(),
  at_key_limit: z.boolean(),
});
export type ConnectRequest = z.infer<typeof ConnectRequestSchema>;

/**
 * What each permission lets a key do, in plain words, in the API key form's
 * order. A key is an ordinary API key whatever app holds it, so these name the
 * API's reach (src/router.ts), not only the MCP tools.
 */
export const SCOPE_WORDS: Record<string, string> = {
  "readings:read": "Read your library, your inbox and your account email",
  "readings:write": "Save URLs, rename and reprocess readings, change your desk, and run paid meaning search",
  "readings:import": "Import Markdown, and replace, promote or discard items in your inbox",
  "readings:delete": "Delete readings",
};

export function connectRequestQueryKey(userId: string, request: string): readonly unknown[] {
  return ["oauth-request", userId, request];
}

/** 200 is the request; 400 is a request that is forged, edited or older than ten minutes. */
export type ConnectReadOutcome =
  | { kind: "ready"; request: ConnectRequest }
  | { kind: "invalid" }
  | AccountRefusal;

export function connectReadFromResponse(status: number, body: unknown): ConnectReadOutcome {
  if (status === 200) {
    const parsed = ConnectRequestSchema.safeParse(body);
    if (!parsed.success) throw new ApiError(status, "connect request returned an unexpected body");
    return { kind: "ready", request: parsed.data };
  }
  if (status === 400) return { kind: "invalid" };
  if (status === 403) return { kind: "forbidden" };
  if (status === 412) return { kind: "account-changed", actingTenant: actingTenantOf(body) };
  throw new ApiError(status, messageOf(body) ?? `connect request returned ${status}`);
}

const ConsentRedirectSchema = z.looseObject({ redirect: z.string().min(1) });

/** `redirect` is where the app is waiting: the code on allow, access_denied on cancel. */
export type ConsentOutcome =
  | { kind: "redirect"; url: string }
  | { kind: "invalid" }
  | { kind: "step-up" }
  | { kind: "limit" }
  | AccountRefusal;

export function consentFromResponse(status: number, body: unknown): ConsentOutcome {
  if (status === 200) {
    const parsed = ConsentRedirectSchema.safeParse(body);
    if (!parsed.success) throw new ApiError(status, "consent returned an unexpected body");
    return { kind: "redirect", url: parsed.data.redirect };
  }
  if (status === 400) return { kind: "invalid" };
  if (status === 409) return { kind: "limit" };
  if (status === 403) return messageOf(body) === "recent authentication required" ? { kind: "step-up" } : { kind: "forbidden" };
  if (status === 412) return { kind: "account-changed", actingTenant: actingTenantOf(body) };
  throw new ApiError(status, messageOf(body) ?? `consent returned ${status}`);
}
