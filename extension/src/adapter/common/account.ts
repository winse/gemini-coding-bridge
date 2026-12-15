import {
  DEFAULT_WEB_MODEL_PLATFORM,
  findPlatformByUrl,
  getPlatformDescriptor,
} from '../../platform/registry';
import { isInsideGcbUi } from './dom';

/**
 * Identity of the account currently signed in on a supported model web page.
 * One durable history database is kept on the host per `accountKey`.
 */
export interface AccountIdentity {
  /** Filesystem-safe, lower-cased key (`[a-z0-9._@+-]`, ≤128 chars). Email-based when detectable. */
  accountKey: string;
  email?: string;
  displayName?: string;
  /** Human readable label, e.g. `Alice <alice@gmail.com>`. */
  label: string;
  /** `dom`: email read from the page's account button. `url-index`: fallback from platform descriptor. */
  source: 'dom' | 'url-index';
}

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/;

/** Account chip selectors, most specific first (works for English / Chinese UI locales). */
const ACCOUNT_SELECTORS = [
  'a[href*="SignOutOptions"]',
  'a[aria-label*="Google Account" i]',
  'button[aria-label*="Google Account" i]',
  'a[aria-label*="Google 账号"]',
  'button[aria-label*="Google 账号"]',
  'a[aria-label*="Google 帐号"]',
  'button[aria-label*="Google 帐号"]',
  'a[aria-label*="Google 帳戶"]',
  'button[aria-label*="Google 帳戶"]',
  'a[aria-label*="Google 賬戶"]',
  'button[aria-label*="Google 賬戶"]',
  '[data-testid="profile-button"]',
  '[data-email]',
  'img[alt*="@"]',
  '[aria-label*="@"]',
  '[title*="@"]',
];

/** Conversation content areas that must never be mined for an account email. */
const CONTENT_AREA_SELECTOR = [
  'main',
  'chat-window',
  '.chat-history',
  'infinite-scroller',
  'message-content',
  'user-query',
  'model-response',
  'ms-chat-turn',
  'ms-prompt-chunk',
  'article[data-testid^="conversation-turn-"]',
  '[data-message-author-role]',
  '[data-test-id="chat-history-container"]',
].join(', ');

export function extractEmail(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const m = EMAIL_RE.exec(raw);
  return m ? m[0].toLowerCase() : null;
}

/** Converts an email (or any string) into a filesystem-safe account key accepted by the host. */
export function accountKeyFromEmail(email: string): string {
  const cleaned = email
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._@+-]/g, '_')
    .replace(/\.{2,}/g, '.')
    .slice(0, 128);
  return /^[a-z0-9]/.test(cleaned) ? cleaned : `g${cleaned}`.slice(0, 128);
}

export function accountIndexFromUrl(href: string): number {
  try {
    const m = /^\/u\/(\d+)(?=\/|$)/.exec(new URL(href).pathname);
    return m ? Number(m[1]) : 0;
  } catch {
    return 0;
  }
}

function resolveDescriptorForHref(href: string) {
  return findPlatformByUrl(href) ?? getPlatformDescriptor(DEFAULT_WEB_MODEL_PLATFORM);
}

export function fallbackAccountKey(href: string): string {
  return resolveDescriptorForHref(href).fallbackAccountKey(accountIndexFromUrl(href));
}

function extractDisplayName(label: string, email: string): string | undefined {
  const withoutEmail = label.replace(
    new RegExp(email.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'),
    '',
  );
  const afterColon = withoutEmail.split(/[:：]/).slice(1).join(':');
  const base = (afterColon || withoutEmail)
    .replace(/[()（）]/g, ' ')
    .replace(/Google\s*(?:Account|账号|帐号|帳戶|賬戶)/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return base && base.length <= 80 ? base : undefined;
}

export function buildAccountLabel(
  email: string | undefined,
  displayName: string | undefined,
  href: string,
): string {
  if (email) return displayName ? `${displayName} <${email}>` : email;
  return resolveDescriptorForHref(href).fallbackAccountLabel(accountIndexFromUrl(href));
}

/**
 * Reads the signed-in account from the page chrome, falling back to the platform descriptor's
 * account key / label strategy.
 */
export function readAccountIdentity(doc: Document, href: string): AccountIdentity {
  for (const selector of ACCOUNT_SELECTORS) {
    let nodes: Element[];
    try {
      nodes = Array.from(doc.querySelectorAll(selector)).slice(0, 40);
    } catch {
      continue;
    }
    const isGeneric = selector.startsWith('[') || selector.startsWith('img[');
    for (const el of nodes) {
      if (isInsideGcbUi(el)) continue;
      if (isGeneric && el.closest(CONTENT_AREA_SELECTOR)) continue;
      const sources = [
        el.getAttribute('data-email'),
        el.getAttribute('aria-label'),
        el.getAttribute('title'),
        el.getAttribute('alt'),
      ];
      if (!isGeneric) sources.push(el.textContent);
      for (const src of sources) {
        const email = extractEmail(src);
        if (!email) continue;
        const displayName = extractDisplayName(src ?? '', email);
        return {
          accountKey: accountKeyFromEmail(email),
          email,
          ...(displayName ? { displayName } : {}),
          label: buildAccountLabel(email, displayName, href),
          source: 'dom',
        };
      }
    }
  }
  return {
    accountKey: fallbackAccountKey(href),
    label: buildAccountLabel(undefined, undefined, href),
    source: 'url-index',
  };
}
