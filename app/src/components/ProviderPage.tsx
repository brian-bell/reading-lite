import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useId, useRef, useState } from "react";
import { accountViewOf, type AccountView } from "../account-state";
import { saveProviderPreferences } from "../api/provider";
import { whoamiQueryKey, type Identity } from "../identity";
import {
  capFromDollars,
  dollarsOf,
  formatUsd,
  credentialOf,
  type CapInput,
  type Effort,
  PROVIDERS,
  providerQueryKey,
  type PreferencesBody,
  type PreferencesSaveOutcome,
  type ProviderId,
  type ProviderSettings,
  type ProviderUsage,
} from "../provider";
import {
  providerQueryOptions,
  providerTokenUsageQueryOptions,
  providerUsageQueryOptions,
  useProviderStore,
} from "../provider-query";
import { expectedLayoutOf } from "../reading";
import { formatSessionTime } from "../sessions";
import type { TokenUsage } from "../token-usage";
import { TokenUsageList } from "./TokenUsageList";
import { BackToLibrary } from "./BackToLibrary";
import { PageHeading, PageStateFocus } from "./PageHeading";
import { KEY_CONNECTED_SENTENCE, KeyTerms, ProviderKeySection, failureOf, isRefusal } from "./ProviderKey";
import {
  AccountChanged,
  Forbidden,
  InlineNotice,
  LoadingRegion,
  OfflineNotice,
  ServerError,
} from "./ReadingStates";

// The provider page (reading-lite-gh341.8; ADR 0004). The OpenAI key, the
// optional Anthropic and Gemini keys and which of the three summarizes
// (gh341.15), summary effort, and the daily spending limit with today's charges. Fetched in the
// browser only, like the account page (ADR 0003). Nothing on this page needs a
// recent sign-in.
//
// A 403 or 412 from any read or write is the whole page's state, as it is on
// the account page; a failed write stays in its own section.

const SUMMARIES_HEADING_ID = "provider-summaries-heading";
const SPENDING_HEADING_ID = "provider-spending-heading";

const EFFORT_OPTIONS: readonly { value: Effort; label: string }[] = [
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High (default)" },
];

type PageView =
  | { kind: "forbidden" }
  | { kind: "account-changed"; actingTenant?: string }
  | { kind: "server-error"; message: string }
  | { kind: "loading" }
  | { kind: "offline"; settings?: ProviderSettings }
  | { kind: "ready"; settings: ProviderSettings };

/** A refusal from any read is the page's; so is a failed settings read. */
function pageViewOf(settings: AccountView<ProviderSettings>, ...others: AccountView<unknown>[]): PageView {
  const reads: AccountView<unknown>[] = [settings, ...others];
  for (const view of reads) {
    if (view.kind === "forbidden") return { kind: "forbidden" };
  }
  for (const view of reads) {
    if (view.kind === "account-changed") return view;
  }
  if (settings.kind === "offline") {
    return settings.value === undefined ? { kind: "offline" } : { kind: "offline", settings: settings.value };
  }
  if (settings.kind === "ready") return { kind: "ready", settings: settings.value };
  return settings;
}

export function ProviderPage() {
  const queryClient = useQueryClient();
  const identity = queryClient.getQueryData<Identity | null>(whoamiQueryKey);
  const settingsQuery = useQuery(providerQueryOptions(queryClient, identity));
  const usageQuery = useQuery(providerUsageQueryOptions(queryClient, identity));
  const tokensQuery = useQuery(providerTokenUsageQueryOptions(queryClient, identity));

  const settingsView = accountViewOf({
    data: settingsQuery.data,
    error: settingsQuery.error,
    fetchStatus: settingsQuery.fetchStatus,
  });
  const usageView = accountViewOf({
    data: usageQuery.data,
    error: usageQuery.error,
    fetchStatus: usageQuery.fetchStatus,
  });
  const tokensView = accountViewOf({
    data: tokensQuery.data,
    error: tokensQuery.error,
    fetchStatus: tokensQuery.fetchStatus,
  });
  const view = pageViewOf(settingsView, usageView, tokensView);
  const retry = () => void settingsQuery.refetch();

  switch (view.kind) {
    case "forbidden":
      return (
        <PageStateFocus kind={view.kind}>
          <Forbidden>
            <div className="form-actions">
              <BackToLibrary className="button" />
            </div>
          </Forbidden>
        </PageStateFocus>
      );
    case "account-changed":
      return (
        <PageStateFocus kind={view.kind}>
          <AccountChanged actingTenant={view.actingTenant} />
        </PageStateFocus>
      );
    case "server-error":
      return (
        <PageStateFocus kind={view.kind}>
          <ServerError message={view.message} onRetry={retry} />
        </PageStateFocus>
      );
  }
  const settings = view.kind === "ready" || view.kind === "offline" ? view.settings : undefined;
  return (
    <PageStateFocus kind="sections">
      <div className="page account-page provider-page">
        <PageHeading>Provider</PageHeading>
        <p className="provider-intro">
          Connect an AI provider to prepare summaries, assess novelty, and find connections. Reading your saved
          library does not need an active key.
        </p>
        <div className="provider-terms">
          <KeyTerms />
        </div>
        {view.kind === "loading" ? <LoadingRegion /> : null}
        {view.kind === "offline" ? <OfflineNotice onRetry={retry} /> : null}
        {settings ? (
          <div className="account-sections">
            <ProviderKeySection provider="openai" settings={settings} next={<FirstKeyNextStep />} />
            <ProviderKeySection provider="anthropic" settings={settings} next={<FirstKeyNextStep />} />
            <ProviderKeySection provider="gemini" settings={settings} next={<FirstKeyNextStep />} />
            <SummariesSection settings={settings} />
            <SpendingSection
              settings={settings}
              usage={usageView}
              onRetryUsage={() => void usageQuery.refetch()}
            />
            <TokenUsageSection tokens={tokensView} onRetry={() => void tokensQuery.refetch()} />
          </div>
        ) : null}
      </div>
    </PageStateFocus>
  );
}

function FirstKeyNextStep() {
  return (
    <aside className="callout callout-enter" aria-label="Next step">
      <p>{KEY_CONNECTED_SENTENCE}</p>
      <Link to="/save" className="button button-primary">
        Save a reading
      </Link>
    </aside>
  );
}

/** A preferences save's failure: thrown (offline, server) or refused as invalid. */
function saveFailureMessage(failure: NonNullable<ReturnType<typeof failureOf>>, what: string): string {
  return failure.kind === "offline"
    ? `You're offline. ${what} wasn't saved.`
    : `Something went wrong on our side. ${what} wasn't saved.`;
}

function usePreferencesSave() {
  const queryClient = useQueryClient();
  const store = useProviderStore();
  const identity = queryClient.getQueryData<Identity | null>(whoamiQueryKey);
  const expectedTenant = expectedLayoutOf(identity);
  return useMutation({
    mutationFn: (body: PreferencesBody): Promise<PreferencesSaveOutcome> =>
      saveProviderPreferences(queryClient, body, expectedTenant),
    networkMode: "always",
    retry: 0,
    onSuccess: (outcome, body) => {
      if (isRefusal(outcome)) store.refused(outcome);
      else if (outcome.kind === "saved") {
        store.saved(outcome.settings);
        // Which key a save waits for follows the choice, and only the backend
        // knows whether it requires a key at all, so identity is read again.
        if (body.summarization_provider !== undefined) {
          void queryClient.invalidateQueries({ queryKey: whoamiQueryKey });
        }
      } else if (outcome.kind === "key-required") {
        // The page offered the provider because its key looked active here; the
        // backend says it no longer is, so the cards are read again.
        void queryClient.invalidateQueries({ queryKey: providerQueryKey(identity?.user_id ?? "") });
      }
    },
  });
}

/**
 * Who summarizes, then how hard: the choice and effort are each saved as they
 * change, as the notification settings are. While a save is in flight, or
 * after one failed, a control shows what the reader asked for rather than
 * snapping back. Effort applies to OpenAI and Anthropic; Gemini runs at one fixed level.
 */
function SummariesSection({ settings }: { settings: ProviderSettings }) {
  return (
    <section className="account-section" aria-labelledby={SUMMARIES_HEADING_ID}>
      <h2 id={SUMMARIES_HEADING_ID} className="account-section-title" tabIndex={-1}>
        Summaries
      </h2>
      <p className="provider-text">
        The provider you choose writes each summary and decides how readings connect and where they disagree.{" "}
        Search and related readings need no provider key. A change applies to readings processed after it.
      </p>
      <ProviderChoice settings={settings} />
      <EffortChoice settings={settings} />
    </section>
  );
}

const PROVIDER_ORDER: readonly ProviderId[] = ["openai", "anthropic", "gemini"];

function withArticle(provider: ProviderId): string {
  const { name } = PROVIDERS[provider];
  return provider === "gemini" ? `a ${name}` : `an ${name}`;
}

/**
 * What an option says after its model: why it can't be chosen yet, or, when
 * it is the choice and its key can't be used, the two ways on. Only an option
 * that isn't the choice is disabled: a checked, disabled radio reads as if
 * nothing were chosen.
 */
function providerNoteOf(settings: ProviderSettings, provider: ProviderId): { text: string; disabled: boolean } | null {
  const status = credentialOf(settings, provider)?.status;
  if (status === "active") return null;
  const { name } = PROVIDERS[provider];
  if (settings.summarization_provider === provider) {
    const other = provider === "openai" ? "another provider" : "OpenAI";
    const act = status === "invalid" ? `replace your ${name}` : `connect ${withArticle(provider)}`;
    return { text: `Saving is paused until you ${act} key or choose ${other}.`, disabled: false };
  }
  return {
    text: status === "invalid" ? `Replace your ${name} key first.` : `Connect ${withArticle(provider)} key first.`,
    disabled: true,
  };
}

function ProviderChoice({ settings }: { settings: ProviderSettings }) {
  const id = useId();
  const save = usePreferencesSave();
  const failure = failureOf(save.error);
  const unsaved = save.isPending || failure !== undefined ? save.variables?.summarization_provider : undefined;
  const shown = unsaved ?? settings.summarization_provider;
  const refused = save.data?.kind === "key-required" ? save.data.provider : null;
  return (
    <fieldset className="provider-choice" disabled={save.isPending}>
      <legend className="field-label">Summaries use</legend>
      {failure ? (
        <InlineNotice
          message={saveFailureMessage(failure, "Your choice")}
          onAction={() => {
            if (save.variables !== undefined) save.mutate(save.variables);
          }}
        >
          {failure.kind === "server-error" ? <p className="form-hint">{failure.message}</p> : null}
          <button type="button" className="button" onClick={() => save.reset()}>
            Discard
          </button>
        </InlineNotice>
      ) : null}
      {refused !== null || save.data?.kind === "invalid" ? (
        <p className="form-error" role="alert">
          Your choice wasn't saved.{" "}
          {refused !== null ? `Connect ${withArticle(refused)} key first.` : "Choose OpenAI, Anthropic, or Gemini."}
        </p>
      ) : null}
      {PROVIDER_ORDER.map((provider) => {
        const note = providerNoteOf(settings, provider);
        const hintId = `${id}-${provider}-hint`;
        return (
          <label key={provider} className="provider-choice-option">
            <input
              type="radio"
              name={`${id}-provider`}
              value={provider}
              checked={shown === provider}
              disabled={note?.disabled === true}
              aria-describedby={hintId}
              onChange={() => {
                save.reset();
                save.mutate({ summarization_provider: provider });
              }}
            />
            <span className="provider-choice-text">
              <span className="provider-choice-name">{PROVIDERS[provider].name}</span>
              <span id={hintId} className="form-hint">
                {PROVIDERS[provider].model}
                {provider === "openai" ? " (default)" : null}
                {note !== null ? `. ${note.text}` : null}
              </span>
            </span>
          </label>
        );
      })}
    </fieldset>
  );
}

function EffortChoice({ settings }: { settings: ProviderSettings }) {
  const id = useId();
  const save = usePreferencesSave();
  const failure = failureOf(save.error);
  const unsaved = save.isPending || failure !== undefined ? save.variables?.effort : undefined;
  const shown = unsaved ?? settings.effort;
  // Gemini runs at one fixed thinking level, so there is nothing to choose.
  if (settings.summarization_provider === "gemini") {
    return (
      <p className="provider-text">
        {PROVIDERS.gemini.model} always works at a medium thinking level, so effort doesn't apply while Gemini writes
        your summaries. Your effort setting returns if you choose another provider.
      </p>
    );
  }
  return (
    <>
      <p className="provider-text">
        Effort is how hard {PROVIDERS[settings.summarization_provider].name} works on each summary. Higher effort
        gives more careful summaries and costs more per reading.
      </p>
      {failure ? (
        <InlineNotice
          message={saveFailureMessage(failure, "Your change")}
          onAction={() => {
            if (save.variables !== undefined) save.mutate(save.variables);
          }}
        >
          {failure.kind === "server-error" ? <p className="form-hint">{failure.message}</p> : null}
          <button type="button" className="button" onClick={() => save.reset()}>
            Discard
          </button>
        </InlineNotice>
      ) : null}
      {save.data?.kind === "invalid" ? (
        <p className="form-error" role="alert">
          Your change wasn't saved. Choose low, medium, or high.
        </p>
      ) : null}
      <div className="field provider-effort-field">
        <label className="field-label" htmlFor={`${id}-effort`}>
          Effort
        </label>
        <select
          id={`${id}-effort`}
          className="text-input"
          value={shown}
          disabled={save.isPending}
          onChange={(event) => {
            save.reset();
            save.mutate({ effort: event.currentTarget.value as Effort });
          }}
        >
          {EFFORT_OPTIONS.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </div>
    </>
  );
}

type CapFieldError = Exclude<CapInput["kind"], "cap">;

function capErrorText(error: CapFieldError, operatorMicrodollars: number): string {
  if (error === "zero") return "Enter an amount more than $0.";
  if (error === "above") {
    return `Your limit can't be higher than Reading Lite's daily limit of ${formatUsd(operatorMicrodollars)}.`;
  }
  return "Enter an amount in dollars, like 1.50.";
}

/**
 * The reader's daily limit, which may only be lower than Reading Lite's own,
 * and today's charges against it. Charges come from the spend guard and can
 * be missing on their own; the limit still saves without them.
 */
function SpendingSection({
  settings,
  usage,
  onRetryUsage,
}: {
  settings: ProviderSettings;
  usage: AccountView<ProviderUsage>;
  onRetryUsage: () => void;
}) {
  const id = useId();
  const save = usePreferencesSave();
  const own = settings.daily_spend_cap_microdollars;
  const operator = settings.operator_daily_spend_microdollars;
  const [text, setText] = useState(() => dollarsOf(settings.effective_daily_spend_microdollars));
  const [checkError, setCheckError] = useState<CapFieldError | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  // The stored limit moved (a save here, or a read after one elsewhere): the
  // field starts from it again.
  const effective = settings.effective_daily_spend_microdollars;
  useEffect(() => setText(dollarsOf(effective)), [effective]);

  const fieldError: CapFieldError | null =
    checkError ?? (save.data?.kind === "cap-above" ? "above" : save.data?.kind === "invalid" ? "invalid" : null);
  const failure = failureOf(save.error);

  useEffect(() => {
    if (fieldError !== null) inputRef.current?.focus();
  }, [fieldError, save.data]);

  function submit() {
    if (save.isPending) return;
    const cap = capFromDollars(text, operator);
    save.reset();
    if (cap.kind !== "cap") {
      setCheckError(cap.kind);
      return;
    }
    setCheckError(null);
    save.mutate({ daily_spend_cap_microdollars: cap.microdollars });
  }

  // Retry sends the change that failed: a new cap, or putting the default back.
  function retrySave() {
    if (save.variables !== undefined) save.mutate(save.variables);
  }

  function useDefault() {
    if (save.isPending) return;
    setCheckError(null);
    save.reset();
    save.mutate({ daily_spend_cap_microdollars: null });
  }

  const saved = save.data?.kind === "saved";
  return (
    <section className="account-section" aria-labelledby={SPENDING_HEADING_ID}>
      <h2 id={SPENDING_HEADING_ID} className="account-section-title" tabIndex={-1}>
        Daily spending limit
      </h2>
      <UsageLine usage={usage} onRetry={onRetryUsage} />
      <p className="provider-text">
        Reading Lite stops sending requests with your keys for the day once charges reach your limit. Charges count
        every provider, and requests still running at their most, so they can read higher than your providers' bills.
      </p>
      {failure ? (
        <InlineNotice message={saveFailureMessage(failure, "Your limit")} onAction={retrySave}>
          {failure.kind === "server-error" ? <p className="form-hint">{failure.message}</p> : null}
        </InlineNotice>
      ) : null}
      <form
        className="provider-cap-form"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <div className="field">
          <label className="field-label" htmlFor={`${id}-cap`}>
            Daily limit in US dollars
          </label>
          <input
            id={`${id}-cap`}
            ref={inputRef}
            className="text-input provider-cap-input"
            type="text"
            inputMode="decimal"
            autoComplete="off"
            value={text}
            onChange={(event) => {
              setText(event.currentTarget.value);
              setCheckError(null);
              if (save.data !== undefined) save.reset();
            }}
            aria-invalid={fieldError !== null ? true : undefined}
            aria-describedby={fieldError !== null ? `${id}-cap-error` : `${id}-cap-hint`}
          />
          {fieldError !== null ? (
            <p id={`${id}-cap-error`} className="field-error">
              {capErrorText(fieldError, operator)}
            </p>
          ) : (
            <p id={`${id}-cap-hint`} className="form-hint">
              Up to Reading Lite's daily limit of {formatUsd(operator)}. Resets at midnight UTC.
            </p>
          )}
        </div>
        <div className="form-actions">
          <button type="submit" className="button button-primary" disabled={save.isPending}>
            Save limit
          </button>
          {own !== null ? (
            <button type="button" className="button" onClick={useDefault} disabled={save.isPending}>
              Use Reading Lite's limit
            </button>
          ) : null}
        </div>
      </form>
      {/* Always in the page, so the confirmation is announced when it arrives. */}
      <p className="form-status" role="status">
        {saved ? `Daily limit saved: ${formatUsd(effective)}.` : null}
      </p>
    </section>
  );
}

const TOKEN_USAGE_HEADING_ID = "provider-token-usage-heading";

/** Last 30 UTC days of model tokens, by step and model; read once on open. */
function TokenUsageSection({ tokens, onRetry }: { tokens: AccountView<TokenUsage>; onRetry: () => void }) {
  let body: React.ReactNode = null;
  switch (tokens.kind) {
    case "loading":
      body = <LoadingRegion />;
      break;
    case "server-error":
      body = <InlineNotice message="Token usage isn't available right now." onAction={onRetry} />;
      break;
    case "ready":
    case "offline":
      if (tokens.value === undefined) break;
      body =
        tokens.value.rows.length === 0 ? (
          <p className="provider-text">No model calls in the last 30 days.</p>
        ) : (
          <TokenUsageList rows={tokens.value.rows} label="Token usage by step and model" />
        );
      break;
    default:
      // A refusal is the page's (pageViewOf).
      break;
  }
  return (
    <section className="account-section" aria-labelledby={TOKEN_USAGE_HEADING_ID}>
      <h2 id={TOKEN_USAGE_HEADING_ID} className="account-section-title" tabIndex={-1}>
        Token usage
      </h2>
      <p className="provider-text">
        Tokens your readings used in the last 30 days (UTC days), by step and model, as providers reported them.
        Local embeddings report no tokens. Charged is what counts against your limit, which can read higher than a
        provider's bill.
      </p>
      {body}
    </section>
  );
}

function UsageLine({ usage, onRetry }: { usage: AccountView<ProviderUsage>; onRetry: () => void }) {
  switch (usage.kind) {
    case "loading":
      return <LoadingRegion className="provider-usage" />;
    case "server-error":
      return <InlineNotice message="Today's charges aren't available right now." onAction={onRetry} />;
    case "ready":
    case "offline":
      if (usage.value === undefined) return null;
      return (
        <p className="provider-usage">
          Today: <strong>{formatUsd(usage.value.charged_microdollars)}</strong> of your{" "}
          {formatUsd(usage.value.effective_daily_spend_microdollars)} limit. Resets{" "}
          {formatSessionTime(usage.value.reset_at_ms)}.
        </p>
      );
    default:
      // A refusal is the page's (pageViewOf).
      return null;
  }
}
