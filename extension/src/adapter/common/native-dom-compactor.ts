import { ClassifiedDomUserTurn, classifyDomUserTurn } from './dom-turn-classifier';
import {
  extractUserText,
  extractUserTurnBlockText,
  isStandaloneGcbResultsJson,
  isStandaloneGcbV1Json,
  normalizeCodeBlockText,
} from './display';
import { WebModelPlatform } from '../../platform/registry';
import { getPlatformDomDriver } from '../registry';
import { isInsideGcbUi, isInsideThoughts, isThoughtsElement, setGcbInternalClass } from './dom';

export type CompactorPlatform = WebModelPlatform;
export type CompactorPillKind = 'call' | 'result' | 'done' | 'ask' | 'event' | 'notice';
export type CompactorPillAlign = 'start' | 'end';

export const COMPACTOR_STYLE_ID = 'gcb-native-dom-compactor-style';
export const COMPACTOR_PILL_ATTR = 'data-gcb-compactor-pill';
export const COMPACTOR_COLLAPSED_CLASS = 'gcb-collapsed-payload';
export const COMPACTOR_OFFSCREEN_CLASS = 'gcb-history-offscreen';
export const WORKBENCH_OCCLUDED_ATTR = 'data-gcb-workbench-occluded';

export interface NativeDomCompactorOptions {
  platform: CompactorPlatform;
  doc?: Document;
  enabled?: boolean;
  throttleMs?: number;
  isGenerating?: () => boolean;
}

export interface NativeDomCompactorStats {
  compactedUserEnvelopes: number;
  compactedAssistantBlocks: number;
  offscreenTurns: number;
  skippedActiveOrEditing: number;
}

export interface NativeDomCompactorHandle {
  scan(): NativeDomCompactorStats;
  setEnabled(enabled: boolean): void;
  isEnabled(): boolean;
  setWorkbenchOccluded(occluded: boolean): void;
  dispose(options?: { preserveDom?: boolean }): void;
}

const COMPACTOR_CSS = `
.${COMPACTOR_COLLAPSED_CLASS}:not([data-gcb-expanded="true"]) {
  display: block !important;
  max-height: 0 !important;
  overflow: hidden !important;
  opacity: 0 !important;
  pointer-events: none !important;
  margin: 0 !important;
  padding: 0 !important;
  border-width: 0 !important;
}

[data-gcb-pill-layout="stack"] {
  flex-direction: column !important;
}

[data-gcb-pill-layout="stack"][data-gcb-user-expanded="true"] {
  gap: 6px;
}

.gcb-compactor-pill {
  --gcb-pill-bg: rgba(128, 128, 128, 0.12);
  --gcb-pill-bg-hover: rgba(128, 128, 128, 0.2);
  --gcb-pill-border: rgba(128, 128, 128, 0.32);
  --gcb-pill-border-hover: rgba(128, 128, 128, 0.5);
  --gcb-pill-accent: currentColor;
  display: flex;
  align-items: center;
  align-self: flex-start !important;
  justify-self: start !important;
  flex: 0 0 auto !important;
  gap: 6px;
  width: fit-content;
  max-width: 100%;
  height: auto !important;
  min-height: 0 !important;
  box-sizing: border-box;
  margin: 4px auto 4px 0;
  padding: 4px 10px;
  border-radius: 999px;
  border: 1px solid var(--gcb-pill-border);
  background: var(--gcb-pill-bg);
  color: inherit;
  color: color-mix(in srgb, currentColor 52%, var(--gcb-pill-accent) 48%);
  font-family: inherit;
  font-size: 12px;
  line-height: 1.4;
  white-space: nowrap;
  cursor: pointer;
  user-select: none;
  opacity: 0.92;
  transition: background 120ms ease, border-color 120ms ease, opacity 120ms ease;
}

.gcb-compactor-pill[data-gcb-pill-align="start"] {
  align-self: flex-start !important;
  justify-self: start !important;
  margin-left: 0 !important;
  margin-right: auto !important;
}

.gcb-compactor-pill[data-gcb-pill-align="end"] {
  align-self: flex-end !important;
  justify-self: end !important;
  margin-left: auto !important;
  margin-right: 0 !important;
}

.gcb-compactor-pill[data-gcb-pill-kind="call"] {
  --gcb-pill-bg: rgba(96, 165, 250, 0.12);
  --gcb-pill-bg-hover: rgba(96, 165, 250, 0.2);
  --gcb-pill-border: rgba(96, 165, 250, 0.34);
  --gcb-pill-border-hover: rgba(96, 165, 250, 0.54);
  --gcb-pill-accent: #60a5fa;
}

.gcb-compactor-pill[data-gcb-pill-kind="result"] {
  --gcb-pill-bg: rgba(52, 211, 153, 0.12);
  --gcb-pill-bg-hover: rgba(52, 211, 153, 0.2);
  --gcb-pill-border: rgba(52, 211, 153, 0.34);
  --gcb-pill-border-hover: rgba(52, 211, 153, 0.54);
  --gcb-pill-accent: #34d399;
}

.gcb-compactor-pill[data-gcb-pill-kind="done"] {
  --gcb-pill-bg: rgba(167, 139, 250, 0.12);
  --gcb-pill-bg-hover: rgba(167, 139, 250, 0.2);
  --gcb-pill-border: rgba(167, 139, 250, 0.34);
  --gcb-pill-border-hover: rgba(167, 139, 250, 0.54);
  --gcb-pill-accent: #a78bfa;
}

.gcb-compactor-pill[data-gcb-pill-kind="ask"] {
  --gcb-pill-bg: rgba(251, 191, 36, 0.13);
  --gcb-pill-bg-hover: rgba(251, 191, 36, 0.22);
  --gcb-pill-border: rgba(251, 191, 36, 0.36);
  --gcb-pill-border-hover: rgba(251, 191, 36, 0.56);
  --gcb-pill-accent: #f59e0b;
}

.gcb-compactor-pill[data-gcb-pill-kind="event"] {
  --gcb-pill-bg: rgba(56, 189, 248, 0.12);
  --gcb-pill-bg-hover: rgba(56, 189, 248, 0.2);
  --gcb-pill-border: rgba(56, 189, 248, 0.34);
  --gcb-pill-border-hover: rgba(56, 189, 248, 0.54);
  --gcb-pill-accent: #38bdf8;
}

.gcb-compactor-pill[data-gcb-pill-kind="notice"] {
  --gcb-pill-bg: rgba(251, 146, 60, 0.12);
  --gcb-pill-bg-hover: rgba(251, 146, 60, 0.2);
  --gcb-pill-border: rgba(251, 146, 60, 0.34);
  --gcb-pill-border-hover: rgba(251, 146, 60, 0.54);
  --gcb-pill-accent: #fb923c;
}

.gcb-compactor-pill:hover,
.gcb-compactor-pill[data-gcb-pill-expanded="true"] {
  background: var(--gcb-pill-bg-hover);
  border-color: var(--gcb-pill-border-hover);
  opacity: 1;
}

.gcb-compactor-pill::before {
  content: attr(data-gcb-pill-label);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.${COMPACTOR_OFFSCREEN_CLASS} {
  content-visibility: auto;
  contain-intrinsic-size: auto 56px;
}

html[${WORKBENCH_OCCLUDED_ATTR}="true"] .${COMPACTOR_OFFSCREEN_CLASS} {
  contain: layout style paint;
}
`;

function ensureCompactorStyle(doc: Document): void {
  const existing = doc.getElementById(COMPACTOR_STYLE_ID);
  if (existing) {
    if (existing.textContent !== COMPACTOR_CSS) {
      existing.textContent = COMPACTOR_CSS;
    }
    return;
  }
  const style = doc.createElement('style');
  style.id = COMPACTOR_STYLE_ID;
  style.setAttribute('data-gcb-ui', 'true');
  style.textContent = COMPACTOR_CSS;
  const host = doc.head || doc.documentElement;
  host?.appendChild(style);
}

function utf8ByteLength(text: string): number {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(text).length;
  }
  return text.length;
}

function formatSizeKb(bytes: number): string {
  const kb = Math.max(0.1, bytes / 1024);
  return kb >= 10 ? `${Math.round(kb)} KB` : `${kb.toFixed(1)} KB`;
}

function extractRoundNumberFromText(text: string): number | null {
  const probe =
    text.length > 2048 ? `${text.slice(0, 1024)}\n${text.slice(text.length - 1024)}` : text;
  const match =
    probe.match(/"round"\s*:\s*(\d+)/) ||
    probe.match(/第\s*(\d+)\s*轮/) ||
    probe.match(/r(\d+)\.txt/i);
  if (match?.[1]) {
    const n = Number.parseInt(match[1], 10);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return null;
}

const COMPACTOR_FAST_GCB_HINT_RE =
  /GCB\/1|GCB_MENTION_CONTEXT_START|\[(?:本轮标识|下轮回显标识|系统节奏提醒|协议自愈提醒|格式提醒|后台异步作业|后台等待已唤醒|文件锁冲突|用户追问|用户在生成中|用户在执行中|主代理追加指令)|你是当前用户授权|以下(?:为|是)本地工具|上一条回复中的\s*GCB\/1/;

const COMPACTOR_PURE_RESULTS_PREFIX_RE =
  /^(?:(?:You\s+said|你说|你說)(?:[:：])?\s*)?以下为本地工具执行结果\s*[（(]GCB\/1/;

function classifyUserEnvelopeKind(text: string): { kind: CompactorPillKind; title: string } {
  if (
    /\[(?:协议自愈提醒|格式提醒|系统节奏提醒|文件锁冲突)/.test(text) ||
    text.includes('上一条回复中的 GCB/1 协议块缺失或格式无效')
  ) {
    return { kind: 'notice', title: 'GCB 协议提醒' };
  }
  if (/\[(?:后台异步作业|后台等待已唤醒)/.test(text)) {
    return { kind: 'event', title: 'GCB 后台通知' };
  }
  return { kind: 'result', title: 'GCB 工具结果' };
}

function summarizeAssistantGcbBlock(codeText: string): {
  kind: CompactorPillKind;
  collapsedLabel: string;
  expandedLabel: string;
} {
  try {
    const parsed = JSON.parse(codeText) as {
      type?: unknown;
      kind?: unknown;
      calls?: Array<{ name?: unknown; tool?: unknown }>;
    };
    const blockType = typeof parsed?.type === 'string' ? parsed.type : typeof parsed?.kind === 'string' ? parsed.kind : '';
    if (blockType === 'done') {
      return {
        kind: 'done',
        collapsedLabel: '⚙ GCB 完成回执 · 点击展开',
        expandedLabel: '⚙ GCB 完成回执 · 点击收起',
      };
    }
    if (blockType === 'ask') {
      return {
        kind: 'ask',
        collapsedLabel: '⚙ GCB 确认请求 · 点击展开',
        expandedLabel: '⚙ GCB 确认请求 · 点击收起',
      };
    }
    if (Array.isArray(parsed?.calls) && parsed.calls.length > 0) {
      const names: string[] = [];
      for (const call of parsed.calls) {
        const rawName = typeof call?.name === 'string' ? call.name : typeof call?.tool === 'string' ? call.tool : '';
        if (rawName.trim()) {
          const t = rawName.trim();
          if (!names.includes(t)) {
            names.push(t);
          }
        }
      }
      const toolSummary =
        names.length > 3 ? `${names.slice(0, 3).join(', ')} +${names.length - 3}` : names.join(', ') || 'tool';
      return {
        kind: 'call',
        collapsedLabel: `⚙ GCB 工具调用 · ${parsed.calls.length} 项 (${toolSummary}) · 点击展开`,
        expandedLabel: `⚙ GCB 工具调用 · ${parsed.calls.length} 项 (${toolSummary}) · 点击收起`,
      };
    }
  } catch {
    // Fallback to regex extraction below
  }
  if (/"(?:type|kind)"\s*:\s*"done"/.test(codeText)) {
    return {
      kind: 'done',
      collapsedLabel: '⚙ GCB 完成回执 · 点击展开',
      expandedLabel: '⚙ GCB 完成回执 · 点击收起',
    };
  }
  if (/"(?:type|kind)"\s*:\s*"ask"/.test(codeText)) {
    return {
      kind: 'ask',
      collapsedLabel: '⚙ GCB 确认请求 · 点击展开',
      expandedLabel: '⚙ GCB 确认请求 · 点击收起',
    };
  }
  const toolMatches = Array.from(codeText.matchAll(/"(?:name|tool)"\s*:\s*"([^"]+)"/g)).map((m) => m[1]);
  const unique = Array.from(new Set(toolMatches));
  const callCount = Math.max(1, toolMatches.length);
  const toolSummary =
    unique.length > 3
      ? `${unique.slice(0, 3).join(', ')} +${unique.length - 3}`
      : unique.join(', ') || 'gcb';
  return {
    kind: 'call',
    collapsedLabel: `⚙ GCB 工具调用 · ${callCount} 项 (${toolSummary}) · 点击展开`,
    expandedLabel: `⚙ GCB 工具调用 · ${callCount} 项 (${toolSummary}) · 点击收起`,
  };
}

const NATIVE_EXPAND_TEXT_RE =
  /\b(?:expand(?:\s+(?:text|message|prompt|more|all))?|show\s+(?:more|all|full)|view\s+(?:more|all|full)|see\s+more)\b|展开(?:文本|全文|全部|更多)?|展開(?:文字|全文|全部|更多)?|显示(?:更多|全部|完整)|顯示(?:更多|全部|完整)/i;

const NATIVE_COLLAPSE_OR_OTHER_RE =
  /\b(?:collapse|show\s+less|hide|edit|modify|copy|delete|remove|share|more\s+(?:options|actions)|menu|feedback|good|bad|redo|rerun|re-run|retry|listen|audio|download|close|dismiss|thinking|thoughts?|reasoning)\b|收起|折叠|折疊|更少|隐藏|隱藏|编辑|編輯|复制|複製|删除|刪除|分享|菜单|選單|反馈|回饋|重试|重試|思考|推理/i;

const NATIVE_EXPAND_ICON_RE = /^(?:expand_more|keyboard_arrow_down|arrow_drop_down|stat_minus_1)$/i;
const NATIVE_COLLAPSE_ICON_RE = /^(?:expand_less|keyboard_arrow_up|arrow_drop_up|stat_1)$/i;

function isNativeExpandTextButton(btn: HTMLElement): boolean {
  if (isInsideGcbUi(btn) || isInsideThoughts(btn)) return false;
  if (btn instanceof HTMLButtonElement && btn.disabled) return false;
  if (btn.getAttribute('aria-disabled') === 'true') return false;
  if (btn.getAttribute('aria-expanded') === 'true') return false;

  const labelParts = [
    btn.getAttribute('aria-label') ?? '',
    btn.getAttribute('mattooltip') ?? '',
    btn.getAttribute('title') ?? '',
    btn.getAttribute('data-tooltip') ?? '',
    btn.textContent ?? '',
  ]
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();

  const iconEl = btn.querySelector<HTMLElement>('mat-icon, [fonticon], [data-mat-icon-name]');
  const iconName = (
    iconEl?.getAttribute('fonticon') ??
    iconEl?.getAttribute('data-mat-icon-name') ??
    iconEl?.textContent ??
    ''
  ).trim();

  if (iconName && NATIVE_COLLAPSE_ICON_RE.test(iconName)) {
    return false;
  }
  if (labelParts && NATIVE_COLLAPSE_OR_OTHER_RE.test(labelParts)) {
    return false;
  }
  if (labelParts && NATIVE_EXPAND_TEXT_RE.test(labelParts)) {
    return true;
  }
  if (iconName && NATIVE_EXPAND_ICON_RE.test(iconName)) {
    const cls = `${btn.className ?? ''} ${btn.getAttribute('data-test-id') ?? ''}`;
    if (btn.getAttribute('aria-expanded') === 'false' || /expand|toggle|more|truncat/i.test(cls)) {
      return true;
    }
  }
  return false;
}

function expandNativeTruncatedBlocks(targets: HTMLElement[]): number {
  let clicked = 0;
  const seen = new Set<HTMLElement>();
  for (const target of targets) {
    if (target.getAttribute('data-gcb-expanded') !== 'true') continue;
    const buttons = Array.from(target.querySelectorAll<HTMLElement>('button, [role="button"]'));
    for (const btn of buttons) {
      if (seen.has(btn)) continue;
      seen.add(btn);
      if (!isNativeExpandTextButton(btn)) continue;
      btn.click();
      clicked += 1;
    }
  }
  return clicked;
}

interface CachedUserTurnScan {
  childCount: number;
  firstChild: Node | null;
  lastChild: Node | null;
  compacted: boolean;
}

interface CachedAssistantTurnScan {
  childCount: number;
  firstChild: Node | null;
  lastChild: Node | null;
  compactedCount: number;
}

const userTurnScanCache = new WeakMap<HTMLElement, CachedUserTurnScan>();
const assistantTurnScanCache = new WeakMap<HTMLElement, CachedAssistantTurnScan>();

const TURN_CACHE_INVALIDATE_SELECTOR =
  'user-query, model-response, [data-message-author-role], [data-test-id="user-query"], [data-test-id="model-response"], ms-chat-turn, article[data-testid^="conversation-turn-"], [data-gcb-role="user-message"], [data-gcb-role="assistant-message"]';

function invalidateCompactorTurnCache(node: Node | null): void {
  if (!node) return;
  const startEl = node.nodeType === 1 ? (node as HTMLElement) : node.parentElement;
  if (!startEl) return;
  userTurnScanCache.delete(startEl);
  assistantTurnScanCache.delete(startEl);
  const turn = startEl.closest<HTMLElement>(TURN_CACHE_INVALIDATE_SELECTOR);
  if (turn) {
    userTurnScanCache.delete(turn);
    assistantTurnScanCache.delete(turn);
  }
}

function hasActiveInlineEditor(turnEl: HTMLElement): boolean {
  const first = turnEl.querySelector<HTMLElement>(
    'textarea, input[type="text"], [contenteditable="true"]',
  );
  if (!first) return false;
  if (!isInsideGcbUi(first)) return true;
  const editors = turnEl.querySelectorAll<HTMLElement>(
    'textarea, input[type="text"], [contenteditable="true"]',
  );
  for (let i = 0; i < editors.length; i += 1) {
    if (!isInsideGcbUi(editors[i]!)) return true;
  }
  return false;
}

function createCompactorPill(
  doc: Document,
  collapsedLabel: string,
  expandedLabel: string,
  targets: HTMLElement[],
  ownerEl: HTMLElement,
  opts: { kind: CompactorPillKind; align: CompactorPillAlign },
): HTMLButtonElement {
  const btn = doc.createElement('button');
  btn.type = 'button';
  btn.className = 'gcb-compactor-pill';
  btn.setAttribute('data-gcb-ui', 'true');
  btn.setAttribute(COMPACTOR_PILL_ATTR, 'true');
  btn.setAttribute('data-gcb-pill-kind', opts.kind);
  btn.setAttribute('data-gcb-pill-align', opts.align);
  btn.setAttribute('aria-hidden', 'true');
  btn.setAttribute('tabindex', '-1');
  btn.setAttribute('data-gcb-pill-label', collapsedLabel);
  btn.setAttribute('data-gcb-label-collapsed', collapsedLabel);
  btn.setAttribute('data-gcb-label-expanded', expandedLabel);

  // IMPORTANT (Red Line B): Keep pill.textContent strictly empty (`""`) and render
  // its label via CSS `::before { content: attr(data-gcb-pill-label); }` so
  // `computeStableMessageKey`, `computeAIStudioTurnKey`, `extractAssistantText`,
  // `extractUserText`, and `turn-editor.ts` see byte-identical DOM text!
  btn.addEventListener('click', (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    const isExpanded = targets.some((t) => t.getAttribute('data-gcb-expanded') === 'true');
    const nextExpanded = !isExpanded;
    for (const target of targets) {
      if (nextExpanded) {
        target.setAttribute('data-gcb-expanded', 'true');
      } else {
        target.removeAttribute('data-gcb-expanded');
      }
    }
    if (nextExpanded) {
      ownerEl.setAttribute('data-gcb-user-expanded', 'true');
      btn.setAttribute('data-gcb-pill-expanded', 'true');
      btn.setAttribute('data-gcb-pill-label', expandedLabel);
      const expandedImmediately = expandNativeTruncatedBlocks(targets);
      if (expandedImmediately === 0) {
        const schedule = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (cb: () => void) => setTimeout(cb, 0);
        schedule(() => {
          if (btn.getAttribute('data-gcb-pill-expanded') !== 'true') return;
          if (expandNativeTruncatedBlocks(targets) === 0) {
            setTimeout(() => {
              if (btn.getAttribute('data-gcb-pill-expanded') !== 'true') return;
              expandNativeTruncatedBlocks(targets);
            }, 80);
          }
        });
      }
    } else {
      ownerEl.removeAttribute('data-gcb-user-expanded');
      btn.removeAttribute('data-gcb-pill-expanded');
      btn.setAttribute('data-gcb-pill-label', collapsedLabel);
    }
  });

  return btn;
}

function restoreCompactedTurn(el: HTMLElement): void {
  userTurnScanCache.delete(el);
  assistantTurnScanCache.delete(el);
  const prev = el.previousElementSibling;
  if (prev && prev.getAttribute(COMPACTOR_PILL_ATTR) === 'true' && prev.getAttribute('data-gcb-pill-owner') === 'sibling') {
    prev.remove();
  }
  for (const pill of Array.from(el.querySelectorAll(`[${COMPACTOR_PILL_ATTR}="true"]`))) {
    pill.remove();
  }
  if (el.classList.contains(COMPACTOR_COLLAPSED_CLASS)) {
    setGcbInternalClass(el, COMPACTOR_COLLAPSED_CLASS, false);
    el.removeAttribute('data-gcb-expanded');
  }
  for (const node of Array.from(el.querySelectorAll(`.${COMPACTOR_COLLAPSED_CLASS}`))) {
    setGcbInternalClass(node, COMPACTOR_COLLAPSED_CLASS, false);
    node.removeAttribute('data-gcb-expanded');
  }
  el.removeAttribute('data-gcb-compacted');
  el.removeAttribute('data-gcb-user-expanded');
  el.removeAttribute('data-gcb-pill-layout');
}

function collectPlatformTurns(
  doc: Document,
  platform: CompactorPlatform,
): { userEls: HTMLElement[]; assistantEls: HTMLElement[] } {
  return getPlatformDomDriver(platform).collectTurns(doc);
}

function findOuterTurnContainer(el: HTMLElement, platform: CompactorPlatform): HTMLElement {
  return getPlatformDomDriver(platform).findOuterTurnContainer(el);
}

const BUILTIN_COMPACTOR_EXPLICIT_SELECTORS = new Set([
  'pre code.language-gcb',
  'code[data-language="gcb"]',
  'code-block[data-lang="gcb"] pre',
  'pre[data-gcb-fence="true"]',
  'ms-code-block[data-lang="gcb"] pre',
  '[data-code-block="true"][data-language="gcb"] code',
]);

function findAssistantGcbBlockContainers(
  assistantEl: HTMLElement,
  platform: CompactorPlatform,
): Array<{ container: HTMLElement; codeText: string; alreadyCollapsed?: boolean }> {
  const results: Array<{ container: HTMLElement; codeText: string; alreadyCollapsed?: boolean }> = [];
  const seenContainers = new Set<HTMLElement>();
  const explicitSelectors = getPlatformDomDriver(platform).gcbCodeBlockSelectors;
  const customExplicitSelectors = explicitSelectors.filter(
    (sel) => !BUILTIN_COMPACTOR_EXPLICIT_SELECTORS.has(sel),
  );

  const tryRegister = (
    blockEl: HTMLElement,
    rawContainer: HTMLElement,
    requireStandaloneV1: boolean,
  ) => {
    if (rawContainer === assistantEl || seenContainers.has(rawContainer)) {
      return;
    }
    // Fast path: already collapsed in a previous scan -> skip textContent extraction & JSON.parse!
    if (rawContainer.classList.contains(COMPACTOR_COLLAPSED_CLASS)) {
      seenContainers.add(rawContainer);
      results.push({ container: rawContainer, codeText: '', alreadyCollapsed: true });
      return;
    }
    const rawText = blockEl.textContent ?? '';
    if (!rawText) return;
    if (requireStandaloneV1 && (rawText.length < 18 || rawText.indexOf('{') === -1 || rawText.indexOf('}') === -1)) {
      return;
    }
    const codeText = normalizeCodeBlockText(rawText);
    if (!codeText || isStandaloneGcbResultsJson(codeText)) {
      return;
    }
    if (requireStandaloneV1 && !isStandaloneGcbV1Json(codeText)) {
      return;
    }
    seenContainers.add(rawContainer);
    results.push({ container: rawContainer, codeText });
  };

  // Only run custom runtime-overridden selectors via querySelectorAll when present.
  if (customExplicitSelectors.length > 0 && assistantEl.querySelector(customExplicitSelectors.join(', '))) {
    for (const sel of customExplicitSelectors) {
      for (const block of Array.from(assistantEl.querySelectorAll<HTMLElement>(sel))) {
        if (isInsideGcbUi(block) || block.closest('blockquote') || isInsideThoughts(block, assistantEl)) {
          continue;
        }
        const rawContainer =
          block.closest<HTMLElement>('code-block, ms-code-block, [data-code-block="true"]') ??
          block.closest<HTMLElement>('pre') ??
          block;
        if (rawContainer && assistantEl.contains(rawContainer)) {
          tryRegister(block, rawContainer, false);
        }
      }
    }
    if (results.length > 0) return results;
  }

  // Single-pass pruned linear DFS over `assistantEl` collecting both explicit GCB blocks and generic
  // standalone GCB/1 JSON blocks in O(N), skipping thoughts, blockquotes, GCB UI, and empty code blocks.
  const explicitMatches: Array<{ container: HTMLElement; codeText: string; alreadyCollapsed?: boolean }> = [];
  const explicitSeen = new Set<HTMLElement>();
  const genericCandidates: Array<{ blockEl: HTMLElement; container: HTMLElement }> = [];

  const recordExplicit = (blockEl: HTMLElement, container: HTMLElement) => {
    if (container === assistantEl || explicitSeen.has(container)) return;
    if (container.classList.contains(COMPACTOR_COLLAPSED_CLASS)) {
      explicitSeen.add(container);
      explicitMatches.push({ container, codeText: '', alreadyCollapsed: true });
      return;
    }
    const rawText = blockEl.textContent ?? '';
    if (!rawText.trim()) return;
    const codeText = normalizeCodeBlockText(rawText);
    if (!codeText || isStandaloneGcbResultsJson(codeText)) return;
    explicitSeen.add(container);
    explicitMatches.push({ container, codeText });
  };

  const stack: Element[] = [];
  for (let c = assistantEl.lastElementChild; c; c = c.previousElementSibling) {
    stack.push(c);
  }
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur.id === 'gcb-inpage-workbench-host' || cur.getAttribute('data-gcb-ui') === 'true') {
      continue;
    }
    const tag = cur.tagName;
    if (tag === 'BLOCKQUOTE' || tag === 'SVG' || tag === 'STYLE' || tag === 'SCRIPT' || tag === 'NOSCRIPT') {
      continue;
    }
    if (isThoughtsElement(cur)) {
      continue;
    }

    const isCodeWrapper =
      tag === 'CODE-BLOCK' ||
      tag === 'MS-CODE-BLOCK' ||
      cur.getAttribute('data-code-block') === 'true';
    if (isCodeWrapper) {
      const box = cur as HTMLElement;
      if (box.classList.contains(COMPACTOR_COLLAPSED_CLASS)) {
        if (!explicitSeen.has(box)) {
          explicitSeen.add(box);
          explicitMatches.push({ container: box, codeText: '', alreadyCollapsed: true });
        }
        continue;
      }
      const isExplicitWrapper =
        box.getAttribute('data-lang') === 'gcb' ||
        box.getAttribute('data-language') === 'gcb';
      const codeEl = (box.getElementsByTagName('code')[0] as HTMLElement | undefined) ?? null;
      const preEl = (box.getElementsByTagName('pre')[0] as HTMLElement | undefined) ?? null;
      const sourceEl = codeEl ?? preEl;
      if (sourceEl) {
        const isExplicitSource =
          isExplicitWrapper ||
          (codeEl !== null &&
            (codeEl.classList.contains('language-gcb') ||
              codeEl.getAttribute('data-language') === 'gcb')) ||
          (preEl !== null && preEl.getAttribute('data-gcb-fence') === 'true');
        if (isExplicitSource) {
          recordExplicit(sourceEl, box);
        } else {
          genericCandidates.push({ blockEl: sourceEl, container: box });
        }
      }
      continue;
    }

    if (tag === 'PRE') {
      const pre = cur as HTMLElement;
      if (pre.classList.contains(COMPACTOR_COLLAPSED_CLASS)) {
        if (!explicitSeen.has(pre)) {
          explicitSeen.add(pre);
          explicitMatches.push({ container: pre, codeText: '', alreadyCollapsed: true });
        }
        continue;
      }
      const codeEl = (pre.getElementsByTagName('code')[0] as HTMLElement | undefined) ?? null;
      const sourceEl = codeEl ?? pre;
      const isExplicit =
        pre.getAttribute('data-gcb-fence') === 'true' ||
        (codeEl !== null &&
          (codeEl.classList.contains('language-gcb') ||
            codeEl.getAttribute('data-language') === 'gcb'));
      if (isExplicit) {
        recordExplicit(sourceEl, pre);
      } else {
        genericCandidates.push({ blockEl: sourceEl, container: pre });
      }
      continue;
    }

    if (tag === 'CODE' && cur.getAttribute('data-language') === 'gcb') {
      recordExplicit(cur as HTMLElement, cur as HTMLElement);
      continue;
    }

    for (let c = cur.lastElementChild; c; c = c.previousElementSibling) {
      stack.push(c);
    }
  }

  if (explicitMatches.length > 0) {
    return explicitMatches;
  }
  for (let i = 0; i < genericCandidates.length; i += 1) {
    const cand = genericCandidates[i]!;
    tryRegister(cand.blockEl, cand.container, true);
  }
  return results;
}

function compactUserEnvelopeTurn(
  doc: Document,
  userEl: HTMLElement,
  fallbackRoundIndex: number,
): boolean {
  if (userEl.getAttribute('data-gcb-compacted') === 'user-envelope') {
    return true;
  }
  if (userEl.getAttribute('data-gcb-user-expanded') === 'true') {
    return false;
  }
  const cached = userTurnScanCache.get(userEl);
  if (
    cached &&
    cached.childCount === userEl.childNodes.length &&
    cached.firstChild === userEl.firstChild &&
    cached.lastChild === userEl.lastChild
  ) {
    return cached.compacted;
  }
  const recordUserScan = (compacted: boolean): boolean => {
    userTurnScanCache.set(userEl, {
      childCount: userEl.childNodes.length,
      firstChild: userEl.firstChild,
      lastChild: userEl.lastChild,
      compacted,
    });
    return compacted;
  };

  const quickText = (userEl.textContent ?? '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\u00A0/g, ' ')
    .trim();
  if (!quickText) return recordUserScan(false);

  // Fast path 1: plain non-GCB user message -> skip expensive DOM cloneNode(true) entirely.
  if (quickText.length < 4000 && !COMPACTOR_FAST_GCB_HINT_RE.test(quickText)) {
    return recordUserScan(false);
  }

  // Fast path 2: large pure machine-generated GCB/1 tool-results turn -> skip DOM cloneNode(true).
  const isPureLargeResultsEnvelope =
    quickText.length > 2048 &&
    COMPACTOR_PURE_RESULTS_PREFIX_RE.test(quickText.slice(0, 200)) &&
    !quickText.includes('[GCB_MENTION_CONTEXT_START]');

  const rawText = isPureLargeResultsEnvelope
    ? quickText
    : extractUserTurnBlockText(userEl) || extractUserText(userEl);
  if (!rawText) return recordUserScan(false);

  // V9: Collapse [GCB_MENTION_CONTEXT_START]...[GCB_MENTION_CONTEXT_END] child paragraph blocks inside
  // historical user turns while keeping the user's natural language prompt 100% visible!
  if (!isPureLargeResultsEnvelope && rawText.includes('[GCB_MENTION_CONTEXT_START]')) {
    const blockEls = Array.from(userEl.querySelectorAll<HTMLElement>('p, div, pre')).filter(
      (n) => !isInsideGcbUi(n) && n.getAttribute(COMPACTOR_PILL_ATTR) !== 'true',
    );
    let inMentionSpan = false;
    const spanNodes: HTMLElement[] = [];
    for (const blk of blockEls) {
      const txt = (blk.textContent ?? '').trim();
      if (txt.includes('[GCB_MENTION_CONTEXT_START]')) {
        inMentionSpan = true;
      }
      if (inMentionSpan) {
        // Only collapse leaf-ish blocks that don't also wrap `[用户需求]` user prose outside the block
        const wrapsOutsideUserReq =
          txt.includes('[用户需求]') &&
          txt.indexOf('[用户需求]') > txt.lastIndexOf('[GCB_MENTION_CONTEXT_END]');
        if (!wrapsOutsideUserReq) {
          spanNodes.push(blk);
        }
      }
      if (inMentionSpan && txt.includes('[GCB_MENTION_CONTEXT_END]')) {
        inMentionSpan = false;
      }
    }
    const outermostSpanNodes = spanNodes.filter(
      (el) => !spanNodes.some((other) => other !== el && other.contains(el)),
    );
    if (outermostSpanNodes.length > 0 && outermostSpanNodes[0]?.parentElement) {
      let mentionBytes = 0;
      for (const n of outermostSpanNodes) {
        mentionBytes += utf8ByteLength(n.textContent ?? '');
        setGcbInternalClass(n, COMPACTOR_COLLAPSED_CLASS, true);
      }
      const anchor = outermostSpanNodes[0]!;
      const pill = createCompactorPill(
        doc,
        `📎 GCB @提及预加载上下文 · ${formatSizeKb(mentionBytes)} · 点击展开`,
        '📎 GCB @提及预加载上下文 · 点击收起',
        outermostSpanNodes,
        userEl,
        { kind: 'event', align: 'end' },
      );
      anchor.parentElement!.insertBefore(pill, anchor);
      userEl.setAttribute('data-gcb-compacted', 'user-envelope');
      return recordUserScan(true);
    }
  }

  const classified: ClassifiedDomUserTurn = isPureLargeResultsEnvelope
    ? { isInternalGcbEnvelope: true, hasGcbWrapper: true }
    : classifyDomUserTurn(rawText);
  if (!classified.isInternalGcbEnvelope) {
    return recordUserScan(false);
  }

  const hasVisibleUserText =
    Boolean(classified.extractedUserPrompt?.trim()) ||
    Boolean(classified.extractedSteeringTexts && classified.extractedSteeringTexts.length > 0);

  // If this turn contains the user's initial prompt or mid-run Steering instructions,
  // never hide the whole bubble; only collapse standalone GCB result code blocks inside it if any.
  if (hasVisibleUserText) {
    const codeContainers = Array.from(
      userEl.querySelectorAll<HTMLElement>('code-block, ms-code-block, pre'),
    ).filter((node) => {
      if (isInsideGcbUi(node) || node === userEl) return false;
      const text = normalizeCodeBlockText(node.textContent ?? '');
      return Boolean(text && isStandaloneGcbResultsJson(text));
    });
    if (codeContainers.length === 0) {
      return recordUserScan(false);
    }
    let compactedAny = false;
    for (const container of codeContainers) {
      if (container.classList.contains(COMPACTOR_COLLAPSED_CLASS)) {
        compactedAny = true;
        continue;
      }
      const bytes = utf8ByteLength(container.textContent ?? '');
      const round = extractRoundNumberFromText(container.textContent ?? '') ?? fallbackRoundIndex;
      const collapsedLabel = `⚙ GCB 工具结果 · 第 ${round} 轮 · ${formatSizeKb(bytes)} · 点击展开`;
      const expandedLabel = `⚙ GCB 工具结果 · 第 ${round} 轮 · 点击收起`;
      setGcbInternalClass(container, COMPACTOR_COLLAPSED_CLASS, true);
      const pill = createCompactorPill(doc, collapsedLabel, expandedLabel, [container], userEl, {
        kind: 'result',
        align: 'end',
      });
      container.parentElement?.insertBefore(pill, container);
      compactedAny = true;
    }
    if (compactedAny) {
      userEl.setAttribute('data-gcb-compacted', 'user-envelope');
    }
    return recordUserScan(compactedAny);
  }

  const bytes = utf8ByteLength(rawText);
  const round = extractRoundNumberFromText(rawText) ?? fallbackRoundIndex;
  const { kind: envelopeKind, title: envelopeTitle } = classifyUserEnvelopeKind(rawText);
  const collapsedLabel = `⚙ ${envelopeTitle} · 第 ${round} 轮 · ${formatSizeKb(bytes)} · 点击展开`;
  const expandedLabel = `⚙ ${envelopeTitle} · 第 ${round} 轮 · 点击收起`;

  // Prefer collapsing direct element children inside `userEl` so the pill lives cleanly inside `userEl`.
  const payloadChildren = Array.from(userEl.children).filter(
    (child): child is HTMLElement =>
      child.nodeType === 1 &&
      child.getAttribute(COMPACTOR_PILL_ATTR) !== 'true' &&
      !isInsideGcbUi(child),
  );

  // Check if `userEl` has non-whitespace direct text nodes outside element children
  const hasDirectText = Array.from(userEl.childNodes).some(
    (n) => n.nodeType === 3 && (n.textContent ?? '').trim().length > 0,
  );

  if (payloadChildren.length > 0 && !hasDirectText) {
    for (const child of payloadChildren) {
      setGcbInternalClass(child, COMPACTOR_COLLAPSED_CLASS, true);
    }
    const pill = createCompactorPill(doc, collapsedLabel, expandedLabel, payloadChildren, userEl, {
      kind: envelopeKind,
      align: 'end',
    });
    userEl.insertBefore(pill, userEl.firstChild);
    userEl.setAttribute('data-gcb-compacted', 'user-envelope');
    userEl.setAttribute('data-gcb-pill-layout', 'stack');
    return recordUserScan(true);
  }

  // Flat text node inside `userEl`: collapse `userEl` itself and insert pill as immediate previous sibling.
  if (userEl.parentElement) {
    setGcbInternalClass(userEl, COMPACTOR_COLLAPSED_CLASS, true);
    const pill = createCompactorPill(doc, collapsedLabel, expandedLabel, [userEl], userEl, {
      kind: envelopeKind,
      align: 'end',
    });
    pill.setAttribute('data-gcb-pill-owner', 'sibling');
    userEl.parentElement.insertBefore(pill, userEl);
    userEl.setAttribute('data-gcb-compacted', 'user-envelope');
    return recordUserScan(true);
  }

  return recordUserScan(false);
}

function compactAssistantGcbBlocks(
  doc: Document,
  assistantEl: HTMLElement,
  platform: CompactorPlatform,
): number {
  if (assistantEl.getAttribute('data-gcb-user-expanded') === 'true') {
    return 0;
  }
  const cached = assistantTurnScanCache.get(assistantEl);
  if (
    cached &&
    cached.childCount === assistantEl.childNodes.length &&
    cached.firstChild === assistantEl.firstChild &&
    cached.lastChild === assistantEl.lastChild &&
    (cached.compactedCount === 0 || assistantEl.getAttribute('data-gcb-compacted') === 'assistant-gcb')
  ) {
    return cached.compactedCount;
  }

  const blocks = findAssistantGcbBlockContainers(assistantEl, platform);
  if (blocks.length === 0) {
    assistantTurnScanCache.set(assistantEl, {
      childCount: assistantEl.childNodes.length,
      firstChild: assistantEl.firstChild,
      lastChild: assistantEl.lastChild,
      compactedCount: 0,
    });
    return 0;
  }

  let count = 0;
  for (const { container, codeText, alreadyCollapsed } of blocks) {
    if (alreadyCollapsed || container.classList.contains(COMPACTOR_COLLAPSED_CLASS)) {
      count += 1;
      continue;
    }
    const summary = summarizeAssistantGcbBlock(codeText);
    setGcbInternalClass(container, COMPACTOR_COLLAPSED_CLASS, true);
    const pill = createCompactorPill(
      doc,
      summary.collapsedLabel,
      summary.expandedLabel,
      [container],
      assistantEl,
      { kind: summary.kind, align: 'start' },
    );
    container.parentElement?.insertBefore(pill, container);
    count += 1;
  }

  if (count > 0) {
    assistantEl.setAttribute('data-gcb-compacted', 'assistant-gcb');
  }
  assistantTurnScanCache.set(assistantEl, {
    childCount: assistantEl.childNodes.length,
    firstChild: assistantEl.firstChild,
    lastChild: assistantEl.lastChild,
    compactedCount: count,
  });
  return count;
}

export function compactNativePageHistoryOnce(
  doc: Document,
  platform: CompactorPlatform,
  opts: { generating?: boolean } = {},
): NativeDomCompactorStats {
  ensureCompactorStyle(doc);

  const generating = Boolean(opts.generating);
  const tailGuard = generating ? 2 : 1;
  const offscreenTailGuard = 2;
  const { userEls, assistantEls } = collectPlatformTurns(doc, platform);

  const stats: NativeDomCompactorStats = {
    compactedUserEnvelopes: 0,
    compactedAssistantBlocks: 0,
    offscreenTurns: 0,
    skippedActiveOrEditing: 0,
  };

  const userCompactLimit = Math.max(0, userEls.length - tailGuard);
  const assistantCompactLimit = Math.max(0, assistantEls.length - tailGuard);
  const userOffscreenLimit = Math.max(0, userEls.length - offscreenTailGuard);
  const assistantOffscreenLimit = Math.max(0, assistantEls.length - offscreenTailGuard);

  const hotContainers = new Set<HTMLElement>();
  for (let i = userOffscreenLimit; i < userEls.length; i += 1) {
    const el = userEls[i];
    if (el) hotContainers.add(findOuterTurnContainer(el, platform));
  }
  for (let i = assistantOffscreenLimit; i < assistantEls.length; i += 1) {
    const el = assistantEls[i];
    if (el) hotContainers.add(findOuterTurnContainer(el, platform));
  }

  // Process user turns
  for (let i = 0; i < userEls.length; i += 1) {
    const el = userEls[i];
    if (!el) continue;
    const outer = findOuterTurnContainer(el, platform);

    if (i >= userCompactLimit || hasActiveInlineEditor(el)) {
      stats.skippedActiveOrEditing += 1;
      if (el.getAttribute('data-gcb-compacted')) {
        restoreCompactedTurn(el);
      }
      setGcbInternalClass(outer, COMPACTOR_OFFSCREEN_CLASS, false);
      continue;
    }

    if (compactUserEnvelopeTurn(doc, el, i + 1)) {
      stats.compactedUserEnvelopes += 1;
    }

    if (i < userOffscreenLimit && !hotContainers.has(outer)) {
      setGcbInternalClass(outer, COMPACTOR_OFFSCREEN_CLASS, true);
      stats.offscreenTurns += 1;
    } else {
      setGcbInternalClass(outer, COMPACTOR_OFFSCREEN_CLASS, false);
    }
  }

  // Process assistant turns
  for (let i = 0; i < assistantEls.length; i += 1) {
    const el = assistantEls[i];
    if (!el) continue;
    const outer = findOuterTurnContainer(el, platform);

    if (i >= assistantCompactLimit) {
      stats.skippedActiveOrEditing += 1;
      if (el.getAttribute('data-gcb-compacted')) {
        restoreCompactedTurn(el);
      }
      setGcbInternalClass(outer, COMPACTOR_OFFSCREEN_CLASS, false);
      continue;
    }

    stats.compactedAssistantBlocks += compactAssistantGcbBlocks(doc, el, platform);

    if (i < assistantOffscreenLimit && !hotContainers.has(outer)) {
      setGcbInternalClass(outer, COMPACTOR_OFFSCREEN_CLASS, true);
      stats.offscreenTurns += 1;
    } else {
      setGcbInternalClass(outer, COMPACTOR_OFFSCREEN_CLASS, false);
    }
  }

  return stats;
}

export function clearNativePageCompaction(doc: Document): void {
  for (const pill of Array.from(doc.querySelectorAll(`[${COMPACTOR_PILL_ATTR}="true"]`))) {
    pill.remove();
  }
  for (const node of Array.from(doc.querySelectorAll(`.${COMPACTOR_COLLAPSED_CLASS}`))) {
    setGcbInternalClass(node, COMPACTOR_COLLAPSED_CLASS, false);
    node.removeAttribute('data-gcb-expanded');
  }
  for (const node of Array.from(doc.querySelectorAll(`.${COMPACTOR_OFFSCREEN_CLASS}`))) {
    setGcbInternalClass(node, COMPACTOR_OFFSCREEN_CLASS, false);
  }
  for (const node of Array.from(doc.querySelectorAll<HTMLElement>('[data-gcb-compacted]'))) {
    userTurnScanCache.delete(node);
    assistantTurnScanCache.delete(node);
    node.removeAttribute('data-gcb-compacted');
  }
  for (const node of Array.from(doc.querySelectorAll<HTMLElement>('[data-gcb-user-expanded]'))) {
    userTurnScanCache.delete(node);
    assistantTurnScanCache.delete(node);
    node.removeAttribute('data-gcb-user-expanded');
  }
  for (const node of Array.from(doc.querySelectorAll('[data-gcb-pill-layout]'))) {
    node.removeAttribute('data-gcb-pill-layout');
  }
  doc.getElementById(COMPACTOR_STYLE_ID)?.remove();
}

function hasResidualCompactionArtifacts(doc: Document): boolean {
  return Boolean(
    doc.getElementById(COMPACTOR_STYLE_ID) ||
      doc.querySelector(
        `[${COMPACTOR_PILL_ATTR}="true"], .${COMPACTOR_COLLAPSED_CLASS}, .${COMPACTOR_OFFSCREEN_CLASS}, [data-gcb-compacted]`,
      ),
  );
}

export function mountNativeDomCompactor(
  options: NativeDomCompactorOptions,
): NativeDomCompactorHandle {
  const doc = options.doc ?? document;
  const throttleMs = Math.max(50, options.throttleMs ?? 250);
  const generatingThrottleMs =
    options.throttleMs !== undefined ? throttleMs : Math.max(throttleMs, 800);
  let enabled = options.enabled !== false;
  let disposed = false;
  let workbenchOccluded = false;
  let ownsOccludedAttr = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let observer: MutationObserver | null = null;

  const syncWorkbenchOccludedAttr = () => {
    if (disposed) return;
    if (workbenchOccluded && enabled) {
      ensureCompactorStyle(doc);
      doc.documentElement?.setAttribute(WORKBENCH_OCCLUDED_ATTR, 'true');
      ownsOccludedAttr = true;
    } else if (ownsOccludedAttr) {
      doc.documentElement?.removeAttribute(WORKBENCH_OCCLUDED_ATTR);
      ownsOccludedAttr = false;
    }
  };

  const runScan = (): NativeDomCompactorStats => {
    if (disposed || !enabled) {
      return {
        compactedUserEnvelopes: 0,
        compactedAssistantBlocks: 0,
        offscreenTurns: 0,
        skippedActiveOrEditing: 0,
      };
    }
    return compactNativePageHistoryOnce(doc, options.platform, {
      generating: options.isGenerating ? options.isGenerating() : false,
    });
  };

  const scheduleScan = () => {
    if (disposed || !enabled || timer !== null) return;
    const delay = options.isGenerating?.() ? generatingThrottleMs : throttleMs;
    timer = setTimeout(() => {
      timer = null;
      runScan();
    }, delay);
  };

  const startObserver = () => {
    if (observer || disposed || typeof MutationObserver === 'undefined' || !doc.body) {
      return;
    }
    observer = new MutationObserver((records) => {
      if (!enabled || disposed) return;
      let shouldSchedule = false;
      for (let i = 0; i < records.length; i += 1) {
        const rec = records[i]!;
        const targetEl = rec.target && rec.target.nodeType === 1 ? (rec.target as Element) : null;
        if (targetEl && isInsideGcbUi(targetEl)) {
          continue;
        }
        let hasExternalNode = false;
        if (rec.addedNodes.length === 0 && rec.removedNodes.length === 0) {
          hasExternalNode = true;
        } else {
          for (let j = 0; j < rec.addedNodes.length; j += 1) {
            const node = rec.addedNodes[j]!;
            if (node.nodeType !== 1 || !isInsideGcbUi(node as Element)) {
              hasExternalNode = true;
              break;
            }
          }
          if (!hasExternalNode) {
            for (let j = 0; j < rec.removedNodes.length; j += 1) {
              const node = rec.removedNodes[j]!;
              if (node.nodeType !== 1 || !isInsideGcbUi(node as Element)) {
                hasExternalNode = true;
                break;
              }
            }
          }
        }
        if (hasExternalNode) {
          invalidateCompactorTurnCache(rec.target);
          shouldSchedule = true;
        }
      }
      if (shouldSchedule) {
        scheduleScan();
      }
    });
    observer.observe(doc.body, { childList: true, subtree: true });
  };

  if (enabled) {
    ensureCompactorStyle(doc);
    runScan();
    startObserver();
  }

  return {
    scan: runScan,
    setEnabled(next: boolean) {
      const normalized = Boolean(next);
      if (enabled === normalized) {
        if (!normalized && !disposed) {
          if (hasResidualCompactionArtifacts(doc)) {
            clearNativePageCompaction(doc);
          }
          syncWorkbenchOccludedAttr();
        }
        return;
      }
      enabled = normalized;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (enabled) {
        ensureCompactorStyle(doc);
        runScan();
        startObserver();
        syncWorkbenchOccludedAttr();
      } else {
        observer?.disconnect();
        observer = null;
        clearNativePageCompaction(doc);
        syncWorkbenchOccludedAttr();
      }
    },
    isEnabled() {
      return enabled;
    },
    setWorkbenchOccluded(occluded: boolean) {
      workbenchOccluded = Boolean(occluded);
      syncWorkbenchOccludedAttr();
    },
    dispose(disposeOptions?: { preserveDom?: boolean }) {
      disposed = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      observer?.disconnect();
      observer = null;
      if (!disposeOptions?.preserveDom) {
        clearNativePageCompaction(doc);
      }
      if (ownsOccludedAttr || !disposeOptions?.preserveDom) {
        doc.documentElement?.removeAttribute(WORKBENCH_OCCLUDED_ATTR);
        ownsOccludedAttr = false;
      }
    },
  };
}
