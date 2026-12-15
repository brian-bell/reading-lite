import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { NetworkError } from "../api/errors";
import { parseCardParam, serializeCardCookie } from "../cards";
import { whoamiQueryKey, type Identity } from "../identity";
import type { LibraryRow } from "../library";
import { libraryBadge } from "../library-card";
import { libraryQueryOptions } from "../library-query";
import { originReturnState } from "../library-return";
import { snapOffset } from "../library-search";
import { libraryViewOf } from "../library-state";
import { hostnameOf, noveltyLabel, savedOn } from "../reading-presentation";
import { readingQueryOptions } from "../reading-query";
import { librarySchedule } from "../status-refresh";
import { relationshipCount } from "../threads";
import { ExternalLink } from "./ExternalLink";
import { Icon } from "./Icon";
import { EmptyLibrary, libraryWatchKeyOf, useGraphRefreshOnSettle } from "./LibraryPage";
import { PageHeading, PageStateFocus } from "./PageHeading";
import { ReadingSummary } from "./ReadingSummary";
import { AccountChanged, Forbidden, InlineNotice, LoadingRegion, OfflineNotice, ServerError } from "./ReadingStates";
import { useStatusWatch } from "./use-status-watch";

// One reading per card, a native scroll-snap track with a slot for every
// reading. Only the current card and its neighbours have content, so the
// track stays cheap at thousands of readings. The browser owns the gesture;
// this reads where it settled (`scrollend`, with a debounced `scroll` for
// Safari before 26.2) and writes it to `?card=` and the rl_card cookie.
// Cards are not read on the server past the current slot: scrollLeft is
// unknown there, so a layout effect positions the track after mount.

const useIsomorphicLayoutEffect = typeof document === "undefined" ? useEffect : useLayoutEffect;
const SETTLE_DEBOUNCE_MS = 120;

function saveHeader(collapsed: boolean) {
  const secure = window.location.protocol === "https:" ? "; Secure" : "";
  document.cookie = collapsed
    ? `rl_cards_nav=; Path=/; Max-Age=0; SameSite=Lax${secure}`
    : `rl_cards_nav=open; Path=/; Max-Age=31536000; SameSite=Lax${secure}`;
}

export function CardsPage({ search, headerCollapsed }: { search: { card?: string }; headerCollapsed: boolean }) {
  const [collapsed, setCollapsed] = useState(headerCollapsed);
  const pageRef = useRef<HTMLDivElement>(null);
  const toggled = useRef(0);
  const openedToLeave = useRef(false);
  function toggleHeader() {
    toggled.current = pageRef.current!.getBoundingClientRect().top;
    openedToLeave.current = collapsed;
    saveHeader(!collapsed);
    setCollapsed(!collapsed);
  }
  const first = useRef(true);
  useIsomorphicLayoutEffect(() => {
    if (first.current) { first.current = false; return; }
    window.scrollTo(0, 0);
    const el = pageRef.current!;
    const by = toggled.current - el.getBoundingClientRect().top;
    if (by === 0 || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    el.animate([{ transform: `translateY(${by}px)` }, { transform: "none" }], { duration: 180, easing: "ease-out" });
  }, [collapsed]);
  useEffect(() => {
    const header = document.getElementById("shell-nav");
    const onClick = (e: MouseEvent) => {
      if (openedToLeave.current && e.target instanceof Element && e.target.closest("a")) saveHeader(true);
    };
    header?.addEventListener("click", onClick, true);
    return () => header?.removeEventListener("click", onClick, true);
  }, []);
  const queryClient = useQueryClient();
  const identity = queryClient.getQueryData<Identity | null>(whoamiQueryKey);
  const navigate = useNavigate();
  const asked = parseCardParam(search.card) - 1;

  const watch = useStatusWatch({ keyOf: libraryWatchKeyOf, schedule: librarySchedule });
  const current = useQuery(libraryQueryOptions(queryClient, { offset: snapOffset(String(asked)) }, identity, watch.options));
  useGraphRefreshOnSettle(current.data);
  const checkFailed =
    (watch.status === "watching" || watch.status === "failures") &&
    !(current.error instanceof NetworkError && current.error.offline);
  const view = libraryViewOf({
    data: current.data,
    error: checkFailed ? null : current.error,
    fetchStatus: current.fetchStatus,
  });
  const total = view.kind === "ready" || view.kind === "offline" ? view.page?.total : undefined;
  const count = total ?? (view.kind === "ready" ? view.page.offset + view.page.readings.length : asked + 1);
  const index = Math.max(0, Math.min(asked, count - 1));

  const currentOffset = snapOffset(String(asked));
  const neighbourOffsets = [...new Set([snapOffset(String(index - 1)), snapOffset(String(index + 1))])].filter(
    (offset) => offset !== currentOffset,
  );
  const neighbours = useQueries({
    queries: neighbourOffsets.map((offset) => libraryQueryOptions(queryClient, { offset }, identity)),
  });
  const rows = new Map<number, LibraryRow>();
  for (const result of [current.data, ...neighbours.map((n) => n.data)]) {
    if (result?.state !== "ready") continue;
    result.page.readings.forEach((row, i) => rows.set(result.page.offset + i, row));
  }

  const track = useRef<HTMLUListElement>(null);
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  const settled = useRef(index);
  // Set by go() so a deliberate jump (Newest) is not mistaken for a flick.
  const deliberate = useRef(false);

  const hasTrack = view.kind === "ready" && count > 0;
  useIsomorphicLayoutEffect(() => {
    const el = track.current;
    if (!mounted || !el) return;
    settled.current = index;
    if (Math.round(el.scrollLeft / el.clientWidth) !== index) {
      el.scrollTo({ left: index * el.clientWidth, behavior: "instant" });
    }
  }, [mounted, index, hasTrack]);

  const currentId = rows.get(index)?.id;
  useEffect(() => {
    if (!currentId) return;
    document.cookie = serializeCardCookie(
      { card: index + 1, id: currentId },
      { secure: window.location.protocol === "https:" },
    );
  }, [index, currentId]);

  function go(to: number, behavior?: ScrollBehavior) {
    const el = track.current;
    if (!el || to < 0 || to >= count) return;
    deliberate.current = true;
    const calm = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    el.scrollTo({ left: to * el.clientWidth, behavior: behavior ?? (calm ? "instant" : "smooth") });
  }

  useEffect(() => {
    const el = track.current;
    if (!mounted || !el) return;
    let timer = 0;
    const settle = () => {
      const at = Math.round(el.scrollLeft / el.clientWidth);
      const jumped = !deliberate.current && Math.abs(at - settled.current) > 1;
      deliberate.current = false;
      // WebKit lets one hard trackpad flick cross several snap points
      // despite scroll-snap-stop: always; a gesture moves one card.
      if (jumped) {
        // Instant: a smooth scroll here would settle mid-travel and read as deliberate.
        el.scrollTo({ left: (settled.current + Math.sign(at - settled.current)) * el.clientWidth, behavior: "instant" });
        return;
      }
      if (at === settled.current) return;
      settled.current = at;
      openedToLeave.current = false;
      void navigate({ to: "/cards", search: { card: String(at + 1) }, replace: true, resetScroll: false });
    };
    const onScroll = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(settle, SETTLE_DEBOUNCE_MS);
    };
    const onResize = () => el.scrollTo({ left: settled.current * el.clientWidth, behavior: "instant" });
    el.addEventListener("scroll", onScroll, { passive: true });
    el.addEventListener("scrollend", settle);
    window.addEventListener("resize", onResize);
    return () => {
      window.clearTimeout(timer);
      el.removeEventListener("scroll", onScroll);
      el.removeEventListener("scrollend", settle);
      window.removeEventListener("resize", onResize);
    };
  }, [mounted, navigate, hasTrack]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      if (e.target instanceof Element && e.target.closest("input,textarea,select,[role=tablist]")) return;
      if (e.key === "ArrowRight") go(settled.current + 1);
      else if (e.key === "ArrowLeft") go(settled.current - 1);
      else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const retry = () => void current.refetch();
  switch (view.kind) {
    case "forbidden":
      return <Forbidden />;
    case "account-changed":
      return <AccountChanged actingTenant={view.actingTenant} />;
    case "server-error":
      return <ServerError message={view.message} onRetry={retry} />;
    default:
  }

  const slots = mounted && hasTrack ? Array.from({ length: count }, (_, i) => i) : [index];
  const empty = view.kind !== "loading" && view.page?.readings.length === 0 && count === 0;
  return (
    <PageStateFocus kind={view.kind}>
      <div className="page cards-page" ref={pageRef} data-header={collapsed && count > 0 ? "collapsed" : undefined}>
        <div className="cards-head">
          <div className="cards-name">
            <PageHeading>Cards</PageHeading>
            {count > 0 ? (
              <button type="button" className="cards-header-toggle" aria-label="Header and navigation" aria-expanded={!collapsed} aria-controls="shell-nav" onClick={toggleHeader}>
                <Icon name="chevron" size={16} strokeWidth={2} />
              </button>
            ) : null}
          </div>
          {count > 0 ? (
            <nav className="cards-steps" aria-label="Move between cards">
              {index > 0 ? (
                <button type="button" className="button button-quiet cards-newest" onClick={() => go(0, "instant")}>
                  Newest
                </button>
              ) : null}
              <div className="cards-pager">
                <button
                  type="button"
                  className="button button-icon cards-step cards-step-previous"
                  aria-label="Previous card"
                  disabled={index === 0}
                  onClick={() => go(index - 1)}
                >
                  <Icon name="chevron" size={20} />
                </button>
                <span className="cards-count" role="status">
                  <span className="cards-count-at">{index + 1}</span> of {count}
                </span>
                <button
                  type="button"
                  className="button button-icon cards-step"
                  aria-label="Next card"
                  disabled={index + 1 >= count}
                  onClick={() => go(index + 1)}
                >
                  <Icon name="chevron" size={20} />
                </button>
              </div>
            </nav>
          ) : null}
        </div>
        {view.kind === "offline" ? <OfflineNotice onRetry={retry} /> : null}
        {view.kind === "ready" && watch.status === "failures" ? (
          <InlineNotice message="Couldn't check status." live={false} />
        ) : null}
        {view.kind === "loading" ? <LoadingRegion className="library-message" /> : null}
        {empty ? <EmptyLibrary empty={{ kind: "no-readings" }} search={{}} /> : null}
        {hasTrack || (view.kind === "offline" && count > 0) ? (
          <ul className="cards-track" ref={track} aria-label="Readings">
            {slots.map((i) => (
              <li key={i} className="cards-slot" inert={i !== index} aria-hidden={i !== index || undefined}>
                {Math.abs(i - index) <= 1 && rows.get(i) ? <ReadingCard row={rows.get(i)!} /> : null}
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </PageStateFocus>
  );
}

function ReadingCard({ row }: { row: LibraryRow }) {
  const queryClient = useQueryClient();
  const identity = queryClient.getQueryData<Identity | null>(whoamiQueryKey);
  const { data } = useQuery({
    ...readingQueryOptions(queryClient, row.id, identity),
    enabled: typeof document !== "undefined",
  });
  const badge = libraryBadge(row);
  const verdict = noveltyLabel(row);
  const connections = relationshipCount(row);
  const saved = savedOn(row.created_at);
  return (
    <article className="cards-card">
      <div className="cards-scroll" tabIndex={0} role="group" aria-label={row.title ?? row.url}>
        {badge ? (
          <p className="library-card-status">
            <span className={`status-badge status-badge-${badge.kind}`}>{badge.label}</span>
            {badge.kind === "failed" ? <span className="library-card-error">{badge.message}</span> : null}
          </p>
        ) : null}
        <p className="reading-meta cards-meta">
          {/^https?:\/\//i.test(row.url) ? (
            <ExternalLink href={row.url} className="cards-source">
              {hostnameOf(row.url)}
              <Icon name="external" size={14} />
              <span className="visually-hidden"> original page</span>
            </ExternalLink>
          ) : (
            <span>{hostnameOf(row.url)}</span>
          )}
          {saved ? <span>{saved}</span> : null}
        </p>
        <h2 className="cards-title">
          <Link to="/readings/$id" params={{ id: row.id }} state={originReturnState("cards")}>
            {row.title ?? row.url}
          </Link>
        </h2>
        {data?.state === "ready" && data.reading.status === "ready" ? (
          <ReadingSummary reading={data.reading} />
        ) : row.tldr ? (
          <div className="reading-lead">
            <p className="reading-lead-label">TL;DR</p>
            <p className="reading-lead-text">{row.tldr}</p>
          </div>
        ) : null}
        {verdict || connections ? (
          <p className="reading-meta library-card-meta">
            {verdict ? <span className="library-card-verdict">{verdict}</span> : null}
            {connections ? <span>{connections}</span> : null}
          </p>
        ) : null}
        {row.tags?.length ? (
          <p className="library-card-tags">
            {row.tags.map((tag) => (
              <Link key={tag} className="tag" to="/library" search={{ tag }}>
                {tag}
              </Link>
            ))}
          </p>
        ) : null}
      </div>
    </article>
  );
}
