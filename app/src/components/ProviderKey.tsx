import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { accountViewOf, type AccountRefusal } from "../account-state";
import { connectProviderKey, removeProviderKey } from "../api/provider";
import { isUnauthorized } from "../api/errors";
import { needsProviderKey, whoamiQueryKey, type Identity } from "../identity";
import {
  keyGateOf,
  keyInputError,
  keyStateOf,
  providerIdOf,
  PROVIDERS,
  type KeyConnectOutcome,
  type KeyState,
  type ProviderId,
  type ProviderSettings,
} from "../provider";
import { useProviderStore } from "../provider-query";
import { expectedLayoutOf } from "../reading";
import { formatSessionTime } from "../sessions";
import { ConfirmDialog } from "./ConfirmDialog";
import { Icon } from "./Icon";
import { PendingLabel } from "./PendingLabel";
import { InlineNotice } from "./ReadingStates";
import { WORKERS_AI_EMBEDDINGS } from "../embedding-provider";

export const KEY_CONNECTED_SENTENCE = "Your key is connected. You can save readings now.";

type Failure = { kind: "offline" } | { kind: "server-error"; message: string };

export function failureOf(error: unknown): Failure | undefined {
  if (error === null || error === undefined || isUnauthorized(error)) return undefined;
  const view = accountViewOf<never>({ data: undefined, error, fetchStatus: "idle" });
  return view.kind === "server-error" ? view : { kind: "offline" };
}

export function isRefusal(outcome: { kind: string }): outcome is AccountRefusal {
  return outcome.kind === "forbidden" || outcome.kind === "account-changed";
}


const KEY_STATUS: Record<KeyState["kind"], string> = {
  missing: "Not connected",
  removed: "Removed",
  connected: "Connected",
  invalid: "Key not accepted",
};

type KeyFieldError = "empty" | "malformed" | "invalid_key" | "model_access";

/** What differs between the cards; everything else is said once, with the provider's name. */
interface KeyCopy {
  /** What the key does with this provider summarizing, and with another. */
  roles(summarizes: boolean, settings: ProviderSettings): readonly { term: string; detail: string }[];
  missing: string;
  modelAccess: string;
  invalid(summarizes: boolean): string;
  /** What a removal changes, in the dialog before it and the note after it. */
  removing(settings: ProviderSettings): string;
  removed(settings: ProviderSettings): string;
}

/** The provider whose key writes summaries now, named for a card that doesn't. */
function writer(settings: ProviderSettings): string {
  return PROVIDERS[settings.summarization_provider].name;
}

/**
 * An optional provider other than `except` whose key is connected: choosing it
 * resumes saving without an OpenAI key. Null when there is none.
 */
function otherActive(settings: ProviderSettings, except: ProviderId): string | null {
  const keys = { anthropic: settings.anthropic_credential, gemini: settings.gemini_credential } as const;
  for (const id of ["anthropic", "gemini"] as const) {
    if (id !== except && keys[id]?.status === "active") return PROVIDERS[id].name;
  }
  return null;
}

/** The way back to saving when the OpenAI key is missing: connect it, or choose a provider whose key is connected. */
function toKeepSaving(settings: ProviderSettings, except: ProviderId): string {
  const other = otherActive(settings, except);
  return other ? `Connect an OpenAI key or choose ${other} to keep saving.` : "Connect an OpenAI key to keep saving.";
}

/**
 * The cards for a provider that is optional beside OpenAI (Anthropic and
 * Gemini). With Workers AI embeddings, connecting the key alone chooses it.
 */
function optionalKeyCopy(provider: "anthropic" | "gemini", modelAccess: string): KeyCopy {
  const { name, model } = PROVIDERS[provider];
  return {
    roles: (summarizes, settings) => [
      {
        term: "Summaries",
        detail:
          summarizes || (WORKERS_AI_EMBEDDINGS && settings.summarization_provider === "openai" && settings.credential?.status !== "active")
            ? "Main ideas and comparisons"
            : `Not chosen; ${writer(settings)} writes them`,
      },
    ],
    missing: WORKERS_AI_EMBEDDINGS
      ? `Summarize with ${model} using your own ${name} key.`
      : `Optional. Summarize with ${model} using your own ${name} key. Embeddings still use your OpenAI key.`,
    modelAccess,
    invalid: (summarizes) =>
      summarizes
        ? "Replace it to keep summarizing. Saving is paused until the key is replaced."
        : `Replace it to keep summarizing with ${name}.`,
    removing: (settings) => {
      if (settings.summarization_provider !== provider) {
        return `Summaries already use ${writer(settings)}, so nothing else changes. Your readings and their summaries stay as they are.`;
      }
      return WORKERS_AI_EMBEDDINGS && settings.credential?.status !== "active"
        ? `Summaries go back to OpenAI, so saving waits until you connect an OpenAI key${otherActive(settings, provider) ? ` or choose ${otherActive(settings, provider)}` : ""}. Your readings and their summaries stay as they are.`
        : "New summaries go back to OpenAI, using your OpenAI key. Your readings and their summaries stay as they are.";
    },
    // The settings are the ones after the removal, so the writer is whoever the
    // reader's choice fell to or already was, not always OpenAI.
    removed: (settings) => {
      if (settings.summarization_provider !== "openai") {
        return `Your ${name} key was removed. Summaries use ${writer(settings)}. Your readings and their summaries stay as they are.`;
      }
      return WORKERS_AI_EMBEDDINGS && settings.credential?.status !== "active"
        ? `Your ${name} key was removed. ${toKeepSaving(settings, provider)} Your readings and their summaries stay as they are.`
        : `Your ${name} key was removed. Summaries use OpenAI. Your readings and their summaries stay as they are.`;
    },
  };
}

const KEY_COPY: Record<ProviderId, KeyCopy> = {
  openai: {
    roles: (summarizes, settings) => [
      {
        term: "Summaries",
        detail: summarizes ? "Main ideas and comparisons" : `${writer(settings)} writes them instead`,
      },
      ...(WORKERS_AI_EMBEDDINGS ? [] : [{ term: "Embeddings", detail: "Find related readings" }]),
    ],
    missing: WORKERS_AI_EMBEDDINGS
      ? `Summarize with ${PROVIDERS.openai.model} using your own OpenAI key.`
      : "Connect your OpenAI API key to prepare summaries, assess novelty, and find connections for the readings you save.",
    modelAccess:
      "This key can't use the models Reading Lite needs. Allow them for the key's project in OpenAI, then try again.",
    invalid: (summarizes) =>
      WORKERS_AI_EMBEDDINGS && !summarizes
        ? "Replace it to summarize with OpenAI again."
        : "Replace your key to resume summaries and connections.",
    removing: (settings) =>
      WORKERS_AI_EMBEDDINGS && settings.summarization_provider !== "openai"
        ? `Summaries already use ${writer(settings)}, so nothing else changes. Your readings and their summaries stay as they are.`
        : "New summaries, novelty checks, and connections stop until you connect an OpenAI key again. Your readings, their sources, and search stay as they are.",
    removed: (settings) =>
      WORKERS_AI_EMBEDDINGS && settings.summarization_provider !== "openai"
        ? `Your key was removed. Summaries use ${writer(settings)}. Your readings and their summaries stay as they are.`
        : `Your key was removed. Your readings, their sources, and search stay as they are. New summaries, novelty checks, and connections wait until you connect a key${WORKERS_AI_EMBEDDINGS && otherActive(settings, "openai") ? ` or choose ${otherActive(settings, "openai")}` : ""}.`,
  },
  anthropic: optionalKeyCopy(
    "anthropic",
    `This key can't use ${PROVIDERS.anthropic.model}, which Reading Lite summarizes with. Check the key's access in Anthropic, then try again.`,
  ),
  gemini: optionalKeyCopy(
    "gemini",
    `This key can't use ${PROVIDERS.gemini.model}, which Reading Lite summarizes with. Check that the key's project has the Gemini API enabled and billing turned on in Google AI Studio, then try again.`,
  ),
};

function keyFieldErrorText(provider: ProviderId, error: KeyFieldError): string {
  const { name } = PROVIDERS[provider];
  switch (error) {
    case "empty":
      return `Enter your ${name} API key.`;
    case "malformed":
      return "Paste the whole key, with no spaces.";
    case "invalid_key":
      return `${name} didn't accept this key. Check that you copied all of it, then try again.`;
    case "model_access":
      return KEY_COPY[provider].modelAccess;
  }
}

function keyFieldErrorOf(outcome: KeyConnectOutcome | undefined): KeyFieldError | null {
  if (outcome?.kind === "rejected") return outcome.reason;
  if (outcome?.kind === "invalid") return "malformed";
  return null;
}

/**
 * One provider's key: its state, connect or replace, and remove. Each key
 * connects, replaces, and removes on its own route (PROVIDERS), so the two
 * cards share nothing but the settings they both read.
 */
export function ProviderKeySection({
  provider,
  settings,
  next,
}: {
  provider: ProviderId;
  settings: ProviderSettings;
  next: ReactNode;
}) {
  const queryClient = useQueryClient();
  const store = useProviderStore();
  const identity = queryClient.getQueryData<Identity | null>(whoamiQueryKey);
  const expectedTenant = expectedLayoutOf(identity);
  const id = useId();
  const { name } = PROVIDERS[provider];
  const copy = KEY_COPY[provider];
  const headingId = `provider-key-heading-${provider}`;
  const [apiKey, setApiKey] = useState("");
  const [checkError, setCheckError] = useState<"empty" | "malformed" | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [removedHere, setRemovedHere] = useState(false);
  const [firstKey, setFirstKey] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const removeRef = useRef<HTMLButtonElement>(null);
  // The key on its way to the backend. Handed over here rather than as the
  // mutation's variables, which the mutation cache keeps after the request.
  const sending = useRef<string | null>(null);
  const state = keyStateOf(settings, provider, removedHere);
  const summarizes = settings.summarization_provider === provider;

  const connect = useMutation({
    mutationFn: () => {
      const key = sending.current ?? "";
      sending.current = null;
      return connectProviderKey(queryClient, provider, key, expectedTenant);
    },
    networkMode: "always",
    retry: 0,
    onSuccess: async (outcome) => {
      if (isRefusal(outcome)) {
        store.refused(outcome);
        return;
      }
      if (outcome.kind !== "saved") return;
      setApiKey("");
      const cached = queryClient.getQueryData<Identity | null>(whoamiQueryKey);
      // Only the key the gate named can clear it, or with Workers AI embeddings
      // either one; the connected settings say whether a key is still missing.
      const gated = WORKERS_AI_EMBEDDINGS || providerIdOf(cached?.provider_key_provider) === provider;
      if (needsProviderKey(cached) && gated) {
        const waitingOn = keyGateOf(outcome.settings);
        if (waitingOn === null) setFirstKey(true);
        // An in-flight whoami can land after this write and put the flag back.
        await queryClient.cancelQueries({ queryKey: whoamiQueryKey });
        queryClient.setQueryData<Identity | null>(whoamiQueryKey, (current) =>
          current ? { ...current, needs_provider_key: waitingOn !== null, provider_key_provider: waitingOn } : current,
        );
      }
      setRemovedHere(false);
      store.saved(outcome.settings);
    },
  });

  const remove = useMutation({
    mutationFn: () => removeProviderKey(queryClient, provider, expectedTenant),
    networkMode: "always",
    retry: 0,
    onSuccess: (outcome) => {
      if (isRefusal(outcome)) {
        store.refused(outcome);
        return;
      }
      if (outcome.kind !== "saved") return;
      setFirstKey(false);
      void queryClient.invalidateQueries({ queryKey: whoamiQueryKey });
      setRemovedHere(true);
      store.saved(outcome.settings);
    },
  });

  const busy = connect.isPending || remove.isPending;
  const fieldError = checkError ?? keyFieldErrorOf(connect.data);
  const connectFailure = failureOf(connect.error);
  const removeFailure = failureOf(remove.error);

  useEffect(() => {
    if (fieldError !== null) inputRef.current?.focus();
  }, [fieldError, connect.data]);

  function submit() {
    if (busy) return;
    const problem = keyInputError(apiKey);
    setCheckError(problem);
    remove.reset();
    connect.reset();
    if (problem !== null) return;
    sending.current = apiKey.trim();
    connect.mutate();
  }

  function openRemove() {
    if (busy) return;
    connect.reset();
    remove.reset();
    setConfirmRemove(true);
  }

  const hasKey = state.kind === "connected" || state.kind === "invalid";
  const alreadySent = `Requests already sent to ${name} may still finish and be charged to your ${name} account.`;
  return (
    <section className="account-section provider-card" aria-labelledby={headingId}>
      <div className="account-section-head">
        <div className="provider-name">
          <span className="provider-mark">
            <Icon name="sliders" size={22} />
          </span>
          <h2 id={headingId} className="account-section-title" tabIndex={-1}>
            {name}
          </h2>
        </div>
        <p className={`provider-status provider-status-${state.kind}`}>{KEY_STATUS[state.kind]}</p>
      </div>
      <dl className="provider-roles">
        {copy.roles(summarizes, settings).map((role) => (
          <div key={role.term}>
            <dt>{role.term}</dt>
            <dd>{role.detail}</dd>
          </div>
        ))}
      </dl>
      <KeyStateText provider={provider} state={state} settings={settings} alreadySent={alreadySent} />
      {firstKey && state.kind === "connected" ? next : null}
      {connectFailure ? (
        <InlineNotice
          message={
            connectFailure.kind === "offline"
              ? "You're offline. Your key wasn't saved."
              : "Something went wrong on our side. Your key wasn't saved."
          }
          onAction={submit}
        >
          {connectFailure.kind === "server-error" ? <p className="form-hint">{connectFailure.message}</p> : null}
        </InlineNotice>
      ) : null}
      {removeFailure ? (
        <InlineNotice
          message={
            removeFailure.kind === "offline"
              ? "You're offline. Your key wasn't removed."
              : "Something went wrong on our side. Your key wasn't removed."
          }
          onAction={openRemove}
        >
          {removeFailure.kind === "server-error" ? <p className="form-hint">{removeFailure.message}</p> : null}
        </InlineNotice>
      ) : null}
      {connect.data?.kind === "provider-unavailable" ? (
        <p className="form-error" role="alert">
          We couldn't reach {name} to check your key, so it wasn't saved. Try again in a moment.
        </p>
      ) : null}
      <form
        className="provider-key-form"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <div className="field">
          <label className="field-label" htmlFor={`${id}-key`}>
            {hasKey ? "New API key" : "API key"}
          </label>
          <input
            id={`${id}-key`}
            ref={inputRef}
            className="text-input"
            type="password"
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            value={apiKey}
            onChange={(event) => {
              setApiKey(event.currentTarget.value);
              setCheckError(null);
            }}
            aria-invalid={fieldError !== null ? true : undefined}
            aria-describedby={fieldError !== null ? `${id}-key-error` : `${id}-key-hint`}
          />
          {fieldError !== null ? (
            <p id={`${id}-key-error`} className="field-error">
              {keyFieldErrorText(provider, fieldError)}
            </p>
          ) : (
            <p id={`${id}-key-hint`} className="form-hint">
              Reading Lite checks the key with {name} before saving it.
            </p>
          )}
        </div>
        <div className="form-actions">
          <button type="submit" className="button button-primary" disabled={busy}>
            <PendingLabel
              label={hasKey ? "Replace key" : "Connect key"}
              pending="Checking key…"
              isPending={connect.isPending}
            />
          </button>
          {hasKey ? (
            <button type="button" className="button" ref={removeRef} onClick={openRemove} disabled={busy}>
              <PendingLabel label="Remove key…" pending="Removing…" isPending={remove.isPending} />
            </button>
          ) : null}
        </div>
      </form>
      {confirmRemove ? (
        <ConfirmDialog
          title={`Remove your ${name} key?`}
          confirmLabel="Remove key"
          onConfirm={() => {
            if (!busy) remove.mutate();
          }}
          onClose={() => setConfirmRemove(false)}
          returnFocus={() => removeRef.current}
        >
          <p>{copy.removing(settings)}</p>
          <p>{alreadySent}</p>
        </ConfirmDialog>
      ) : null}
    </section>
  );
}

/**
 * Who pays and how keys are kept, said once wherever key cards are: under
 * the cards on the provider page, and under onboarding's key cards.
 */
export function KeyTerms() {
  return (
    <>
      <p className="provider-text">
        <strong>You pay your AI providers.</strong> Requests made with your keys are billed to your own provider
        accounts. Reading Lite's hosting limits, such as how many readings you can save, are separate and don't change
        with your keys.
      </p>
      <p className="provider-text">
        Keys are stored encrypted and decrypted on the server only to process your readings. Reading Lite shows only
        their last four characters, and never keeps them in your browser.
      </p>
    </>
  );
}

function KeyStateText({
  provider,
  state,
  settings,
  alreadySent,
}: {
  provider: ProviderId;
  state: KeyState;
  settings: ProviderSettings;
  alreadySent: string;
}) {
  const { name } = PROVIDERS[provider];
  const copy = KEY_COPY[provider];
  switch (state.kind) {
    case "missing":
      return <p className="provider-text">{copy.missing}</p>;
    case "connected":
      return (
        <p className="provider-text">
          Key ending in <strong className="provider-last-four">{state.lastFour}</strong>
          {state.validatedAtMs !== null ? `, checked ${formatSessionTime(state.validatedAtMs)}` : null}.
        </p>
      );
    case "invalid":
      return (
        <p className="provider-text provider-text-warning">
          {name} no longer accepts the key ending in <strong className="provider-last-four">{state.lastFour}</strong>.{" "}
          {copy.invalid(settings.summarization_provider === provider)}
        </p>
      );
    case "removed":
      return (
        <div className="provider-removed">
          <p className="provider-text">{copy.removed(settings)}</p>
          <p className="provider-text">{alreadySent}</p>
        </div>
      );
  }
}
