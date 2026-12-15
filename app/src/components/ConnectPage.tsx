import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useId, useState } from "react";
import { ACCOUNT_SECURITY_PATH, CONNECT_PATH, loginHref } from "../auth/return-path";
import { fetchConnectRequest, sendConsent } from "../api/oauth";
import { isUnauthorized, NetworkError } from "../api/errors";
import { whoamiQueryOptions } from "../identity-query";
import { connectRequestQueryKey, SCOPE_WORDS, type ConnectRequest, type ConsentOutcome } from "../oauth";
import { expectedLayoutOf } from "../reading";
import { PageHeading } from "./PageHeading";
import { AccountChanged, Forbidden, InlineNotice, LoadingRegion, OfflineNotice, ServerError } from "./ReadingStates";
import { StepUpNotice } from "./StepUpNotice";

// The approve page of ReadingLite's OAuth server (ADR 0007). It names the app
// and, in bold, where the key goes (a website, or an app named by its scheme), lists the permissions the app asked
// for, all ticked, and sends the person's choice to the backend, which answers
// with where the app is waiting. A key is only minted later, when the app
// exchanges the code, so approving here never shows a key.

function InvalidRequest() {
  return (
    <div className="page auth-page">
      <PageHeading>This connection can't be approved.</PageHeading>
      <p className="auth-lede">The link is not valid, or it is more than ten minutes old. Start the connection again from the app.</p>
    </div>
  );
}

export function ConnectPage({ request }: { request: string | undefined }) {
  const queryClient = useQueryClient();
  const whoami = useQuery(whoamiQueryOptions());
  const identity = whoami.data;
  const expectedTenant = expectedLayoutOf(identity);
  const read = useQuery({
    queryKey: connectRequestQueryKey(identity?.user_id ?? "", request ?? ""),
    queryFn: () => fetchConnectRequest(queryClient, request ?? "", expectedTenant),
    enabled: request !== undefined && identity != null,
    staleTime: Infinity,
    retry: false,
  });

  // A retry that finds the person signed out goes to sign-in and returns to
  // this same signed request.
  const signedOut = whoami.isSuccess && whoami.data === null;
  useEffect(() => {
    if (signedOut && request !== undefined) {
      window.location.assign(loginHref(`${CONNECT_PATH}?request=${encodeURIComponent(request)}`));
    }
  }, [signedOut, request]);

  if (request === undefined) return <InvalidRequest />;
  if (signedOut) return <LoadingRegion />;
  // Identity that could not be read is never a sign-out: keep the request and
  // offer a retry, as the sign-in page does.
  if (whoami.isError) {
    return (
      <div className="page auth-page">
        <PageHeading>Connect an app</PageHeading>
        <p className="auth-lede">We couldn’t check whether you’re signed in.</p>
        <div className="form-actions">
          <button type="button" className="button" onClick={() => void whoami.refetch()}>
            Retry
          </button>
        </div>
      </div>
    );
  }
  if (read.isPending) {
    return (
      <div className="page auth-page">
        <PageHeading>Connect an app</PageHeading>
        <LoadingRegion />
      </div>
    );
  }
  if (read.isError) {
    if (read.error instanceof NetworkError && read.error.offline) return <OfflineNotice onRetry={() => void read.refetch()} />;
    return <ServerError message="The connection request could not be read." onRetry={() => void read.refetch()} />;
  }
  const outcome = read.data;
  if (outcome.kind === "invalid") return <InvalidRequest />;
  if (outcome.kind === "forbidden") return <Forbidden />;
  if (outcome.kind === "account-changed") return <AccountChanged actingTenant={outcome.actingTenant} />;
  return <Approve request={request} details={outcome.request} expectedTenant={expectedTenant} />;
}

function Approve({
  request,
  details,
  expectedTenant,
}: {
  request: string;
  details: ConnectRequest;
  expectedTenant: string | undefined;
}) {
  const queryClient = useQueryClient();
  const id = useId();
  const [ticked, setTicked] = useState<ReadonlySet<string>>(() => new Set(details.scopes));
  const [problem, setProblem] = useState<"none-ticked" | null>(null);
  const [leaving, setLeaving] = useState(false);

  const send = useMutation({
    mutationFn: (decision: "allow" | "deny"): Promise<ConsentOutcome> =>
      sendConsent(
        queryClient,
        { request, decision, ...(decision === "allow" ? { scopes: details.scopes.filter((s) => ticked.has(s)) } : {}) },
        expectedTenant,
      ),
    networkMode: "always",
    retry: 0,
    onSuccess: (outcome) => {
      if (outcome.kind === "redirect") {
        setLeaving(true);
        window.location.assign(outcome.url);
      }
    },
  });

  const outcome = send.data;
  if (outcome?.kind === "account-changed") return <AccountChanged actingTenant={outcome.actingTenant} />;
  if (outcome?.kind === "forbidden") return <Forbidden />;
  if (outcome?.kind === "invalid") return <InvalidRequest />;

  const failure = send.error == null || isUnauthorized(send.error) ? undefined : send.error;
  const needsFreshSignIn = !details.recent_auth || outcome?.kind === "step-up";
  const atLimit = details.at_key_limit || outcome?.kind === "limit";
  const busy = send.isPending || leaving;

  function allow() {
    if (busy || needsFreshSignIn || atLimit) return;
    if (ticked.size === 0) {
      setProblem("none-ticked");
      return;
    }
    setProblem(null);
    send.reset();
    send.mutate("allow");
  }

  function toggle(scope: string) {
    setTicked((current) => {
      const next = new Set(current);
      if (next.has(scope)) next.delete(scope);
      else next.add(scope);
      return next;
    });
    setProblem(null);
  }

  return (
    <div className="page auth-page connect-page">
      <PageHeading>Connect {details.client_name} to Reading Lite</PageHeading>
      <p className="auth-lede">
        {details.client_name} is asking for access to your library. If you allow it, it receives an API key at{" "}
        <strong>{details.destination}</strong>. The key works for 90 days, and you can revoke it from your account.
      </p>
      <p className="auth-lede">
        Like any Reading Lite API key, it can also read your account email and list or revoke your browser sign-ins.
      </p>
      {needsFreshSignIn ? (
        <StepUpNotice
          lead="Connecting an app creates an API key, which needs a sign-in from the last 24 hours."
          next={`${CONNECT_PATH}?request=${encodeURIComponent(request)}`}
        />
      ) : null}
      {atLimit ? (
        <p className="form-error" role="alert">
          This account has 10 active API keys. <Link to={ACCOUNT_SECURITY_PATH}>Revoke one on your account page</Link>, then
          start the connection again.
        </p>
      ) : null}
      {failure ? (
        <InlineNotice
          message={
            failure instanceof NetworkError && failure.offline
              ? "You're offline. Nothing was approved."
              : "Something went wrong on our side. Nothing was approved."
          }
          onAction={() => send.reset()}
        />
      ) : null}
      <form
        noValidate
        aria-labelledby={`${id}-scopes`}
        onSubmit={(event) => {
          event.preventDefault();
          allow();
        }}
      >
        <fieldset className="token-scopes" disabled={busy}>
          <legend className="field-label" id={`${id}-scopes`}>
            {details.client_name} will be able to
          </legend>
          {details.scopes.map((scope) => (
            <label key={scope} className="settings-toggle">
              <input type="checkbox" checked={ticked.has(scope)} onChange={() => toggle(scope)} />
              {SCOPE_WORDS[scope] ?? scope}
            </label>
          ))}
          {problem === "none-ticked" ? (
            <p className="field-error" role="alert">
              Tick at least one permission, or cancel.
            </p>
          ) : null}
        </fieldset>
        <div className="form-actions">
          <button type="submit" className="button button-primary" disabled={busy || needsFreshSignIn || atLimit}>
            {leaving ? "Returning to the app…" : "Allow"}
          </button>
          <button type="button" className="button" disabled={busy} onClick={() => send.mutate("deny")}>
            Cancel
          </button>
        </div>
      </form>
    </div>
  );
}
