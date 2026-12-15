import { isInsideGcbUi } from './dom';

/**
 * Identity of the Google account currently signed in on a Gemini / AI Studio page.
 * One durable history database is kept on the host per `accountKey`.
 */
export interface AccountIdentity {
  /** Filesystem-safe, lower-cased key (`[a-z0-9._@+-]`, ≤128 chars). Email-based when detectable. */
  accountKey: string;
  email?: string;
  displayName?: string;
  /** Human readable label, e.g. `Alice <alice@gmail.com>`. */
  label: string;
  /** `dom`: email read from the page's account button. `url-index`: fallback from `/u/<n>/`. */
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

function isChatGptHref(href: string): boolean {
  try {
    return new URL(href).hostname === 'chatgpt.com';
  } catch {
    return false;
  }
}

export function fallbackAccountKey(href: string): string {
  if (isChatGptHref(href)) return 'chatgpt-default';
  return `google-u${accountIndexFromUrl(href)}`;
}

function extractDisplayName(label: string, email: string): string | undefined {
  const withoutEmail = label.replace(new RegExp(email.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'), '');
  const afterColon = withoutEmail.split(/[:：]/).slice(1).join(':');
  const base = (afterColon || withoutEmail)
    .replace(/[()（）]/g, ' ')
    .replace(/Google\s*(?:Account|账号|帐号|帳戶|賬戶)/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return base && base.length <= 80 ? base : undefined;
}

export function buildAccountLabel(email: string | undefined, displayName: string | undefined, href: string): string {
  if (email) return displayName ? `${displayName} <${email}>` : email;
  if (isChatGptHref(href)) return 'ChatGPT 账号（未识别邮箱）';
  return `Google 账号 #${accountIndexFromUrl(href)}（未识别邮箱）`;
}

/**
 * Reads the signed-in Google account from the page chrome (account button `aria-label` such as
 * `Google Account: Alice (alice@gmail.com)`), falling back to the `/u/<n>/` account index.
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
