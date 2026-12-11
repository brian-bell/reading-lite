import { RECENT_AUTH_WINDOW_MS } from "./constants";
import type { AuthenticatedPrincipal } from "./principal";

/** Inclusive window from `authenticated_at_ms`. Future timestamps fail closed. */
export function isRecentAuth(authenticatedAtMs: number, nowMs: number, windowMs = RECENT_AUTH_WINDOW_MS): boolean {
  if (!Number.isFinite(authenticatedAtMs) || !Number.isFinite(nowMs)) return false;
  if (nowMs < authenticatedAtMs) return false;
  return nowMs - authenticatedAtMs <= windowMs;
}

export function principalHasRecentAuth(
  principal: AuthenticatedPrincipal | undefined,
  nowMs: number,
  windowMs?: number,
): boolean {
  if (!principal || principal.kind !== "session") return false;
  return isRecentAuth(principal.authenticatedAtMs, nowMs, windowMs);
}
