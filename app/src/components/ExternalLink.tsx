import type { ReactNode } from "react";
import { hostnameOf } from "../reading-presentation";
import { Icon } from "./Icon";

// A link that leaves for a third-party page, from a summary or a captured
// source (design spec, Source content): a new tab, and no referrer, opener,
// or endorsement. Given the page's own URL as `base`, a site-relative href
// from a captured article resolves against the article's site rather than
// this app's host. The sanitizer has already dropped unsafe schemes, so what
// arrives here is http(s), mailto and the like, or relative.

export function ExternalLink({ href, base, className, children }: { href?: string; base?: string; className?: string; children?: ReactNode }) {
  return (
    <a href={resolveHref(href, base)} className={className} target="_blank" rel="noopener noreferrer nofollow">
      {children}
    </a>
  );
}

/** A reading's site name, linking to its original page. Only http and https link: other schemes stay text. */
export function OriginalPageLink({ url }: { url: string }) {
  if (!/^https?:\/\//i.test(url)) return <span>{hostnameOf(url)}</span>;
  return (
    <ExternalLink href={url} className="cards-source">
      {hostnameOf(url)}
      <Icon name="external" size={14} />
      <span className="visually-hidden"> original page</span>
    </ExternalLink>
  );
}

export function resolveHref(href: string | undefined, base: string | undefined): string | undefined {
  if (!href || !base) return href;
  try {
    return new URL(href, base).href;
  } catch {
    return href;
  }
}
