import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { STEP_UP_LOGIN_HREF, stepUpLoginHref } from "../auth/return-path";

// A sensitive account change refused for want of a recent sign-in (the
// backend's `requireRecentAuth`: ten minutes for email change and account
// deletion, 24 hours for API token create). The link is the SPA's step-up:
// sign-in with the email locked, and back to /account/security once the new
// code is typed (auth/return-path.ts), or at `next` when a page gives one.

export function StepUpNotice({
  lead,
  className = "form-error",
  next,
}: {
  lead?: ReactNode;
  className?: string;
  /** Where signing in with the fresh code returns to; the account page when absent. */
  next?: string;
}) {
  return (
    <p className={className} role="alert">
      {lead}
      {lead ? " " : null}
      <Link to={next === undefined ? STEP_UP_LOGIN_HREF : stepUpLoginHref(next)}>Request a fresh sign-in code</Link> to confirm a sensitive change.
    </p>
  );
}
