import { ToolClient } from '../native/client';
import { HostCommandEnvelope } from '../native/transport';
import { serializeTabDebuggerTask } from './cdp-lock';
import { createUngroupedTab } from './tab-adapter';

const MAX_BASE64_SCREENSHOT_CHARS = 480_000; // Keep total Native Messaging RPC frame well below 768 KiB
const DEFAULT_SCREENSHOT_MAX_WIDTH = 1280;
const DEFAULT_SCREENSHOT_QUALITY = 72;
const MAX_EVAL_RESULT_CHARS = 32_000;
const DEFAULT_WAIT_AFTER_ACT_MS = 250;

const DISALLOWED_URL_PREFIXES = [
  'chrome://',
  'chrome-extension://',
  'devtools://',
  'edge://',
  'chrome-search://',
  'view-source:',
];

export function isInspectableBrowserUrl(rawUrl: string | undefined): boolean {
  if (!rawUrl) return false;
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  if (DISALLOWED_URL_PREFIXES.some((prefix) => lower.startsWith(prefix))) {
    return false;
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'file:';
  } catch {
    return false;
  }
}

export function isNavigableBrowserUrl(rawUrl: string | undefined): boolean {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export interface BrowserTabInfo {
  tabId: number;
  windowId?: number;
  title: string;
  url: string;
  active: boolean;
  discarded: boolean;
  status?: string;
  width?: number;
  height?: number;
}

export interface BrowserCoordinatorOptions {
  host: ToolClient;
  /** Optional runtime guard; when returning `false`, all `browser.*` commands are rejected before touching `chrome.tabs` or `chrome.debugger`. */
  isEnabled?: () => boolean | Promise<boolean>;
}

interface CdpEvalResult {
  result?: {
    type?: string;
    subtype?: string;
    value?: unknown;
    description?: string;
  };
  exceptionDetails?: {
    text?: string;
    exception?: {
      description?: string;
      value?: unknown;
    };
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    let chunk = '';
    for (let j = 0; j < sub.length; j += 1) {
      chunk += String.fromCharCode(sub[j]!);
    }
    binary += chunk;
  }
  return btoa(binary);
}

function base64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function estimateBase64Bytes(b64: string): number {
  const pad = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((b64.length * 3) / 4) - pad);
}

function makeErrorPayload(
  code: string,
  message: string,
  retryable = false,
  details?: Record<string, unknown>,
): Record<string, unknown> {
  return {
    ok: false,
    error: {
      code,
      message,
      retryable,
      ...(details ? { details } : {}),
    },
  };
}

function toModifierBitmask(modifiers: unknown): number {
  if (!Array.isArray(modifiers)) return 0;
  let mask = 0;
  for (const raw of modifiers) {
    const m = String(raw).trim().toLowerCase();
    if (m === 'alt') mask |= 1;
    else if (m === 'ctrl' || m === 'control') mask |= 2;
    else if (m === 'meta' || m === 'cmd' || m === 'command') mask |= 4;
    else if (m === 'shift') mask |= 8;
  }
  return mask;
}

function resolveKeySpec(rawKey: string): {
  key: string;
  code: string;
  text?: string;
  keyCode: number;
} {
  const k = rawKey.trim();
  const lower = k.toLowerCase();
  const special: Record<string, { key: string; code: string; text?: string; keyCode: number }> = {
    enter: { key: 'Enter', code: 'Enter', text: '\r', keyCode: 13 },
    return: { key: 'Enter', code: 'Enter', text: '\r', keyCode: 13 },
    tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
    escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
    esc: { key: 'Escape', code: 'Escape', keyCode: 27 },
    backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
    delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
    space: { key: ' ', code: 'Space', text: ' ', keyCode: 32 },
    ' ': { key: ' ', code: 'Space', text: ' ', keyCode: 32 },
    arrowup: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
    arrowdown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
    arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
    arrowright: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
    home: { key: 'Home', code: 'Home', keyCode: 36 },
    end: { key: 'End', code: 'End', keyCode: 35 },
    pageup: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
    pagedown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
  };
  if (special[lower]) return special[lower]!;
  if (k.length === 1) {
    const upper = k.toUpperCase();
    const charCode = upper.charCodeAt(0);
    const isLetter = charCode >= 65 && charCode <= 90;
    const isDigit = charCode >= 48 && charCode <= 57;
    return {
      key: k,
      code: isLetter ? `Key${upper}` : isDigit ? `Digit${upper}` : k,
      text: k,
      keyCode: charCode,
    };
  }
  return { key: k, code: k, keyCode: 0 };
}

/**
 * Builds the self-contained page-side script for reading DOM state, Shadow DOM interactive
 * elements, visible text, sanitized HTML, and optional Set-of-Mark visual overlays.
 */
function buildReadPageExpression(opts: {
  selector?: string;
  includeText: boolean;
  includeInteractive: boolean;
  includeHtml: boolean;
  includeConsole: boolean;
  maxElements: number;
  maxTextChars: number;
  annotate: boolean;
}): string {
  const cfg = JSON.stringify(opts);
  return `(() => {
    const cfg = ${cfg};
    if (!window.__gcbConsoleHooked) {
      window.__gcbConsoleHooked = true;
      window.__gcbConsoleErrors = [];
      const pushErr = (level, parts) => {
        try {
          const text = parts.map((p) => {
            if (typeof p === 'string') return p;
            if (p instanceof Error) return p.stack || p.message;
            try { return JSON.stringify(p); } catch { return String(p); }
          }).join(' ').slice(0, 500);
          window.__gcbConsoleErrors.push({ level, text, ts: Date.now() });
          if (window.__gcbConsoleErrors.length > 30) window.__gcbConsoleErrors.shift();
        } catch {}
      };
      const origErr = console.error;
      console.error = function(...a) { pushErr('error', a); return origErr.apply(this, a); };
      const origWarn = console.warn;
      console.warn = function(...a) { pushErr('warn', a); return origWarn.apply(this, a); };
      window.addEventListener('error', (ev) => pushErr('pageerror', [ev.message || 'Script error', ev.filename || '']));
      window.addEventListener('unhandledrejection', (ev) => pushErr('unhandledrejection', [ev.reason]));
    }

    const queryDeepFirst = (root, sel) => {
      try {
        const direct = root.querySelector(sel);
        if (direct) return direct;
      } catch {}
      const stack = [root];
      while (stack.length > 0) {
        const cur = stack.pop();
        const children = cur.querySelectorAll ? cur.querySelectorAll('*') : [];
        for (let i = 0; i < children.length; i += 1) {
          const el = children[i];
          if (el.shadowRoot) {
            try {
              const hit = el.shadowRoot.querySelector(sel);
              if (hit) return hit;
            } catch {}
            stack.push(el.shadowRoot);
          }
        }
      }
      return null;
    };

    const isVisible = (el) => {
      if (!el || !el.isConnected) return false;
      const rect = el.getBoundingClientRect();
      if (rect.width < 2 || rect.height < 2) return false;
      const st = window.getComputedStyle(el);
      if (!st || st.display === 'none' || st.visibility === 'hidden' || Number.parseFloat(st.opacity) === 0) return false;
      return true;
    };

    const buildShortSelector = (el) => {
      if (!el || el.nodeType !== 1) return '';
      const tag = el.tagName.toLowerCase();
      if (el.id && /^[a-zA-Z_][\\w-]*$/.test(el.id)) return '#' + el.id;
      for (const attr of ['data-testid', 'data-test-id', 'name', 'aria-label']) {
        const val = el.getAttribute(attr);
        if (val && val.length <= 60) {
          return tag + '[' + attr + '=' + JSON.stringify(val) + ']';
        }
      }
      const role = el.getAttribute('role');
      if (role) return tag + '[role=' + JSON.stringify(role) + ']';
      const cls = typeof el.className === 'string'
        ? el.className.trim().split(/\\s+/).filter((c) => c && c.length <= 32 && !/^(?:ng-|mat-|cdk-)/.test(c)).slice(0, 2)
        : [];
      return cls.length > 0 ? tag + '.' + cls.join('.') : tag;
    };

    const scopeRoot = cfg.selector ? queryDeepFirst(document, cfg.selector) : document.body;
    if (cfg.selector && !scopeRoot) {
      return { ok: false, selectorNotFound: cfg.selector, url: location.href, title: document.title };
    }

    const interactive = [];
    const refMap = {};
    if (cfg.includeInteractive || cfg.annotate) {
      const INTERACTIVE_TAGS = new Set(['A', 'BUTTON', 'INPUT', 'TEXTAREA', 'SELECT', 'SUMMARY', 'OPTION']);
      const INTERACTIVE_ROLES = new Set([
        'button', 'link', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio',
        'option', 'checkbox', 'radio', 'switch', 'textbox', 'combobox', 'searchbox', 'slider', 'spinbutton'
      ]);
      const seen = new Set();
      const walk = (root, inShadow) => {
        const nodes = root.querySelectorAll ? root.querySelectorAll('*') : [];
        for (let i = 0; i < nodes.length; i += 1) {
          if (interactive.length >= cfg.maxElements) return;
          const el = nodes[i];
          if (el.id === '__gcb_som_overlay__' || el.closest?.('#__gcb_som_overlay__')) continue;
          const tag = el.tagName;
          const role = (el.getAttribute('role') || '').toLowerCase();
          const editable = el.isContentEditable === true && (el.getAttribute('contenteditable') === 'true' || el.getAttribute('contenteditable') === '' || role === 'textbox');
          const tabIdx = el.getAttribute('tabindex');
          const isCandidate =
            INTERACTIVE_TAGS.has(tag) ||
            INTERACTIVE_ROLES.has(role) ||
            editable ||
            (tabIdx !== null && tabIdx !== '-1' && !el.closest('button, a, input, textarea, select'));
          if (isCandidate && !seen.has(el) && isVisible(el)) {
            const rect = el.getBoundingClientRect();
            const inView =
              rect.bottom >= -20 &&
              rect.right >= -20 &&
              rect.top <= window.innerHeight + 20 &&
              rect.left <= window.innerWidth + 20;
            if (!cfg.annotate || inView) {
              seen.add(el);
              const ref = interactive.length + 1;
              refMap[ref] = el;
              const inputType = tag === 'INPUT' ? (el.getAttribute('type') || 'text').toLowerCase() : undefined;
              const isPwd = inputType === 'password';
              const rawVal = (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT')
                ? (isPwd ? '[REDACTED_PASSWORD]' : String(el.value ?? '').slice(0, 120))
                : undefined;
              const text = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 120);
              const ariaLabel = (el.getAttribute('aria-label') || el.getAttribute('title') || '').trim().slice(0, 120) || undefined;
              const placeholder = (el.getAttribute('placeholder') || '').trim().slice(0, 80) || undefined;
              const disabled = Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true');
              interactive.push({
                ref,
                tag: tag.toLowerCase(),
                ...(role ? { role } : {}),
                ...(inputType ? { type: inputType } : {}),
                ...(text ? { text } : {}),
                ...(ariaLabel ? { ariaLabel } : {}),
                ...(placeholder ? { placeholder } : {}),
                ...(rawVal !== undefined && rawVal !== '' ? { value: rawVal } : {}),
                ...(disabled ? { disabled: true } : {}),
                ...(inShadow ? { inShadowDom: true } : {}),
                selector: buildShortSelector(el),
                x: Math.round(rect.left + rect.width / 2),
                y: Math.round(rect.top + rect.height / 2),
                rect: {
                  x: Math.round(rect.left),
                  y: Math.round(rect.top),
                  w: Math.round(rect.width),
                  h: Math.round(rect.height),
                },
              });
            }
          }
          if (el.shadowRoot && interactive.length < cfg.maxElements) {
            walk(el.shadowRoot, true);
          }
        }
      };
      walk(scopeRoot || document, false);
      window.__gcbRefMap = refMap;
    }

    if (cfg.annotate) {
      const prev = document.getElementById('__gcb_som_overlay__');
      if (prev) prev.remove();
      const overlay = document.createElement('div');
      overlay.id = '__gcb_som_overlay__';
      overlay.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;overflow:hidden;';
      for (const item of interactive) {
        const box = document.createElement('div');
        box.style.cssText =
          'position:fixed;box-sizing:border-box;border:1.5px solid #ff2d55;background:rgba(255,45,85,0.06);' +
          'left:' + item.rect.x + 'px;top:' + item.rect.y + 'px;width:' + item.rect.w + 'px;height:' + item.rect.h + 'px;';
        const badge = document.createElement('div');
        badge.textContent = String(item.ref);
        badge.style.cssText =
          'position:absolute;left:-1px;top:-1px;padding:0 4px;min-width:16px;height:16px;line-height:16px;' +
          'font:700 11px/16px ui-monospace,Consolas,monospace;color:#fff;background:#ff2d55;border-radius:2px;text-align:center;';
        box.appendChild(badge);
        overlay.appendChild(box);
      }
      (document.documentElement || document.body).appendChild(overlay);
    }

    let text;
    let textTruncated = false;
    if (cfg.includeText) {
      const raw = String((scopeRoot && scopeRoot.innerText) || '').replace(/\\r\\n/g, '\\n').replace(/\\n{3,}/g, '\\n\\n').trim();
      if (raw.length > cfg.maxTextChars) {
        text = raw.slice(0, cfg.maxTextChars);
        textTruncated = true;
      } else {
        text = raw;
      }
    }

    let html;
    if (cfg.includeHtml && scopeRoot) {
      const clone = scopeRoot.cloneNode(true);
      if (clone && clone.querySelectorAll) {
        clone.querySelectorAll('script, style, noscript, svg path, #__gcb_som_overlay__').forEach((n) => n.remove());
        clone.querySelectorAll('input[type="password"]').forEach((n) => n.setAttribute('value', '[REDACTED]'));
      }
      const rawHtml = String(clone.outerHTML || '');
      html = rawHtml.length > 12000 ? rawHtml.slice(0, 12000) + '<!-- truncated -->' : rawHtml;
    }

    let consoleErrors;
    let alerts;
    if (cfg.includeConsole) {
      consoleErrors = Array.isArray(window.__gcbConsoleErrors) ? window.__gcbConsoleErrors.slice(-15) : [];
      alerts = Array.from(document.querySelectorAll('[role="alert"], [aria-live="assertive"]'))
        .filter((el) => isVisible(el))
        .map((el) => (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 200))
        .filter(Boolean)
        .slice(0, 8);
    }

    const activeEl = document.activeElement;
    return {
      ok: true,
      url: location.href,
      title: document.title,
      readyState: document.readyState,
      viewport: {
        width: window.innerWidth,
        height: window.innerHeight,
        scrollX: Math.round(window.scrollX),
        scrollY: Math.round(window.scrollY),
        scrollHeight: document.documentElement?.scrollHeight || document.body?.scrollHeight || 0,
        devicePixelRatio: window.devicePixelRatio || 1,
      },
      activeElement: activeEl ? { tag: activeEl.tagName.toLowerCase(), selector: buildShortSelector(activeEl) } : null,
      ...(cfg.includeText ? { text, textTruncated } : {}),
      ...(cfg.includeInteractive || cfg.annotate ? { interactiveCount: interactive.length, elements: interactive } : {}),
      ...(cfg.includeHtml ? { html } : {}),
      ...(cfg.includeConsole ? { consoleErrors, alerts } : {}),
    };
  })()`;
}

/**
 * Background Service Worker coordinator for general browser vision & control (`browser_*` tools).
 * Routes `browser.list_tabs`, `browser.screenshot`, `browser.read_page`, `browser.act`, and `browser.eval`
 * commands from `gcb-host` over `chrome.tabs` and serialized `chrome.debugger` (CDP) sessions.
 */
export class BrowserControlCoordinator {
  private cdpQueue: Promise<unknown> = Promise.resolve();
  private detachListeners?: () => void;

  constructor(private readonly opts: BrowserCoordinatorOptions) {}

  static register(opts: BrowserCoordinatorOptions) {
    let instance: BrowserControlCoordinator | undefined;
    const ensure = () => (instance ??= new BrowserControlCoordinator(opts));
    const unsubscribe = opts.host.onHostCommand?.((cmd) => {
      if (cmd.method.startsWith('browser.')) {
        void ensure().handleHostCommand(cmd);
      }
    });
    return {
      ensure,
      dispose: () => {
        unsubscribe?.();
        instance?.dispose();
      },
    };
  }

  start(): void {
    if (this.detachListeners) return;
    const unsubscribe = this.opts.host.onHostCommand?.((cmd) => {
      if (cmd.method.startsWith('browser.')) {
        void this.handleHostCommand(cmd);
      }
    });
    this.detachListeners = () => unsubscribe?.();
  }

  dispose(): void {
    this.detachListeners?.();
    this.detachListeners = undefined;
  }

  async handleHostCommand(cmd: HostCommandEnvelope): Promise<void> {
    const params = cmd.params ?? {};
    const requestId = typeof params.requestId === 'string' ? params.requestId : '';
    const args =
      params.args && typeof params.args === 'object' && !Array.isArray(params.args)
        ? (params.args as Record<string, unknown>)
        : {};

    let result: Record<string, unknown>;
    try {
      if (this.opts.isEnabled) {
        const allowed = await Promise.resolve(this.opts.isEnabled());
        if (!allowed) {
          result = makeErrorPayload(
            'PERMISSION_DENIED',
            '浏览器网页调试与操控（CDP）默认关闭；如需检查或操控其他标签页，请在扩展设置中手动开启「浏览器网页调试与操控（CDP）」。',
            false,
          );
          if (requestId) {
            await this.opts.host.reportBrowserResult?.(requestId, result).catch(() => undefined);
          }
          return;
        }
      }
      switch (cmd.method) {
        case 'browser.list_tabs':
          result = await this.handleListTabs(args);
          break;
        case 'browser.screenshot':
          result = await this.handleScreenshot(args);
          break;
        case 'browser.read_page':
          result = await this.handleReadPage(args);
          break;
        case 'browser.act':
          result = await this.handleAct(args);
          break;
        case 'browser.eval':
          result = await this.handleEval(args);
          break;
        default:
          result = makeErrorPayload('TOOL_NOT_FOUND', `Unknown browser command '${cmd.method}'`);
          break;
      }
    } catch (err) {
      result = makeErrorPayload(
        'PLATFORM_BLOCKED',
        err instanceof Error ? err.message : String(err),
        false,
      );
    }

    if (requestId) {
      try {
        await this.opts.host.reportBrowserResult?.(requestId, result);
      } catch {
        // Best-effort if host disconnected mid-response
      }
    }
  }

  private serializeCdp<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.cdpQueue.catch(() => undefined).then(fn);
    this.cdpQueue = next.catch(() => undefined);
    return next;
  }

  private async withDebuggerSession<T>(
    tabId: number,
    fn: (send: <R = Record<string, unknown>>(method: string, params?: Record<string, unknown>) => Promise<R>) => Promise<T>,
  ): Promise<T> {
    const dbg = typeof chrome !== 'undefined' ? chrome.debugger : undefined;
    if (!dbg?.attach || !dbg?.sendCommand || !dbg?.detach) {
      throw new Error('chrome.debugger API is unavailable; reload the unpacked extension with debugger permission');
    }
    return this.serializeCdp(() =>
      serializeTabDebuggerTask(tabId, async () => {
        const target: chrome.debugger.Debuggee = { tabId };
        let attached = false;
        try {
          await dbg.attach(target, '1.3');
          attached = true;
          const send = <R = Record<string, unknown>>(
            method: string,
            params?: Record<string, unknown>,
          ): Promise<R> =>
            Promise.resolve(dbg.sendCommand(target, method, params)) as Promise<R>;
          // Wait briefly for Chrome's debugging infobar reflow (~56px height change) to settle so
          // SoM overlays and click coordinates stay aligned with the post-attach viewport.
          const readViewportHeight = async (): Promise<number | null> => {
            const res = await send<CdpEvalResult>('Runtime.evaluate', {
              expression: 'window.innerHeight',
              returnByValue: true,
            }).catch(() => null);
            const h = res?.result?.value;
            return typeof h === 'number' && Number.isFinite(h) ? h : null;
          };
          const h0 = await readViewportHeight();
          if (h0 !== null) {
            let prevH = h0;
            let observedChange = false;
            let stable = 0;
            const settleDeadline = Date.now() + 560;
            while (Date.now() < settleDeadline) {
              await sleep(45);
              const nextH = await readViewportHeight();
              if (nextH === null) break;
              if (nextH === prevH) {
                stable += 1;
                if ((observedChange && stable >= 2) || (!observedChange && stable >= 5)) {
                  break;
                }
              } else {
                observedChange = true;
                prevH = nextH;
                stable = 0;
              }
            }
          }
          return await fn(send);
        } finally {
          if (attached) {
            await Promise.resolve(dbg.detach(target)).catch(() => undefined);
          }
        }
      }),
    );
  }

  private async resolveTargetTab(
    args: Record<string, unknown>,
  ): Promise<{ tab: chrome.tabs.Tab; tabId: number } | { error: Record<string, unknown> }> {
    if (typeof chrome === 'undefined' || !chrome.tabs?.query) {
      return { error: makeErrorPayload('HOST_UNAVAILABLE', 'chrome.tabs API unavailable') };
    }

    if (typeof args.tabId === 'number' && Number.isFinite(args.tabId)) {
      const tabId = Math.trunc(args.tabId);
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (!tab || typeof tab.id !== 'number') {
        return {
          error: makeErrorPayload(
            'INVALID_ARGS',
            `Browser tab #${tabId} not found; call browser_list_tabs to refresh open tabs`,
          ),
        };
      }
      return { tab, tabId: tab.id };
    }

    const allTabs = await chrome.tabs.query({}).catch(() => [] as chrome.tabs.Tab[]);
    const urlMatch =
      typeof args.urlMatch === 'string' && args.urlMatch.trim()
        ? args.urlMatch.trim().toLowerCase()
        : '';

    if (urlMatch) {
      const matched = allTabs
        .filter((t) => {
          if (typeof t.id !== 'number') return false;
          const hay = `${t.url ?? ''} ${t.title ?? ''}`.toLowerCase();
          return hay.includes(urlMatch);
        })
        .sort((a, b) => {
          const discDiff = Number(Boolean(a.discarded)) - Number(Boolean(b.discarded));
          if (discDiff !== 0) return discDiff;
          const actDiff = Number(Boolean(b.active)) - Number(Boolean(a.active));
          if (actDiff !== 0) return actDiff;
          return (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0);
        });
      const best = matched[0];
      if (!best || typeof best.id !== 'number') {
        return {
          error: makeErrorPayload(
            'INVALID_ARGS',
            `No open browser tab matched urlMatch='${String(args.urlMatch)}'; call browser_list_tabs to inspect open tabs`,
          ),
        };
      }
      return { tab: best, tabId: best.id };
    }

    const inspectable = allTabs.filter(
      (t) => typeof t.id === 'number' && isInspectableBrowserUrl(t.url),
    );
    const active = inspectable
      .filter((t) => t.active)
      .sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0))[0];
    const chosen = active ?? inspectable[0];
    if (!chosen || typeof chosen.id !== 'number') {
      return {
        error: makeErrorPayload(
          'PLATFORM_BLOCKED',
          'No inspectable http(s) browser tab is currently open; specify urlMatch or use browser_act(action="navigate", openNewTab=true)',
        ),
      };
    }
    return { tab: chosen, tabId: chosen.id };
  }

  private async handleListTabs(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (typeof chrome === 'undefined' || !chrome.tabs?.query) {
      return makeErrorPayload('HOST_UNAVAILABLE', 'chrome.tabs API unavailable');
    }
    const includeInternal = args.includeInternal === true;
    const filter =
      typeof args.urlContains === 'string' && args.urlContains.trim()
        ? args.urlContains.trim().toLowerCase()
        : '';
    const allTabs = await chrome.tabs.query({}).catch(() => [] as chrome.tabs.Tab[]);
    const tabs: BrowserTabInfo[] = allTabs
      .filter((t) => typeof t.id === 'number')
      .filter((t) => includeInternal || isInspectableBrowserUrl(t.url))
      .filter((t) => {
        if (!filter) return true;
        return `${t.url ?? ''} ${t.title ?? ''}`.toLowerCase().includes(filter);
      })
      .sort((a, b) => {
        const actDiff = Number(Boolean(b.active)) - Number(Boolean(a.active));
        if (actDiff !== 0) return actDiff;
        return (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0);
      })
      .map((t) => ({
        tabId: t.id!,
        ...(typeof t.windowId === 'number' ? { windowId: t.windowId } : {}),
        title: t.title ?? '',
        url: t.url ?? '',
        active: Boolean(t.active),
        discarded: Boolean(t.discarded),
        ...(t.status ? { status: t.status } : {}),
        ...(typeof t.width === 'number' ? { width: t.width } : {}),
        ...(typeof t.height === 'number' ? { height: t.height } : {}),
      }));
    return {
      ok: true,
      count: tabs.length,
      tabs,
    };
  }

  private async downscaleScreenshotIfNeeded(
    rawBase64: string,
    mimeType: 'image/jpeg' | 'image/png',
    maxWidth: number,
    initialQuality: number,
  ): Promise<{ base64: string; mimeType: 'image/jpeg' | 'image/png'; width?: number; height?: number }> {
    if (
      typeof createImageBitmap !== 'function' ||
      typeof OffscreenCanvas === 'undefined' ||
      typeof Blob === 'undefined'
    ) {
      return { base64: rawBase64, mimeType };
    }
    try {
      const rawBytes = base64ToUint8Array(rawBase64);
      const blob = new Blob([rawBytes.buffer as ArrayBuffer], { type: mimeType });
      const bitmap = await createImageBitmap(blob);
      try {
        let targetW = bitmap.width;
        let targetH = bitmap.height;
        const needsResize = targetW > maxWidth;
        const needsShrink = rawBase64.length > MAX_BASE64_SCREENSHOT_CHARS;
        if (!needsResize && !needsShrink) {
          return { base64: rawBase64, mimeType, width: targetW, height: targetH };
        }
        if (needsResize) {
          const scale = maxWidth / targetW;
          targetW = Math.max(1, Math.round(targetW * scale));
          targetH = Math.max(1, Math.round(targetH * scale));
        }
        let quality = Math.max(0.35, Math.min(0.95, initialQuality / 100));
        let outMime: 'image/jpeg' | 'image/png' = needsShrink ? 'image/jpeg' : mimeType;
        for (let attempt = 0; attempt < 5; attempt += 1) {
          const canvas = new OffscreenCanvas(targetW, targetH);
          const ctx = canvas.getContext('2d');
          if (!ctx) break;
          ctx.drawImage(bitmap, 0, 0, targetW, targetH);
          const outBlob = await canvas.convertToBlob({
            type: outMime,
            ...(outMime === 'image/jpeg' ? { quality } : {}),
          });
          const outB64 = arrayBufferToBase64(await outBlob.arrayBuffer());
          if (outB64.length <= MAX_BASE64_SCREENSHOT_CHARS || attempt === 4) {
            return { base64: outB64, mimeType: outMime, width: targetW, height: targetH };
          }
          outMime = 'image/jpeg';
          quality = Math.max(0.35, quality - 0.14);
          targetW = Math.max(480, Math.round(targetW * 0.8));
          targetH = Math.max(270, Math.round(targetH * 0.8));
        }
        return { base64: rawBase64, mimeType, width: bitmap.width, height: bitmap.height };
      } finally {
        bitmap.close?.();
      }
    } catch {
      return { base64: rawBase64, mimeType };
    }
  }

  private async handleScreenshot(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const resolved = await this.resolveTargetTab(args);
    if ('error' in resolved) return resolved.error;
    const { tab, tabId } = resolved;
    if (!isInspectableBrowserUrl(tab.url)) {
      return makeErrorPayload(
        'PERMISSION_DENIED',
        `Cannot capture restricted internal page '${tab.url ?? 'unknown'}'`,
      );
    }
    if (tab.discarded) {
      return makeErrorPayload(
        'PLATFORM_BLOCKED',
        `Tab #${tabId} is currently discarded/unloaded by Chrome; call browser_act(action="reload", tabId=${tabId}) or focus it first`,
        true,
      );
    }

    const format = args.format === 'png' ? 'png' : 'jpeg';
    const quality =
      typeof args.quality === 'number' && Number.isFinite(args.quality)
        ? Math.max(20, Math.min(100, Math.round(args.quality)))
        : DEFAULT_SCREENSHOT_QUALITY;
    const maxWidth =
      typeof args.maxWidth === 'number' && Number.isFinite(args.maxWidth)
        ? Math.max(320, Math.min(1920, Math.round(args.maxWidth)))
        : DEFAULT_SCREENSHOT_MAX_WIDTH;
    const fullPage = args.fullPage === true;
    const annotate = args.annotate === true;
    const selector =
      typeof args.selector === 'string' && args.selector.trim() ? args.selector.trim() : undefined;

    // If the target tab's window is minimized, restore it without stealing focus so CDP compositor can render frames
    if (typeof tab.windowId === 'number' && chrome.windows?.get && chrome.windows?.update) {
      const win = await chrome.windows.get(tab.windowId).catch(() => null);
      if (win?.state === 'minimized') {
        await chrome.windows.update(tab.windowId, { state: 'normal', focused: false }).catch(() => undefined);
        await sleep(180);
      }
    }

    return this.withDebuggerSession(tabId, async (send) => {
      let annotatedElements: unknown[] | undefined;
      let clip: { x: number; y: number; width: number; height: number; scale: number } | undefined;

      try {
        if (selector) {
          const selExpr = `(() => {
            const sel = ${JSON.stringify(selector)};
            const queryDeep = (root) => {
              try { const hit = root.querySelector(sel); if (hit) return hit; } catch {}
              const all = root.querySelectorAll ? root.querySelectorAll('*') : [];
              for (let i = 0; i < all.length; i += 1) {
                if (all[i].shadowRoot) { const hit = queryDeep(all[i].shadowRoot); if (hit) return hit; }
              }
              return null;
            };
            const el = queryDeep(document);
            if (!el) return null;
            el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
            const r = el.getBoundingClientRect();
            return { x: Math.max(0, r.left), y: Math.max(0, r.top), width: r.width, height: r.height };
          })()`;
          const evalRes = await send<CdpEvalResult>('Runtime.evaluate', {
            expression: selExpr,
            returnByValue: true,
          });
          const rect = evalRes?.result?.value as
            | { x: number; y: number; width: number; height: number }
            | null
            | undefined;
          if (!rect || rect.width < 2 || rect.height < 2) {
            return makeErrorPayload('INVALID_ARGS', `Element matching selector '${selector}' not found or zero-sized`);
          }
          clip = { x: rect.x, y: rect.y, width: rect.width, height: rect.height, scale: 1 };
        }

        if (annotate) {
          const evalRes = await send<CdpEvalResult>('Runtime.evaluate', {
            expression: buildReadPageExpression({
              selector,
              includeText: false,
              includeInteractive: true,
              includeHtml: false,
              includeConsole: false,
              maxElements: 60,
              maxTextChars: 1000,
              annotate: true,
            }),
            returnByValue: true,
          });
          const val = evalRes?.result?.value as { elements?: unknown[] } | undefined;
          if (Array.isArray(val?.elements)) {
            annotatedElements = val.elements;
          }
          await sleep(60);
        }

        const captureParams: Record<string, unknown> = {
          format,
          ...(format === 'jpeg' ? { quality } : {}),
          fromSurface: true,
          ...(fullPage && !clip ? { captureBeyondViewport: true } : {}),
          ...(clip ? { clip } : {}),
        };
        const cap = await send<{ data?: string }>('Page.captureScreenshot', captureParams);
        const rawB64 = typeof cap?.data === 'string' ? cap.data : '';
        if (!rawB64) {
          return makeErrorPayload('PLATFORM_BLOCKED', 'CDP Page.captureScreenshot returned empty image data', true);
        }

        const rawMime = format === 'png' ? 'image/png' : 'image/jpeg';
        const processed = await this.downscaleScreenshotIfNeeded(rawB64, rawMime, maxWidth, quality);
        if (processed.base64.length > MAX_BASE64_SCREENSHOT_CHARS) {
          return makeErrorPayload(
            'OUTPUT_LIMIT',
            `Screenshot payload (${Math.round(processed.base64.length / 1024)} KiB base64) exceeded frame cap; retry with smaller maxWidth, format='jpeg', or a specific selector`,
            true,
          );
        }

        return {
          ok: true,
          tabId,
          title: tab.title ?? '',
          url: tab.url ?? '',
          mimeType: processed.mimeType,
          ...(processed.width ? { width: processed.width } : {}),
          ...(processed.height ? { height: processed.height } : {}),
          bytes: estimateBase64Bytes(processed.base64),
          imageBase64: processed.base64,
          ...(annotatedElements ? { annotatedElements } : {}),
        };
      } finally {
        if (annotate) {
          await send('Runtime.evaluate', {
            expression: `(() => { const el = document.getElementById('__gcb_som_overlay__'); if (el) el.remove(); })()`,
            returnByValue: true,
          }).catch(() => undefined);
        }
      }
    });
  }

  private async handleReadPage(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const resolved = await this.resolveTargetTab(args);
    if ('error' in resolved) return resolved.error;
    const { tab, tabId } = resolved;
    if (!isInspectableBrowserUrl(tab.url)) {
      return makeErrorPayload(
        'PERMISSION_DENIED',
        `Cannot inspect restricted internal page '${tab.url ?? 'unknown'}'`,
      );
    }
    if (tab.discarded) {
      return makeErrorPayload(
        'PLATFORM_BLOCKED',
        `Tab #${tabId} is discarded; reload or focus it before reading DOM`,
        true,
      );
    }

    const selector =
      typeof args.selector === 'string' && args.selector.trim() ? args.selector.trim() : undefined;
    const includeText = args.includeText !== false;
    const includeInteractive = args.includeInteractive !== false;
    const includeHtml = args.includeHtml === true;
    const includeConsole = args.includeConsole !== false;
    const maxElements =
      typeof args.maxElements === 'number' && Number.isFinite(args.maxElements)
        ? Math.max(1, Math.min(200, Math.round(args.maxElements)))
        : 80;
    const maxTextChars =
      typeof args.maxTextChars === 'number' && Number.isFinite(args.maxTextChars)
        ? Math.max(200, Math.min(24_000, Math.round(args.maxTextChars)))
        : 8000;

    return this.withDebuggerSession(tabId, async (send) => {
      const evalRes = await send<CdpEvalResult>('Runtime.evaluate', {
        expression: buildReadPageExpression({
          selector,
          includeText,
          includeInteractive,
          includeHtml,
          includeConsole,
          maxElements,
          maxTextChars,
          annotate: false,
        }),
        returnByValue: true,
      });
      if (evalRes?.exceptionDetails) {
        return makeErrorPayload(
          'PLATFORM_BLOCKED',
          evalRes.exceptionDetails.exception?.description ||
            evalRes.exceptionDetails.text ||
            'Failed reading page DOM',
        );
      }
      const val = evalRes?.result?.value;
      if (!val || typeof val !== 'object') {
        return makeErrorPayload('PLATFORM_BLOCKED', 'Empty DOM read result from target tab');
      }
      const obj = val as Record<string, unknown>;
      if (obj.ok === false && typeof obj.selectorNotFound === 'string') {
        return makeErrorPayload('INVALID_ARGS', `Selector not found on page: '${obj.selectorNotFound}'`);
      }
      return {
        ...obj,
        ok: true,
        tabId,
      };
    });
  }

  private async waitForTabLoadComplete(tabId: number, timeoutMs: number): Promise<void> {
    if (typeof chrome === 'undefined' || !chrome.tabs?.get) return;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (!tab) return;
      if (tab.status === 'complete') return;
      await sleep(150);
    }
  }

  private async handleAct(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const action = typeof args.action === 'string' ? args.action.trim() : '';
    if (!action) {
      return makeErrorPayload('INVALID_ARGS', 'browser_act requires action');
    }

    // Tab-level navigation/reload/focus actions do not require CDP attach
    if (action === 'navigate') {
      const rawUrl = typeof args.url === 'string' ? args.url.trim() : '';
      if (!isNavigableBrowserUrl(rawUrl)) {
        return makeErrorPayload(
          'PERMISSION_DENIED',
          `browser_act(navigate) only allows http:// or https:// URLs (got '${rawUrl}')`,
        );
      }
      const waitMs =
        typeof args.waitMs === 'number' && Number.isFinite(args.waitMs)
          ? Math.max(0, Math.min(10_000, Math.round(args.waitMs)))
          : 400;
      let tabId: number;
      if (args.openNewTab === true) {
        const created = await createUngroupedTab({ url: rawUrl, active: false });
        if (typeof created.id !== 'number') {
          return makeErrorPayload('PLATFORM_BLOCKED', 'Failed creating new browser tab');
        }
        tabId = created.id;
      } else {
        const resolved = await this.resolveTargetTab(args);
        if ('error' in resolved) return resolved.error;
        tabId = resolved.tabId;
        await chrome.tabs.update(tabId, { url: rawUrl });
      }
      await this.waitForTabLoadComplete(tabId, 15_000);
      if (waitMs > 0) await sleep(waitMs);
      const latest = await chrome.tabs.get(tabId).catch(() => null);
      return {
        ok: true,
        action,
        tabId,
        url: latest?.url ?? rawUrl,
        title: latest?.title ?? '',
      };
    }

    const resolved = await this.resolveTargetTab(args);
    if ('error' in resolved) return resolved.error;
    const { tab, tabId } = resolved;

    if (action === 'reload') {
      await chrome.tabs.reload(tabId);
      await this.waitForTabLoadComplete(tabId, 15_000);
      const latest = await chrome.tabs.get(tabId).catch(() => null);
      return {
        ok: true,
        action,
        tabId,
        url: latest?.url ?? tab.url ?? '',
        title: latest?.title ?? tab.title ?? '',
      };
    }

    if (action === 'focus_tab') {
      if (typeof tab.windowId === 'number' && chrome.windows?.update) {
        await chrome.windows.update(tab.windowId, { focused: true }).catch(() => undefined);
      }
      await chrome.tabs.update(tabId, { active: true });
      return {
        ok: true,
        action,
        tabId,
        url: tab.url ?? '',
        title: tab.title ?? '',
      };
    }

    if (!isInspectableBrowserUrl(tab.url)) {
      return makeErrorPayload(
        'PERMISSION_DENIED',
        `Cannot control restricted internal page '${tab.url ?? 'unknown'}'`,
      );
    }

    const waitMs =
      typeof args.waitMs === 'number' && Number.isFinite(args.waitMs)
        ? Math.max(0, Math.min(10_000, Math.round(args.waitMs)))
        : DEFAULT_WAIT_AFTER_ACT_MS;

    return this.withDebuggerSession(tabId, async (send) => {
      const resolvePoint = async (): Promise<{
        x: number;
        y: number;
        isPassword?: boolean;
        targetSummary?: string;
      } | { error: Record<string, unknown> }> => {
        const ref = typeof args.ref === 'number' && Number.isFinite(args.ref) ? Math.trunc(args.ref) : null;
        const selector =
          typeof args.selector === 'string' && args.selector.trim() ? args.selector.trim() : null;
        if (ref !== null || selector !== null) {
          const expr = `(() => {
            let el = null;
            const ref = ${JSON.stringify(ref)};
            const sel = ${JSON.stringify(selector)};
            if (ref !== null && window.__gcbRefMap && window.__gcbRefMap[ref]) {
              el = window.__gcbRefMap[ref];
              if (el && !el.isConnected) el = null;
            }
            if (!el && sel) {
              const queryDeep = (root) => {
                try { const hit = root.querySelector(sel); if (hit) return hit; } catch {}
                const all = root.querySelectorAll ? root.querySelectorAll('*') : [];
                for (let i = 0; i < all.length; i += 1) {
                  if (all[i].shadowRoot) { const hit = queryDeep(all[i].shadowRoot); if (hit) return hit; }
                }
                return null;
              };
              el = queryDeep(document);
            }
            if (!el) return { found: false };
            el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
            const r = el.getBoundingClientRect();
            const isPassword = el.tagName === 'INPUT' && (el.getAttribute('type') || '').toLowerCase() === 'password';
            const label = (el.getAttribute('aria-label') || el.innerText || el.textContent || el.tagName).replace(/\\s+/g, ' ').trim().slice(0, 80);
            return {
              found: true,
              x: Math.round(r.left + r.width / 2),
              y: Math.round(r.top + r.height / 2),
              width: r.width,
              height: r.height,
              isPassword,
              targetSummary: el.tagName.toLowerCase() + (label ? ': ' + label : ''),
            };
          })()`;
          const evalRes = await send<CdpEvalResult>('Runtime.evaluate', {
            expression: expr,
            returnByValue: true,
          });
          const val = evalRes?.result?.value as
            | { found?: boolean; x?: number; y?: number; isPassword?: boolean; targetSummary?: string }
            | undefined;
          if (!val?.found || typeof val.x !== 'number' || typeof val.y !== 'number') {
            return {
              error: makeErrorPayload(
                'INVALID_ARGS',
                `Target element (${ref !== null ? `ref=#${ref}` : `selector='${selector}'`}) not found or detached; re-run browser_read_page or browser_screenshot(annotate=true)`,
              ),
            };
          }
          return {
            x: val.x,
            y: val.y,
            isPassword: Boolean(val.isPassword),
            targetSummary: val.targetSummary,
          };
        }
        if (typeof args.x === 'number' && Number.isFinite(args.x) && typeof args.y === 'number' && Number.isFinite(args.y)) {
          return { x: Math.round(args.x), y: Math.round(args.y), targetSummary: `(${Math.round(args.x)}, ${Math.round(args.y)})` };
        }
        return { error: makeErrorPayload('INVALID_ARGS', `browser_act('${action}') requires ref, selector, or (x, y)`) };
      };

      const dispatchClickAt = async (x: number, y: number, clickCount: 1 | 2) => {
        await send('Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          x,
          y,
          button: 'none',
          pointerType: 'mouse',
        });
        for (let c = 1; c <= clickCount; c += 1) {
          await send('Input.dispatchMouseEvent', {
            type: 'mousePressed',
            x,
            y,
            button: 'left',
            buttons: 1,
            clickCount: c,
            pointerType: 'mouse',
          });
          await sleep(25);
          await send('Input.dispatchMouseEvent', {
            type: 'mouseReleased',
            x,
            y,
            button: 'left',
            buttons: 0,
            clickCount: c,
            pointerType: 'mouse',
          });
          if (c < clickCount) await sleep(40);
        }
      };

      let actedCoords: { x: number; y: number } | undefined;
      let targetSummary: string | undefined;

      if (action === 'wait_for') {
        const selector = typeof args.selector === 'string' ? args.selector.trim() : '';
        const text = typeof args.text === 'string' ? args.text.trim() : '';
        if (!selector && !text) {
          return makeErrorPayload('INVALID_ARGS', 'browser_act(wait_for) requires selector or text');
        }
        const timeoutMs =
          typeof args.timeoutMs === 'number' && Number.isFinite(args.timeoutMs)
            ? Math.max(500, Math.min(30_000, Math.round(args.timeoutMs)))
            : 8_000;
        const deadline = Date.now() + timeoutMs;
        let found = false;
        while (Date.now() < deadline) {
          const checkRes = await send<CdpEvalResult>('Runtime.evaluate', {
            expression: `(() => {
              const sel = ${JSON.stringify(selector)};
              const txt = ${JSON.stringify(text)};
              if (sel) {
                const queryDeep = (root) => {
                  try { const hit = root.querySelector(sel); if (hit) return hit; } catch {}
                  const all = root.querySelectorAll ? root.querySelectorAll('*') : [];
                  for (let i = 0; i < all.length; i += 1) {
                    if (all[i].shadowRoot) { const hit = queryDeep(all[i].shadowRoot); if (hit) return hit; }
                  }
                  return null;
                };
                if (!queryDeep(document)) return false;
              }
              if (txt) {
                const bodyText = String(document.body?.innerText || '');
                if (!bodyText.includes(txt)) return false;
              }
              return true;
            })()`,
            returnByValue: true,
          });
          if (checkRes?.result?.value === true) {
            found = true;
            break;
          }
          await sleep(200);
        }
        if (!found) {
          return makeErrorPayload('TIMEOUT', `Timed out after ${timeoutMs}ms waiting for ${selector || text}`, true);
        }
      } else if (action === 'click' || action === 'double_click' || action === 'hover') {
        const pt = await resolvePoint();
        if ('error' in pt) return pt.error;
        actedCoords = { x: pt.x, y: pt.y };
        targetSummary = pt.targetSummary;
        if (action === 'hover') {
          await send('Input.dispatchMouseEvent', {
            type: 'mouseMoved',
            x: pt.x,
            y: pt.y,
            button: 'none',
            pointerType: 'mouse',
          });
        } else {
          await dispatchClickAt(pt.x, pt.y, action === 'double_click' ? 2 : 1);
        }
      } else if (action === 'type') {
        const text = typeof args.text === 'string' ? args.text : '';
        if (!text && args.clearFirst !== true) {
          return makeErrorPayload('INVALID_ARGS', 'browser_act(type) requires non-empty text (or clearFirst=true)');
        }
        if (args.ref !== undefined || args.selector !== undefined || (args.x !== undefined && args.y !== undefined)) {
          const pt = await resolvePoint();
          if ('error' in pt) return pt.error;
          if (pt.isPassword) {
            return makeErrorPayload('PERMISSION_DENIED', 'Refusing to type into a password input field');
          }
          actedCoords = { x: pt.x, y: pt.y };
          targetSummary = pt.targetSummary;
          await dispatchClickAt(pt.x, pt.y, 1);
          await sleep(40);
        } else {
          const pwdCheck = await send<CdpEvalResult>('Runtime.evaluate', {
            expression: `Boolean(document.activeElement && document.activeElement.tagName === 'INPUT' && (document.activeElement.getAttribute('type') || '').toLowerCase() === 'password')`,
            returnByValue: true,
          });
          if (pwdCheck?.result?.value === true) {
            return makeErrorPayload('PERMISSION_DENIED', 'Refusing to type into a focused password input field');
          }
        }
        if (args.clearFirst === true) {
          await send('Input.dispatchKeyEvent', {
            type: 'keyDown',
            key: 'a',
            code: 'KeyA',
            modifiers: 2,
            windowsVirtualKeyCode: 65,
            nativeVirtualKeyCode: 65,
          });
          await send('Input.dispatchKeyEvent', {
            type: 'keyUp',
            key: 'a',
            code: 'KeyA',
            modifiers: 2,
            windowsVirtualKeyCode: 65,
            nativeVirtualKeyCode: 65,
          });
          await sleep(20);
          await send('Input.dispatchKeyEvent', {
            type: 'keyDown',
            key: 'Backspace',
            code: 'Backspace',
            windowsVirtualKeyCode: 8,
            nativeVirtualKeyCode: 8,
          });
          await send('Input.dispatchKeyEvent', {
            type: 'keyUp',
            key: 'Backspace',
            code: 'Backspace',
            windowsVirtualKeyCode: 8,
            nativeVirtualKeyCode: 8,
          });
          await sleep(20);
        }
        if (text) {
          await send('Input.insertText', { text });
        }
      } else if (action === 'press_key') {
        const rawKey = typeof args.key === 'string' ? args.key : '';
        if (!rawKey.trim()) {
          return makeErrorPayload('INVALID_ARGS', 'browser_act(press_key) requires key');
        }
        const spec = resolveKeySpec(rawKey);
        const modifiers = toModifierBitmask(args.modifiers);
        await send('Input.dispatchKeyEvent', {
          type: 'keyDown',
          key: spec.key,
          code: spec.code,
          ...(spec.text && modifiers === 0 ? { text: spec.text, unmodifiedText: spec.text } : {}),
          modifiers,
          windowsVirtualKeyCode: spec.keyCode,
          nativeVirtualKeyCode: spec.keyCode,
        });
        await sleep(20);
        await send('Input.dispatchKeyEvent', {
          type: 'keyUp',
          key: spec.key,
          code: spec.code,
          modifiers,
          windowsVirtualKeyCode: spec.keyCode,
          nativeVirtualKeyCode: spec.keyCode,
        });
      } else if (action === 'scroll') {
        const deltaX = typeof args.deltaX === 'number' && Number.isFinite(args.deltaX) ? args.deltaX : 0;
        const deltaY = typeof args.deltaY === 'number' && Number.isFinite(args.deltaY) ? args.deltaY : 480;
        let sx = typeof args.x === 'number' && Number.isFinite(args.x) ? Math.round(args.x) : 300;
        let sy = typeof args.y === 'number' && Number.isFinite(args.y) ? Math.round(args.y) : 300;
        if (args.ref !== undefined || args.selector !== undefined) {
          const pt = await resolvePoint();
          if ('error' in pt) return pt.error;
          sx = pt.x;
          sy = pt.y;
          targetSummary = pt.targetSummary;
        }
        actedCoords = { x: sx, y: sy };
        await send('Input.dispatchMouseEvent', {
          type: 'mouseWheel',
          x: sx,
          y: sy,
          deltaX,
          deltaY,
          pointerType: 'mouse',
        });
      } else {
        return makeErrorPayload('INVALID_ARGS', `Unsupported browser_act action '${action}'`);
      }

      if (waitMs > 0) await sleep(waitMs);
      const postEval = await send<CdpEvalResult>('Runtime.evaluate', {
        expression: `({ url: location.href, title: document.title, scrollY: Math.round(window.scrollY), activeTag: document.activeElement?.tagName?.toLowerCase() || null })`,
        returnByValue: true,
      }).catch(() => null);
      const postState = postEval?.result?.value;

      return {
        ok: true,
        action,
        tabId,
        ...(actedCoords ? actedCoords : {}),
        ...(targetSummary ? { targetSummary } : {}),
        ...(postState && typeof postState === 'object' ? { postState } : {}),
      };
    });
  }

  private async handleEval(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const expression = typeof args.expression === 'string' ? args.expression.trim() : '';
    if (!expression) {
      return makeErrorPayload('INVALID_ARGS', 'browser_eval requires a non-empty expression');
    }
    const resolved = await this.resolveTargetTab(args);
    if ('error' in resolved) return resolved.error;
    const { tab, tabId } = resolved;
    if (!isInspectableBrowserUrl(tab.url)) {
      return makeErrorPayload(
        'PERMISSION_DENIED',
        `Cannot evaluate JS on restricted internal page '${tab.url ?? 'unknown'}'`,
      );
    }

    const awaitPromise = args.awaitPromise !== false;
    return this.withDebuggerSession(tabId, async (send) => {
      const evalRes = await send<CdpEvalResult>('Runtime.evaluate', {
        expression,
        awaitPromise,
        returnByValue: true,
        userGesture: true,
      });
      if (evalRes?.exceptionDetails) {
        return makeErrorPayload(
          'PLATFORM_BLOCKED',
          evalRes.exceptionDetails.exception?.description ||
            evalRes.exceptionDetails.text ||
            'JavaScript evaluation threw an exception',
        );
      }
      const rawVal = evalRes?.result?.value;
      const valueType = evalRes?.result?.type ?? typeof rawVal;
      let serialized: unknown = rawVal;
      let truncated = false;
      try {
        const jsonStr = JSON.stringify(rawVal);
        if (typeof jsonStr === 'string' && jsonStr.length > MAX_EVAL_RESULT_CHARS) {
          serialized = `${jsonStr.slice(0, MAX_EVAL_RESULT_CHARS)}...[truncated ${jsonStr.length - MAX_EVAL_RESULT_CHARS} chars]`;
          truncated = true;
        }
      } catch {
        serialized = evalRes?.result?.description ?? String(rawVal);
      }
      return {
        ok: true,
        tabId,
        url: tab.url ?? '',
        title: tab.title ?? '',
        valueType,
        value: serialized,
        truncated,
      };
    });
  }
}
