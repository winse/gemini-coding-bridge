import { isElementVisible, isInsideGcbUi } from './dom';

export const SELECTOR_OVERRIDES_STORAGE_KEY = 'gcb_selector_overrides_v1';
/**
 * Locally learned (last-known-good) selectors per platform/anchor, persisted in `chrome.storage.local`.
 * Different users may be gray-released into different upstream UI variants, so whichever built-in
 * selector actually matched last time is tried first on the next lookup.
 */
export const SELECTOR_LEARNED_STORAGE_KEY = 'gcb_selector_learned_v1';
/** Keep a few recent winners per anchor so users bouncing between UI variants (e.g. new home vs. old chat page) stay fast. */
const MAX_LEARNED_PER_ANCHOR = 3;

export type SelectorTier = 'override' | 'learned' | 'primary' | 'fallback' | 'semantic';

export interface TieredSelectorChain {
  /** High-precision platform-specific primary selectors (e.g. custom elements / official data-testids). */
  readonly primary: readonly string[];
  /** Secondary structural fallback selectors when primary classes/tags drift. */
  readonly fallback: readonly string[];
  /** Broad semantic / WAI-ARIA / GCB test-hook selectors as last-resort degradation tier. */
  readonly semantic: readonly string[];
}

export interface SelectorAnchorOverride {
  primary?: readonly string[];
  fallback?: readonly string[];
  semantic?: readonly string[];
  mode?: 'prepend' | 'replace';
}

export type PlatformSelectorOverridesMap = Record<
  string,
  Record<string, SelectorAnchorOverride>
>;

export type AnchorHealthStatus = 'ok' | 'degraded' | 'broken' | 'inactive';

export interface AnchorHealthEntry {
  anchor: string;
  required: boolean;
  status: AnchorHealthStatus;
  matchedTier: SelectorTier | null;
  matchedSelector: string | null;
  matchCount: number;
  overrideApplied: boolean;
}

export interface DomHealthReport {
  platform: string;
  status: 'healthy' | 'degraded' | 'broken';
  checkedAtMs: number;
  routePath: string;
  overridesApplied: boolean;
  failedAnchors: string[];
  degradedAnchors: string[];
  anchors: AnchorHealthEntry[];
  /** Privacy-sanitized structural DOM summary safe to paste into GitHub selector-broken issues. */
  sanitizedSummary: string;
}

export interface AnchorProbeSpec {
  readonly anchor: string;
  readonly chain: TieredSelectorChain;
  readonly required: boolean;
  /** When true, only count visible elements outside GCB UI (default: true). */
  readonly visibleOnly?: boolean;
  /** When true, traverse open Shadow DOM roots on miss (defaults to `true` only on Flow). */
  readonly deepShadow?: boolean;
}

let activeOverrides: PlatformSelectorOverridesMap = {};
let overridesVersion = 0;

function dedupeSelectors(items: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of items) {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function normalizeOverrideRule(raw: unknown): SelectorAnchorOverride | null {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed ? { primary: [trimmed], mode: 'prepend' } : null;
  }
  if (Array.isArray(raw)) {
    const list = dedupeSelectors(raw.filter((x): x is string => typeof x === 'string'));
    return list.length > 0 ? { primary: list, mode: 'prepend' } : null;
  }
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const rec = raw as Record<string, unknown>;
  const rule: SelectorAnchorOverride = {};
  for (const tier of ['primary', 'fallback', 'semantic'] as const) {
    const v = rec[tier];
    if (typeof v === 'string' && v.trim()) {
      rule[tier] = [v.trim()];
    } else if (Array.isArray(v)) {
      const list = dedupeSelectors(v.filter((x): x is string => typeof x === 'string'));
      if (list.length > 0) {
        rule[tier] = list;
      }
    }
  }
  if (!rule.primary && !rule.fallback && !rule.semantic) {
    return null;
  }
  rule.mode = rec.mode === 'replace' ? 'replace' : 'prepend';
  return rule;
}

/**
 * Applies `~/.gcb/selector-overrides.json` payload pushed from `gcb-host` at startup/handshake
 * or reloaded on-demand, taking effect immediately across all platform selector chains.
 */
export function applySelectorOverrides(rawMap: unknown): PlatformSelectorOverridesMap {
  const next: PlatformSelectorOverridesMap = {};
  if (rawMap && typeof rawMap === 'object') {
    const rootObj = rawMap as Record<string, unknown>;
    const source =
      rootObj.platforms && typeof rootObj.platforms === 'object'
        ? (rootObj.platforms as Record<string, unknown>)
        : rootObj;
    for (const [platKey, platVal] of Object.entries(source)) {
      if (!platVal || typeof platVal !== 'object') continue;
      const normPlat = platKey.trim().toLowerCase();
      if (!normPlat) continue;
      const anchors: Record<string, SelectorAnchorOverride> = {};
      for (const [anchorKey, anchorVal] of Object.entries(platVal as Record<string, unknown>)) {
        const cleanRule = normalizeOverrideRule(anchorVal);
        if (cleanRule) {
          anchors[anchorKey.trim()] = cleanRule;
        }
      }
      if (Object.keys(anchors).length > 0) {
        next[normPlat] = anchors;
      }
    }
  }
  activeOverrides = next;
  overridesVersion += 1;
  return activeOverrides;
}

export function clearSelectorOverrides(): void {
  activeOverrides = {};
  overridesVersion += 1;
}

export function getActiveSelectorOverrides(): PlatformSelectorOverridesMap {
  return activeOverrides;
}

/** platform -> anchor -> MRU list of last-known-good selectors (most recent first). */
export type LearnedSelectorsMap = Record<string, Record<string, string[]>>;

let learnedSelectors: LearnedSelectorsMap = {};
let learnedPersistor: ((map: LearnedSelectorsMap) => void) | null = null;

function cloneLearned(map: LearnedSelectorsMap): LearnedSelectorsMap {
  const out: LearnedSelectorsMap = {};
  for (const [plat, anchors] of Object.entries(map)) {
    out[plat] = {};
    for (const [anchor, list] of Object.entries(anchors)) {
      out[plat][anchor] = [...list];
    }
  }
  return out;
}

/** Hydrates learned selectors from `chrome.storage.local[SELECTOR_LEARNED_STORAGE_KEY]`. */
export function applyLearnedSelectors(rawMap: unknown): LearnedSelectorsMap {
  const next: LearnedSelectorsMap = {};
  if (rawMap && typeof rawMap === 'object') {
    for (const [platKey, platVal] of Object.entries(rawMap as Record<string, unknown>)) {
      if (!platVal || typeof platVal !== 'object') continue;
      const normPlat = platKey.trim().toLowerCase();
      if (!normPlat) continue;
      const anchors: Record<string, string[]> = {};
      for (const [anchorKey, list] of Object.entries(platVal as Record<string, unknown>)) {
        if (!Array.isArray(list)) continue;
        const clean = dedupeSelectors(list.filter((x): x is string => typeof x === 'string')).slice(
          0,
          MAX_LEARNED_PER_ANCHOR,
        );
        if (clean.length > 0) anchors[anchorKey.trim()] = clean;
      }
      if (Object.keys(anchors).length > 0) next[normPlat] = anchors;
    }
  }
  learnedSelectors = next;
  overridesVersion += 1;
  return learnedSelectors;
}

export function getLearnedSelectors(): LearnedSelectorsMap {
  return cloneLearned(learnedSelectors);
}

export function clearLearnedSelectors(): void {
  learnedSelectors = {};
  overridesVersion += 1;
}

/** Registers a callback (e.g. `chrome.storage.local.set`) invoked whenever the learned map changes. */
export function setLearnedSelectorsPersistor(fn: ((map: LearnedSelectorsMap) => void) | null): void {
  learnedPersistor = fn;
}

/**
 * Records `selector` as the most recent winner for `platform/anchor`.
 * Returns true when the stored MRU order actually changed (and the persistor was notified).
 */
export function recordLearnedSelector(platform: string, anchor: string, selector: string): boolean {
  const plat = platform.trim().toLowerCase();
  const sel = selector.trim();
  if (!plat || !anchor || !sel) return false;
  const prev = learnedSelectors[plat]?.[anchor] ?? [];
  if (prev[0] === sel) return false;
  const nextList = [sel, ...prev.filter((s) => s !== sel)].slice(0, MAX_LEARNED_PER_ANCHOR);
  learnedSelectors = {
    ...learnedSelectors,
    [plat]: { ...(learnedSelectors[plat] ?? {}), [anchor]: nextList },
  };
  overridesVersion += 1;
  try {
    learnedPersistor?.(cloneLearned(learnedSelectors));
  } catch {
    // Persistence is best-effort; in-memory learning still applies for this page session.
  }
  return true;
}

export interface EffectiveSelectorChain {
  override: string[];
  /** Last-known-good selectors (subset of the configured chain), tried right after user overrides. */
  learned: string[];
  primary: string[];
  fallback: string[];
  semantic: string[];
  overrideApplied: boolean;
}

function resolveConfiguredSelectorChain(
  platform: string,
  anchorName: string,
  base: TieredSelectorChain,
): Omit<EffectiveSelectorChain, 'learned'> {
  const rule = activeOverrides[platform.toLowerCase()]?.[anchorName];
  if (!rule) {
    return {
      override: [],
      primary: [...base.primary],
      fallback: [...base.fallback],
      semantic: [...base.semantic],
      overrideApplied: false,
    };
  }

  if (rule.mode === 'replace') {
    return {
      override: dedupeSelectors(rule.primary ?? []),
      primary: rule.primary ? [] : [...base.primary],
      fallback: rule.fallback ? dedupeSelectors(rule.fallback) : [...base.fallback],
      semantic: rule.semantic ? dedupeSelectors(rule.semantic) : [...base.semantic],
      overrideApplied: true,
    };
  }

  // Default: prepend user overrides ahead of built-in tiers
  return {
    override: dedupeSelectors(rule.primary ?? []),
    primary: [...base.primary],
    fallback: dedupeSelectors([...(rule.fallback ?? []), ...base.fallback]),
    semantic: dedupeSelectors([...(rule.semantic ?? []), ...base.semantic]),
    overrideApplied: true,
  };
}

export function resolveEffectiveSelectorChain(
  platform: string,
  anchorName: string,
  base: TieredSelectorChain,
): EffectiveSelectorChain {
  const configured = resolveConfiguredSelectorChain(platform, anchorName, base);
  // Only trust learned selectors that are still part of the current configured chain, so stale
  // entries from older extension versions (or removed overrides) can never hijack lookups.
  const allowed = new Set([
    ...configured.override,
    ...configured.primary,
    ...configured.fallback,
    ...configured.semantic,
  ]);
  const learned = (learnedSelectors[platform.toLowerCase()]?.[anchorName] ?? []).filter((s) =>
    allowed.has(s),
  );
  return { ...configured, learned };
}

export function resolveFlattenedSelectors(
  platform: string,
  anchorName: string,
  base: TieredSelectorChain,
): readonly string[] {
  const eff = resolveEffectiveSelectorChain(platform, anchorName, base);
  return dedupeSelectors([
    ...eff.override,
    ...eff.learned,
    ...eff.primary,
    ...eff.fallback,
    ...eff.semantic,
  ]);
}

/**
 * Wraps a platform's `TieredSelectorChain` record into a backwards-compatible flat selector object
 * whose properties dynamically reflect runtime `~/.gcb/selector-overrides.json` hot-patches.
 */
export function createLiveSelectorTable<K extends string>(
  platform: string,
  tiered: Record<K, TieredSelectorChain>,
): Record<K, readonly string[]> {
  const obj = {} as Record<K, readonly string[]>;
  for (const key of Object.keys(tiered) as K[]) {
    let cachedVersion = -1;
    let cachedValue: readonly string[] = [];
    Object.defineProperty(obj, key, {
      enumerable: true,
      configurable: false,
      get: () => {
        if (cachedVersion !== overridesVersion) {
          cachedValue = resolveFlattenedSelectors(platform, key, tiered[key]);
          cachedVersion = overridesVersion;
        }
        return cachedValue;
      },
    });
  }
  return obj;
}

/**
 * Queries an ordinary document and any open Shadow DOM roots below it.
 *
 * Flow has progressively moved parts of its Angular composer into custom elements. A
 * light-DOM-only query can therefore report a required anchor as broken while the
 * controls are visible and interactive in an open shadow root. Keep this helper
 * deliberately limited to open roots. Closed roots cannot be inspected by a content
 * script and should remain diagnosable as unavailable.
 */
export function querySelectorAllDeep(root: ParentNode, selector: string): Element[] {
  const out: Element[] = [];
  const seen = new Set<Element>();
  const roots: ParentNode[] = [root];
  const visitedRoots = new Set<ParentNode>();

  while (roots.length > 0) {
    const current = roots.pop()!;
    if (visitedRoots.has(current)) continue;
    visitedRoots.add(current);

    let matches: Element[] = [];
    try {
      matches = Array.from(current.querySelectorAll(selector));
    } catch {
      // A malformed local override must never abort the remaining selector tiers.
      matches = [];
    }
    for (const el of matches) {
      if (!seen.has(el)) {
        seen.add(el);
        out.push(el);
      }
    }

    // The vast majority of Flow anchors remain in the light DOM. Avoid walking every
    // host element on every selector when the current root already produced a match.
    // If there is no light-DOM hit, inspect open roots where a custom element may own
    // the composer. This keeps the deep fallback resilient without adding a noticeable
    // cost to the normal path.
    if (matches.length > 0) continue;

    // Avoid allocating a full `Array.from(querySelectorAll('*'))` snapshot on large DOMs;
    // iterate a live collection and skip GCB UI roots (whose Shadow DOM is never a host target).
    let hosts: ArrayLike<Element> = [];
    try {
      hosts =
        typeof (current as Document | Element).getElementsByTagName === 'function'
          ? (current as Document | Element).getElementsByTagName('*')
          : current.querySelectorAll('*');
    } catch {
      hosts = [];
    }
    for (let i = 0; i < hosts.length; i += 1) {
      const host = hosts[i]!;
      const shadow = (host as HTMLElement).shadowRoot;
      if (shadow && !visitedRoots.has(shadow) && !isInsideGcbUi(host)) {
        roots.push(shadow);
      }
    }
    if (current instanceof Element) {
      const ownShadow = (current as HTMLElement).shadowRoot;
      if (ownShadow && !visitedRoots.has(ownShadow) && !isInsideGcbUi(current)) {
        roots.push(ownShadow);
      }
    }
  }
  return out;
}

function safeQueryMatchCount(
  doc: Document,
  selector: string,
  visibleOnly: boolean,
  deepShadow: boolean,
): number {
  try {
    const all: ArrayLike<Element> = deepShadow
      ? querySelectorAllDeep(doc, selector)
      : doc.querySelectorAll(selector);
    const total = all.length;
    if (total === 0) return 0;
    if (!visibleOnly) {
      let count = 0;
      for (let i = 0; i < total; i += 1) {
        if (!isInsideGcbUi(all[i]!)) count += 1;
      }
      return count;
    }
    // For large lists (e.g. 200+ historical conversation turns), confirm visibility from the
    // newest/oldest items instead of calling `isElementVisible` on every historical node.
    if (total > 24) {
      const probes = [total - 1, total - 2, total - 3, 0, 1, 2];
      for (const idx of probes) {
        if (idx < 0 || idx >= total) continue;
        const el = all[idx]!;
        if (!isInsideGcbUi(el) && isElementVisible(el)) {
          return total;
        }
      }
    }
    let count = 0;
    for (let i = 0; i < total; i += 1) {
      const el = all[i]!;
      if (!isInsideGcbUi(el) && isElementVisible(el)) {
        count += 1;
      }
    }
    return count;
  } catch {
    return 0;
  }
}

function sanitizeUiAttrValue(raw: string | null): string | null {
  if (!raw) return null;
  let cleaned = raw.replace(/\s+/g, ' ');
  if (cleaned.includes('@')) {
    cleaned = cleaned.replace(
      /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,128}\.[A-Za-z]{2,24}/g,
      '<email>',
    );
  }
  cleaned = cleaned.replace(/\b(?:sk-|ghp_|AIza)[A-Za-z0-9_-]{8,}\b/g, '<token>').trim();
  if (!cleaned) return null;
  return cleaned.length > 44 ? `${cleaned.slice(0, 41)}...` : cleaned;
}

function formatSanitizedElementSkeleton(el: Element): string {
  const tag = el.tagName.toLowerCase();
  const attrs: string[] = [];
  const id = el.getAttribute('id');
  if (id && id.length <= 48) attrs.push(`id="${id}"`);
  const role = el.getAttribute('role');
  if (role) attrs.push(`role="${role}"`);
  const testId = el.getAttribute('data-testid') ?? el.getAttribute('data-test-id');
  if (testId) attrs.push(`data-testid="${testId.slice(0, 48)}"`);
  const ce = el.getAttribute('contenteditable');
  if (ce) attrs.push(`contenteditable="${ce}"`);
  const typeAttr = el.getAttribute('type');
  if (typeAttr) attrs.push(`type="${typeAttr}"`);
  const aria = sanitizeUiAttrValue(el.getAttribute('aria-label'));
  if (aria) attrs.push(`aria-label="${aria}"`);
  const cls = (el.getAttribute('class') ?? '')
    .trim()
    .split(/\s+/)
    .filter((c) => c && c.length <= 36)
    .slice(0, 4)
    .join(' ');
  if (cls) attrs.push(`class="${cls}"`);
  return `<${tag}${attrs.length > 0 ? ' ' + attrs.join(' ') : ''}>`;
}

/**
 * Generates a strictly sanitized, privacy-safe Markdown DOM diagnostic summary.
 * NEVER extracts conversation text, user drafts, code blocks, query strings, or emails.
 */
export function buildSanitizedDomDiagnosticSummary(
  report: Omit<DomHealthReport, 'sanitizedSummary'>,
  doc: Document,
): string {
  const lines: string[] = [
    `### GCB DOM Selector Health Diagnostic (Sanitized)`,
    `- Platform: \`${report.platform}\``,
    `- Status: \`${report.status}\``,
    `- Route path: \`${report.routePath}\``,
    `- Local overrides active: \`${report.overridesApplied ? 'yes' : 'no'}\``,
    `- Checked at: \`${new Date(report.checkedAtMs).toISOString()}\``,
  ];

  if (report.failedAnchors.length > 0) {
    lines.push(`- Broken anchors: ${report.failedAnchors.map((a) => `\`${a}\``).join(', ')}`);
  }
  if (report.degradedAnchors.length > 0) {
    lines.push(`- Degraded anchors: ${report.degradedAnchors.map((a) => `\`${a}\``).join(', ')}`);
  }

  if (report.status === 'broken') {
    const bodyChildren = doc.body
      ? Array.from(doc.body.children).filter((el) => !isInsideGcbUi(el)).length
      : 0;
    const hasMain = Array.from(doc.querySelectorAll('main')).some(
      (el) => !isInsideGcbUi(el) && isElementVisible(el),
    );
    const visibleButtons = Array.from(doc.querySelectorAll('button, [role="button"]')).filter(
      (el) => !isInsideGcbUi(el) && isElementVisible(el),
    ).length;
    const visibleInputs = Array.from(
      doc.querySelectorAll('textarea, input, [contenteditable="true"], [role="textbox"]'),
    ).filter((el) => !isInsideGcbUi(el) && isElementVisible(el)).length;
    const hasProgressbar = Array.from(
      doc.querySelectorAll('[role="progressbar"], [aria-busy="true"], mat-spinner, mat-progress-bar'),
    ).some((el) => !isInsideGcbUi(el) && isElementVisible(el));
    const hasDialog = Array.from(
      doc.querySelectorAll('[role="dialog"], [role="alertdialog"], mat-dialog-container, dialog[open]'),
    ).some((el) => !isInsideGcbUi(el) && isElementVisible(el));
    lines.push(
      `- Document state: readyState=\`${doc.readyState ?? 'unknown'}\`, bodyChildren=${bodyChildren}, hasMain=${hasMain ? 'yes' : 'no'}, visibleButtons=${visibleButtons}, visibleInputs=${visibleInputs}, hasProgressbar=${hasProgressbar ? 'yes' : 'no'}, hasDialog=${hasDialog ? 'yes' : 'no'}`,
    );
  }

  lines.push('', '#### Anchor Tier Matrix');
  for (const a of report.anchors) {
    const tierInfo = a.matchedTier ? `${a.matchedTier} (${a.matchedSelector})` : 'none';
    lines.push(
      `- \`${a.anchor}\` [${a.status}${a.required ? ', required' : ''}${a.overrideApplied ? ', override' : ''}]: ${tierInfo}`,
    );
  }

  // Include structural-only skeleton of top visible composer/button candidates (NO innerText!)
  let candidates = Array.from(
    doc.querySelectorAll(
      'textarea, [contenteditable="true"], [role="textbox"], form button, footer button, main button[aria-label], [data-testid*="send" i], [data-test-id*="send" i]',
    ),
  )
    .filter((el) => !isInsideGcbUi(el) && isElementVisible(el))
    .slice(0, 12);

  // When broken and no primary composer/button candidate matched (e.g. splash/landing/dialog/loading screen),
  // fall back to broader structural-only landmarks & interactive controls (still strictly zero textContent!).
  if (candidates.length === 0 && report.status === 'broken') {
    candidates = Array.from(
      doc.querySelectorAll(
        'main, header, [role="dialog"], mat-dialog-container, [role="progressbar"], [aria-busy="true"], button, [role="button"], input, a[href]',
      ),
    )
      .filter((el) => !isInsideGcbUi(el) && isElementVisible(el))
      .slice(0, 12);
  }

  if (candidates.length > 0) {
    lines.push('', '#### Sanitized Interactive DOM Skeleton (no message content)');
    lines.push('```html');
    for (const node of candidates) {
      lines.push(formatSanitizedElementSkeleton(node));
    }
    lines.push('```');
  } else if (report.status === 'broken') {
    lines.push(
      '',
      '#### Sanitized Interactive DOM Skeleton (no message content)',
      '- `(no visible interactive elements detected — page may still be hydrating or hidden)`',
    );
  }

  lines.push(
    '',
    '> Tip: You can hot-patch broken anchors locally in `~/.gcb/selector-overrides.json` without waiting for a release.',
  );
  return lines.join('\n');
}

/**
 * Runs a lightweight 3-tier DOM health probe (`Override -> Primary -> Fallback -> Semantic/ARIA`)
 * after page initialization or override reload.
 */
export function runDomSelectorHealthProbe(
  platform: string,
  doc: Document,
  locationHref: string,
  specs: readonly AnchorProbeSpec[],
): DomHealthReport {
  let routePath = '/';
  try {
    routePath = new URL(locationHref || 'https://example.invalid/').pathname || '/';
  } catch {
    routePath = '/';
  }

  const anchors: AnchorHealthEntry[] = [];
  const failedAnchors: string[] = [];
  const degradedAnchors: string[] = [];
  let overridesApplied = false;

  const defaultDeepShadow = platform.trim().toLowerCase() === 'flow';

  for (const spec of specs) {
    const visibleOnly = spec.visibleOnly !== false;
    const deepShadow = spec.deepShadow ?? defaultDeepShadow;
    const eff = resolveEffectiveSelectorChain(platform, spec.anchor, spec.chain);
    if (eff.overrideApplied) {
      overridesApplied = true;
    }

    let matchedTier: SelectorTier | null = null;
    let matchedSelector: string | null = null;
    let matchCount = 0;

    const orderedTiers: Array<[SelectorTier, readonly string[]]> = [
      ['override', eff.override],
      ['learned', eff.learned],
      ['primary', eff.primary],
      ['fallback', eff.fallback],
      ['semantic', eff.semantic],
    ];

    for (const [tier, selectors] of orderedTiers) {
      for (const sel of selectors) {
        const hitCount = safeQueryMatchCount(doc, sel, visibleOnly, deepShadow);
        if (hitCount > 0) {
          matchedTier = tier;
          matchedSelector = sel;
          matchCount = hitCount;
          break;
        }
      }
      if (matchedTier) break;
    }

    // Upstream UIs are gray-released per user, so ANY tier hit (incl. fallback/semantic) is healthy.
    // The winner is remembered locally and tried first next time; only a total miss is reported.
    if (matchedTier && matchedTier !== 'override' && matchedSelector) {
      recordLearnedSelector(platform, spec.anchor, matchedSelector);
    }

    let status: AnchorHealthStatus;
    if (matchedTier) {
      status = 'ok';
    } else if (spec.required) {
      status = 'broken';
      failedAnchors.push(spec.anchor);
    } else {
      status = 'inactive';
    }

    anchors.push({
      anchor: spec.anchor,
      required: spec.required,
      status,
      matchedTier,
      matchedSelector,
      matchCount,
      overrideApplied: eff.overrideApplied,
    });
  }

  const overallStatus: DomHealthReport['status'] =
    failedAnchors.length > 0
      ? 'broken'
      : degradedAnchors.length > 0
        ? 'degraded'
        : 'healthy';

  const partial = {
    platform,
    status: overallStatus,
    checkedAtMs: Date.now(),
    routePath,
    overridesApplied,
    failedAnchors,
    degradedAnchors,
    anchors,
  };

  return {
    ...partial,
    sanitizedSummary: buildSanitizedDomDiagnosticSummary(partial, doc),
  };
}
