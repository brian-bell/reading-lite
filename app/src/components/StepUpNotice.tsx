import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { STEP_UP_LOGIN_HREF } from "../auth/return-path";

// A sensitive account change refused for want of a recent sign-in (the
// backend's `requireRecentAuth`: ten minutes for email change and account
// deletion, 24 hours for API token create). The link is the SPA's step-up:
// sign-in with the email locked, and back to /account/security once the new
// link is opened (auth/return-path.ts).

export function StepUpNotice({ lead, className = "form-error" }: { lead?: ReactNode; className?: string }) {
  return (
    <p className={className} role="alert">
      {lead}
      {lead ? " " : null}
      <Link to={STEP_UP_LOGIN_HREF}>Request a fresh sign-in link</Link> to confirm a sensitive change.
    </p>
  );
}
