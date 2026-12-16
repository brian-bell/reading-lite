import { useQueryClient } from "@tanstack/react-query";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { confirmEmailChangeLink } from "../api/auth";
import { fetchIdentity } from "../api/client";
import { ApiError } from "../api/errors";
import { ACCOUNT_SECURITY_PATH } from "../auth/return-path";
import { completeSignIn } from "../auth/session";
import { whoamiQueryKey } from "../identity";
import { PageHeading } from "./PageHeading";

// The emailed link on /auth/verify. Only an email change mails one
// (purpose=email_change); sign-in mails a code instead (ADR 0001), so any other
// link here is an old sign-in link and the page sends the reader to /login.
// The credential is in the fragment, which never reaches the server, so the
// server renders the page with Continue held; the browser captures the
// fragment, removes it from the address bar, and redeems only on Continue.
// Confirming returns to the account page the change was asked for on.

const EMAIL_CHANGE_PURPOSE = "email_change";
const EMAIL_CHANGE_HINT = "Open this link in the signed-in browser that requested the email change.";

export interface VerifySearch {
  purpose?: string;
}

export function validateVerifySearch(search: Record<string, unknown>): VerifySearch {
  return { purpose: typeof search.purpose === "string" ? search.purpose : undefined };
}

export function VerifyPage({ purpose }: { purpose?: string }) {
  const queryClient = useQueryClient();
  const router = useRouter();
  const navigate = useNavigate();
  // null until the browser has read the fragment.
  const [credential, setCredential] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const redemptionId = useRef<string | null>(null);
  // The credential lives here and not in module state: this module is loaded
  // during server renders too, where a module-level value is shared by every
  // request, and single-use material must never outlive one (#384 review). A
  // ref survives the cleanup and re-run of a StrictMode remount, which is the
  // reason the captured value outlives the URL at all.
  const held = useRef("");

  useEffect(() => {
    const { pathname, search, hash, state } = router.history.location;
    const fromUrl = hash.replace(/^#/, "").trim();
    if (fromUrl !== "") held.current = fromUrl;
    setCredential(held.current);
    if (hash === "") return;
    // Through the router's history, so its location (and every link built from
    // it) drops the secret too.
    router.history.replace(`${pathname}${search}`, state);
  }, [router]);

  if (purpose !== EMAIL_CHANGE_PURPOSE) {
    return (
      <div className="page auth-page">
        <PageHeading>Sign in</PageHeading>
        <p className="auth-lede">Sign-in links no longer work. We email you a code to type instead.</p>
        <div className="form-actions">
          <a className="button button-primary" href="/login">
            Get a sign-in code
          </a>
        </div>
      </div>
    );
  }

  async function onContinue() {
    if (!credential) return;
    setBusy(true);
    setError(null);
    try {
      // An email change is gated on CSRF, and apiFetch takes that token from
      // the cached identity. Cache what this read returns rather than reading
      // past the cache, or a cold or errored whoami sends no token and the
      // backend answers 403 (#384 review).
      const identity = await fetchIdentity();
      queryClient.setQueryData(whoamiQueryKey, identity);
      if (!identity) {
        setError(EMAIL_CHANGE_HINT);
        return;
      }
      redemptionId.current ??= `clm_${crypto.randomUUID()}`;
      await confirmEmailChangeLink(queryClient, credential, redemptionId.current);
      held.current = "";
      if (!(await completeSignIn(queryClient))) throw new Error("failed to confirm the email change");
      await navigate({ href: ACCOUNT_SECURITY_PATH, replace: true });
    } catch (e) {
      if (e instanceof ApiError && (e.status === 401 || e.status === 403)) {
        setError(EMAIL_CHANGE_HINT);
        return;
      }
      setError(e instanceof Error ? e.message : "failed to confirm the email change");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="page auth-page">
      <PageHeading>Confirm email change</PageHeading>
      {credential === "" ? (
        <p className="auth-lede">
          This link is missing its secret. <a href={ACCOUNT_SECURITY_PATH}>Request the change again.</a>
        </p>
      ) : (
        <>
          <p className="auth-lede">Confirm to finish changing your sign-in email. This does nothing until you continue.</p>
          <div className="form-actions">
            <button
              type="button"
              className="button button-primary"
              disabled={credential === null || busy}
              onClick={() => void onContinue()}
            >
              Continue
            </button>
          </div>
        </>
      )}
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
