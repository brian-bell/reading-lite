import { EMAIL_CHANGE_PURPOSE, MAGIC_LINK_VERIFY_PATH } from "./constants";
import { isPublicWebOrigin, originOfUrl } from "./origin";
import { fromTimestamp, toTimestamp } from "./pg-time";

/**
 * A challenge's mail as an injected sender receives it. A sign-in mail carries
 * only its code (ADR 0001); an email-change mail carries only its link.
 */
export type ChallengeMail =
  | { kind: "login"; to: string; subject: string; code: string }
  | { kind: "email_change"; to: string; subject: string; verifyUrl: string };

export type SendChallengeMail = (message: ChallengeMail) => Promise<void>;

export type ChallengeMailDelivery =
  | { kind: "injected"; send: SendChallengeMail }
  | { kind: "local_sink" }
  | { kind: "resend" }
  | { kind: "unavailable" };

export function resolveChallengeMailDelivery(
  env: { APP_ENV?: string; LOCAL_MAIL_SINK?: string },
  runtime: { sendChallengeMail?: SendChallengeMail },
): ChallengeMailDelivery {
  if (runtime.sendChallengeMail) return { kind: "injected", send: runtime.sendChallengeMail };
  if (env.APP_ENV === "staging" || env.APP_ENV === "production") return { kind: "resend" };
  if (env.LOCAL_MAIL_SINK === "1") return { kind: "local_sink" };
  return { kind: "unavailable" };
}

export function buildEmailChangeVerifyUrl(webBaseUrl: string, credential: string): string {
  const base = webBaseUrl.replace(/\/+$/, "");
  return `${base}${MAGIC_LINK_VERIFY_PATH}?purpose=${EMAIL_CHANGE_PURPOSE}#${credential}`;
}

/**
 * Base URL for the email-change link (`handleEmailChangeRequest`).
 * Notification and digest links are queue-side, have no inbound request to
 * read a host from, and go on using `WEB_BASE_URL` directly.
 *
 * The Worker answers on more than one public host, so a change requested on
 * either one has to be confirmed on that same host: the session cookie is
 * `__Host-`-prefixed and therefore host-only, and the link is confirmed only in
 * the signed-in browser that asked for it. The request's own origin is
 * preferred when it is a known public host, and `WEB_BASE_URL` is the fallback
 * for every other case.
 *
 * `requestUrl` derives from the inbound `Host` header, so it is not
 * trustworthy on its own — that is exactly what the allowlist is for. An
 * unrecognised or spoofed host cannot steer a link anywhere; it lands on the
 * configured base as before.
 */
export function publicWebBase(webBaseUrl: string | undefined, requestUrl: string): string {
  const requestOrigin = originOfUrl(requestUrl);
  if (requestOrigin && isPublicWebOrigin(requestOrigin)) return requestOrigin;
  if (webBaseUrl && webBaseUrl.trim() !== "") {
    return webBaseUrl.replace(/\/+$/, "");
  }
  return requestOrigin ?? "";
}

export function renderLoginCodeMail(code: string): { subject: string; html: string; text: string } {
  const subject = "Sign in to reading-lite";
  // Two groups of four are easier to carry from one app to another.
  const shown = `${code.slice(0, 4)} ${code.slice(4)}`;
  const text = [
    "Type this code on the reading-lite sign-in page where you asked for it:",
    "",
    shown,
    "",
    "It expires in 15 minutes and can be used once.",
    "",
    "Never send the code to anyone. If you did not request this, you can ignore this message.",
  ].join("\n");
  const html = [
    "<p>Type this code on the reading-lite sign-in page where you asked for it:</p>",
    `<p style="font-size:24px;letter-spacing:2px"><strong>${escapeText(shown)}</strong></p>`,
    "<p>It expires in 15 minutes and can be used once.</p>",
    "<p>Never send the code to anyone. If you did not request this, you can ignore this message.</p>",
  ].join("\n");
  return { subject, html, text };
}

export function renderEmailChangeMagicLinkMail(verifyUrl: string): { subject: string; html: string; text: string } {
  const subject = "Confirm your reading-lite email";
  const text = [
    "Use this link to confirm a new login email for reading-lite.",
    "It expires in 15 minutes and can be used once.",
    "",
    verifyUrl,
    "",
    "If you did not request this, you can ignore this message.",
  ].join("\n");
  const html = [
    "<p>Use this link to confirm a new login email for reading-lite.</p>",
    "<p>It expires in 15 minutes and can be used once.</p>",
    `<p><a href="${escapeAttr(verifyUrl)}">Confirm email</a></p>`,
    `<p>${escapeText(verifyUrl)}</p>`,
    "<p>If you did not request this, you can ignore this message.</p>",
  ].join("\n");
  return { subject, html, text };
}

export async function storeLocalChallengeMail(
  db: import("./db").ControlPlaneDb,
  mail: ChallengeMail,
  nowMs: number,
): Promise<void> {
  await db.run(
    "INSERT INTO dev_mail_outbox (to_email, subject, verify_url, code, sent_at) VALUES (?, ?, ?, ?, ?)",
    mail.to,
    mail.subject,
    mail.kind === "email_change" ? mail.verifyUrl : null,
    mail.kind === "login" ? mail.code : null,
    toTimestamp(nowMs),
  );
}

export async function latestLocalChallengeMail(
  db: import("./db").ControlPlaneDb,
  toEmail: string,
): Promise<{
  to_email: string;
  subject: string;
  verify_url: string | null;
  code: string | null;
  sent_at_ms: number;
} | null> {
  const row = await db.first<{
    to_email: string;
    subject: string;
    verify_url: string | null;
    code: string | null;
    sent_at: string;
  }>(
    `SELECT to_email, subject, verify_url, code, sent_at
     FROM dev_mail_outbox
     WHERE lower(to_email) = ?
     ORDER BY sent_at DESC, id DESC
     LIMIT 1`,
    toEmail,
  );
  if (!row) return null;
  const { sent_at, ...rest } = row;
  return { ...rest, sent_at_ms: fromTimestamp(sent_at) };
}

function escapeText(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeAttr(s: string): string {
  return escapeText(s).replace(/"/g, "&quot;");
}
