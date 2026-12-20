import { classifyDomUserTurn } from '../common/dom-turn-classifier';
import {
  collapseRepeatedStatusText,
  extractAssistantDisplay,
  extractAssistantText,
  extractAssistantThinkingStatus,
  extractRawGcbFences,
  extractUserTurnBlockText,
  isStandaloneGcbResultsJson,
  isStandaloneGcbV1Json,
  isThinkingOnlyPlaceholderText,
  measureAssistantThoughtsLength,
  normalizeCodeBlockText,
  stripTurnMetadataTimestampLines,
} from '../common/display';
import {
  detectPlatformHumanIntervention,
  isButtonInteractable,
  isElementVisible,
  isHiddenWithinTurn,
  isInsideGcbUi,
  isInsideHostModalDialog,
  isInsideThoughts,
  PLATFORM_BLOCK_KEYWORDS,
} from '../common/dom';
import { ConversationSnapshot, ConversationTranscript, DomTranscriptTurn } from '../common/types';
import {
  CHATGPT_BUSY_DOC_SELECTOR,
  CHATGPT_CANVAS_BUSY_CARD_SELECTOR,
  CHATGPT_CANVAS_OR_CODE_BUSY_LABEL_RE,
  CHATGPT_INLINE_PLATFORM_ERROR_RE,
  CHATGPT_RESPONSE_ACTIONS_SELECTOR,
  CHATGPT_SELECTORS,
  CHATGPT_STOP_LABEL_RE,
  CHATGPT_TURN_BUSY_SELECTOR,
  isInsideChatGptTurn,
  isVoiceOrNonSendChatGptButton,
} from './selectors';

const LOCALE_PREFIX_RE = /^\/[a-z]{2}(?:-[A-Za-z]{2,4}){0,2}(?=\/|$)/;

const NON_STOP_VOICE_BUTTON_RE =
  /\b(?:voice|speech|dictate|dictation|microphone|audio|read\s+aloud|attach|upload)\b|语音|語音|听写|聽寫|麦克风|上传|附件/i;

const SPEAKER_HEADING_USER_RE = /^(?:you\s+said|你说|你說)\s*[:：]?$/i;
const SPEAKER_HEADING_ASSISTANT_RE =
  /^(?:chatgpt\s+said|chatgpt\s*[说說]|chatgpt\s*(?:回答|回复)|assistant\s+said|助手[说說]|模型[说說])\s*[:：]?$/i;

const ASSISTANT_ONLY_ACTION_SELECTOR = [
  '[data-testid="good-response-turn-action-button"]',
  '[data-testid="bad-response-turn-action-button"]',
  '[data-testid="regenerate-turn-action-button"]',
  'button[aria-label*="Good response" i]',
  'button[aria-label*="Bad response" i]',
  'button[aria-label*="Read aloud" i]',
  'button[aria-label*="Regenerate" i]',
  'button[aria-label*="Share" i]',
  'button[aria-label*="好回复"]',
  'button[aria-label*="最佳回复"]',
  'button[aria-label*="差回复"]',
  'button[aria-label*="点赞"]',
  'button[aria-label*="点踩"]',
  'button[aria-label*="有帮助"]',
  'button[aria-label*="无帮助"]',
  'button[aria-label*="朗读"]',
  'button[aria-label*="重新生成"]',
  'button[aria-label*="分享"]',
].join(', ');

const USER_EDIT_ACTION_SELECTOR = [
  '[data-testid="edit-turn-action-button"]',
  'button[aria-label="Edit message" i]',
  'button[aria-label="Edit" i]',
  'button[aria-label*="编辑消息"]',
  'button[aria-label="编辑"]',
].join(', ');

const USER_GCB_PROMPT_MARKER_RE =
  /\[(?:本轮标识|工作方式|用户追问|执行纪律|输出协议|下轮回显标识)\]|你是当前用户授权本地项目|GCB\/1\s+工具结果/;

const DYNAMIC_TIMESTAMP_DIVIDER_RE =
  /^(?:今天|昨天|前天|today|yesterday|\d{4}[/-]\d{1,2}[/-]\d{1,2})?\s*\d{1,2}:\d{2}(?:\s*(?:AM|PM))?$/i;

const DYNAMIC_FEEDBACK_OR_DISCLAIMER_RE =
  /(?:到目前为止[，,]?\s*这段对话对你有帮助吗|这段对话对你有帮助吗|is this conversation helpful so far|was this response helpful|chatgpt\s*可能会犯错|chatgpt\s+can\s+make\s+mistakes|检查重要信息|check\s+important\s+info)/i;

const ACTION_BAR_NON_RESPONSE_BTN_RE =
  /\b(?:stop|cancel|skip\s+thinking|answer\s+now|edit|send|submit|attach|upload|voice|dictate|microphone|wrap|expand|collapse|show\s+more|show\s+less)\b|停止|取消|跳过思考|立即回答|编辑|发送|附件|上传|语音|显示更多|显示更少|展开|收起/i;

function isDynamicNonTurnNoiseText(txt: string): boolean {
  const clean = txt.replace(/\s+/g, ' ').trim();
  if (!clean) return true;
  if (DYNAMIC_TIMESTAMP_DIVIDER_RE.test(clean)) return true;
  if (clean.length <= 140 && DYNAMIC_FEEDBACK_OR_DISCLAIMER_RE.test(clean)) {
    return !clean.includes('{"v"') && !clean.includes('"type"');
  }
  return false;
}

function isInsideFeedbackBanner(el: HTMLElement, stopAt: HTMLElement): boolean {
  let cur: HTMLElement | null = el.parentElement;
  let depth = 0;
  while (cur && cur !== stopAt && depth < 5) {
    const txt = (cur.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (txt.length > 0 && txt.length <= 140 && DYNAMIC_FEEDBACK_OR_DISCLAIMER_RE.test(txt)) {
      return !txt.includes('"type"');
    }
    if (txt.length > 180) break;
    cur = cur.parentElement;
    depth += 1;
  }
  return false;
}

function readCodeNodeText(node: HTMLElement): string {
  const cmLines = Array.from(node.querySelectorAll<HTMLElement>('.cm-line'));
  if (cmLines.length > 0) {
    return cmLines.map((line) => line.textContent ?? '').join('\n');
  }
  return node.textContent ?? '';
}

function extractBalancedGcbAiJsonObjects(rawText: string): string[] {
  if (!rawText || !rawText.includes('{') || !rawText.includes('"type"')) return [];
  const found: string[] = [];
  const seen = new Set<string>();
  let idx = 0;
  while (idx < rawText.length) {
    const start = rawText.indexOf('{', idx);
    if (start === -1) break;
    let depth = 0;
    let inStr = false;
    let escaped = false;
    let end = -1;
    for (let i = start; i < rawText.length; i += 1) {
      const ch = rawText[i]!;
      if (inStr) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inStr = false;
        }
      } else if (ch === '"') {
        inStr = true;
      } else if (ch === '{') {
        depth += 1;
      } else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    if (end === -1) break;
    const candidate = normalizeCodeBlockText(rawText.slice(start, end + 1));
    if (
      candidate &&
      !seen.has(candidate) &&
      isStandaloneGcbV1Json(candidate) &&
      !isStandaloneGcbResultsJson(candidate)
    ) {
      seen.add(candidate);
      found.push(candidate);
    }
    idx = end + 1;
  }
  return found;
}

function hasVisibleIconActionBar(turnEl: HTMLElement): boolean {
  const buttons = Array.from(turnEl.querySelectorAll<HTMLButtonElement>('button')).filter((b) => {
    if (
      isInsideGcbUi(b) ||
      isInsideThoughts(b) ||
      isHiddenWithinTurn(b, turnEl) ||
      b.disabled ||
      b.getAttribute('aria-disabled') === 'true'
    ) {
      return false;
    }
    if (b.closest('pre, code, .cm-editor, .cm-content, [role="code"], blockquote, form')) {
      return false;
    }
    if (isInsideFeedbackBanner(b, turnEl)) return false;
    const visibleText = (b.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (visibleText.length > 4) return false;
    const label = [
      b.getAttribute('aria-label') ?? '',
      b.getAttribute('title') ?? '',
      b.getAttribute('data-testid') ?? '',
      visibleText,
    ]
      .join(' ')
      .trim();
    if (label && ACTION_BAR_NON_RESPONSE_BTN_RE.test(label)) return false;
    return true;
  });

  if (buttons.length < 3) return false;
  const byParent = new Map<HTMLElement, number>();
  for (const b of buttons) {
    const parent = b.parentElement;
    if (!parent || parent === turnEl) continue;
    const next = (byParent.get(parent) ?? 0) + 1;
    if (next >= 3) return true;
    byParent.set(parent, next);
  }
  return false;
}

function hasValidAssistantOnlyAction(el: HTMLElement): boolean {
  const btns = Array.from(el.querySelectorAll<HTMLElement>(ASSISTANT_ONLY_ACTION_SELECTOR));
  for (const btn of btns) {
    if (
      !isInsideGcbUi(btn) &&
      !isInsideThoughts(btn) &&
      !btn.closest('pre, code, .cm-editor, blockquote, form') &&
      !isInsideFeedbackBanner(btn, el)
    ) {
      return true;
    }
  }
  return hasVisibleIconActionBar(el);
}

function classifyDynamicTurnElement(el: HTMLElement): 'user' | 'assistant' | null {
  const explicit = classifyChatGptTurnRole(el);
  if (explicit) return explicit;
  if (el.matches('form, header, nav, aside, style, script') || el.querySelector('form')) {
    return null;
  }
  const txt = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
  if (isDynamicNonTurnNoiseText(txt)) return null;

  const hasAssistantAction = hasValidAssistantOnlyAction(el);
  const hasUserEdit = Boolean(
    Array.from(el.querySelectorAll<HTMLElement>(USER_EDIT_ACTION_SELECTOR)).some(
      (b) => !isInsideGcbUi(b) && !b.closest('pre, code, .cm-editor, form'),
    ),
  );
  const hasAiGcbJson = extractBalancedGcbAiJsonObjects(txt).length > 0;
  const hasUserPromptMarker = USER_GCB_PROMPT_MARKER_RE.test(txt);

  if (hasAiGcbJson && !hasUserPromptMarker) return 'assistant';
  if (hasUserPromptMarker && !hasAssistantAction) return 'user';
  if (hasAssistantAction && !hasUserEdit && !hasUserPromptMarker) return 'assistant';
  if (hasUserEdit && !hasAssistantAction) return 'user';
  if (isThinkingOnlyPlaceholderText(extractBlockTextForThinkingProbe(el))) return 'assistant';
  return null;
}

function findMinimalMatchingDescendants(
  root: HTMLElement,
  fastGate: (text: string) => boolean,
  exactMatch: (el: HTMLElement, text: string) => boolean,
  out: HTMLElement[],
  depth = 0,
): void {
  if (depth > 40) return;
  const walk = (node: HTMLElement, d: number): boolean => {
    if (
      d > 40 ||
      isInsideGcbUi(node) ||
      isInsideThoughts(node) ||
      node.matches('form, nav, aside, header, script, style, svg, blockquote')
    ) {
      return false;
    }
    const txt = node.textContent ?? '';
    if (!fastGate(txt) || !exactMatch(node, txt)) {
      return false;
    }
    let matchedChild = false;
    for (const child of Array.from(node.children)) {
      if (child.nodeType === 1 && walk(child as HTMLElement, d + 1)) {
        matchedChild = true;
      }
    }
    if (!matchedChild) {
      out.push(node);
    }
    return true;
  };

  for (const child of Array.from(root.children)) {
    if (child.nodeType === 1) {
      walk(child as HTMLElement, depth + 1);
    }
  }
}

function collectDynamicTurnAnchors(mainRoot: HTMLElement): HTMLElement[] {
  const anchors: HTMLElement[] = [];
  const seen = new Set<HTMLElement>();
  const pushAnchor = (el: HTMLElement | null) => {
    if (
      !el ||
      seen.has(el) ||
      isInsideGcbUi(el) ||
      isInsideThoughts(el) ||
      el.closest('form, nav, aside, header, blockquote') ||
      isInsideFeedbackBanner(el, mainRoot)
    ) {
      return;
    }
    seen.add(el);
    anchors.push(el);
  };

  // Pass A: Minimal DOM nodes containing a complete balanced GCB/1 AI JSON object
  // (works regardless of tag/class: `<pre><code>`, CodeMirror 6 `.cm-line`, Shiki/Prism `<span>` tokens, custom widgets)
  findMinimalMatchingDescendants(
    mainRoot,
    (txt) => txt.includes('{') && txt.includes('"type"'),
    (_el, txt) => extractBalancedGcbAiJsonObjects(txt).length > 0,
    anchors,
  );
  for (const a of anchors) seen.add(a);

  // Pass B: Minimal DOM nodes containing GCB user prompt markers
  const userPromptNodes: HTMLElement[] = [];
  findMinimalMatchingDescendants(
    mainRoot,
    (txt) =>
      txt.includes('[') ||
      txt.includes('你是当前用户授权本地项目') ||
      txt.includes('GCB/1'),
    (_el, txt) => USER_GCB_PROMPT_MARKER_RE.test(txt),
    userPromptNodes,
  );
  for (const u of userPromptNodes) pushAnchor(u);

  // Pass C: Assistant & User action buttons (excluding feedback banners and code-block toolbars)
  for (const btn of Array.from(
    mainRoot.querySelectorAll<HTMLElement>(
      `${ASSISTANT_ONLY_ACTION_SELECTOR}, ${USER_EDIT_ACTION_SELECTOR}`,
    ),
  )) {
    if (btn.closest('pre, code, .cm-editor, .cm-content')) continue;
    pushAnchor(btn);
  }

  // Pass D: Thinking-only placeholder blocks (e.g. `正在思考` / `Thinking…`)
  for (const node of Array.from(mainRoot.querySelectorAll<HTMLElement>('div, p, span, button'))) {
    if (node.childElementCount > 2 || isInsideGcbUi(node) || node.closest('form, nav, aside, header')) {
      continue;
    }
    const txt = (node.textContent ?? '').trim();
    if (txt.length > 0 && txt.length <= 48 && isThinkingOnlyPlaceholderText(txt)) {
      pushAnchor(node);
    }
  }

  return anchors;
}

function getElementDomDepth(el: HTMLElement, stopAt: HTMLElement): number {
  let depth = 0;
  let cur: HTMLElement | null = el;
  while (cur && cur !== stopAt && depth < 64) {
    depth += 1;
    cur = cur.parentElement;
  }
  return depth;
}

function isSubstantiveCandidateTurnElement(el: HTMLElement): boolean {
  if (
    isInsideGcbUi(el) ||
    el.matches('form, header, nav, aside, style, script, hr') ||
    el.querySelector('form')
  ) {
    return false;
  }
  const txt = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
  if (!txt || txt.length <= 1 || isDynamicNonTurnNoiseText(txt)) {
    return false;
  }
  return true;
}

function appendDynamicTurnsFromContainer(
  container: HTMLElement,
  out: Array<{ role: 'user' | 'assistant'; el: HTMLElement }>,
  depth = 0,
): void {
  const candidates = Array.from(container.children).filter(
    (child): child is HTMLElement =>
      child.nodeType === 1 && isSubstantiveCandidateTurnElement(child as HTMLElement),
  );
  if (candidates.length === 0) return;

  const classified: Array<{ el: HTMLElement; role: 'user' | 'assistant' | null }> = [];
  for (const el of candidates) {
    // If a single wrapper (e.g. an exchange-pair `<section>`) wraps BOTH a user prompt AND
    // an assistant GCB JSON reply, unpack its direct children instead of merging both turns.
    if (depth < 3) {
      const txt = el.textContent ?? '';
      if (
        USER_GCB_PROMPT_MARKER_RE.test(txt) &&
        extractBalancedGcbAiJsonObjects(txt).length > 0 &&
        el.children.length >= 2
      ) {
        const sub: Array<{ role: 'user' | 'assistant'; el: HTMLElement }> = [];
        appendDynamicTurnsFromContainer(el, sub, depth + 1);
        if (sub.length >= 2) {
          for (const item of sub) {
            classified.push({ el: item.el, role: item.role });
          }
          continue;
        }
      }
    }
    classified.push({ el, role: classifyDynamicTurnElement(el) });
  }

  // Forward pass: infer an unclassified substantive sibling right after a user turn as assistant
  for (let i = 0; i < classified.length; i += 1) {
    const item = classified[i]!;
    if (!item.role && i > 0 && classified[i - 1]?.role === 'user') {
      item.role = 'assistant';
    }
  }
  // Backward pass: infer an unclassified substantive sibling right before an assistant turn as user
  for (let i = classified.length - 2; i >= 0; i -= 1) {
    const item = classified[i]!;
    if (!item.role && classified[i + 1]?.role === 'assistant') {
      item.role = 'user';
    }
  }

  for (const item of classified) {
    if (item.role) {
      out.push({ role: item.role, el: item.el });
    }
  }
}

/**
 * Resolves the active ChatGPT page root.
 * ChatGPT 2026 (`codex-web`) keeps inactive/cached route `<main>` elements mounted inside
 * `[data-app-shell-active-page="false"]` (0×0 rect) alongside the live conversation inside
 * `[data-app-shell-active-page="true"]`. Scoping queries here avoids reading dead cached pages.
 */
export function getActiveChatGptPageRoot(doc: Document): HTMLElement {
  const activeMain = doc.querySelector<HTMLElement>('[data-app-shell-active-page="true"] main');
  if (activeMain && !isInsideGcbUi(activeMain)) {
    return activeMain;
  }
  const activePage = doc.querySelector<HTMLElement>('[data-app-shell-active-page="true"]');
  if (activePage && !isInsideGcbUi(activePage)) {
    return activePage;
  }
  const mains = Array.from(doc.querySelectorAll<HTMLElement>('main')).filter(
    (m) =>
      !isInsideGcbUi(m) &&
      !m.closest('[data-app-shell-active-page="false"]') &&
      !m.hidden &&
      m.getAttribute('aria-hidden') !== 'true',
  );
  if (mains.length === 1) {
    return mains[0]!;
  }
  if (mains.length > 1) {
    let best = mains[0]!;
    let bestScore = -1;
    for (const m of mains) {
      let score = 0;
      if (m.querySelector('[data-turn-key], article[data-testid^="conversation-turn-"]')) score += 1000;
      if (m.querySelector('form')) score += 500;
      if (typeof m.getBoundingClientRect === 'function') {
        const rect = m.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) score += 200;
      }
      score += Math.min((m.textContent ?? '').length, 100);
      if (score > bestScore) {
        bestScore = score;
        best = m;
      }
    }
    return best;
  }
  return doc.body ?? doc.documentElement;
}

function collectTurnsDynamicallyFromMain(
  doc: Document,
): Array<{ role: 'user' | 'assistant'; el: HTMLElement }> {
  const mainRoot = getActiveChatGptPageRoot(doc);
  if (!mainRoot) return [];

  // 1. Plain `<article>` elements inside `<main>` (even without `data-testid="conversation-turn-*"`)
  const rawArticles = Array.from(mainRoot.querySelectorAll<HTMLElement>('article')).filter((el) =>
    isSubstantiveCandidateTurnElement(el),
  );
  const plainArticles = rawArticles.filter(
    (art) => !rawArticles.some((other) => other !== art && art.contains(other)),
  );
  if (plainArticles.length > 0) {
    const classified = plainArticles.map((art) => ({
      el: art,
      role: classifyDynamicTurnElement(art),
    }));
    for (let i = 1; i < classified.length; i += 1) {
      if (!classified[i]!.role && classified[i - 1]!.role) {
        classified[i]!.role = classified[i - 1]!.role === 'user' ? 'assistant' : 'user';
      }
    }
    for (let i = classified.length - 2; i >= 0; i -= 1) {
      if (!classified[i]!.role && classified[i + 1]!.role) {
        classified[i]!.role = classified[i + 1]!.role === 'assistant' ? 'user' : 'assistant';
      }
    }
    const out = classified.filter(
      (x): x is { el: HTMLElement; role: 'user' | 'assistant' } => x.role !== null,
    );
    if (out.some((x) => x.role === 'assistant')) return out;
  }

  // 2. Discover structural turn anchors dynamically across `<main>`
  const anchors = collectDynamicTurnAnchors(mainRoot);
  if (anchors.length === 0) return [];

  // Score every candidate ancestor container by:
  // (a) total distinct anchors it covers, and (b) how many separated direct child branches it spans
  const ancestorMetrics = new Map<
    HTMLElement,
    { childBranches: Set<HTMLElement>; anchors: Set<HTMLElement> }
  >();
  for (const anchor of anchors) {
    let cur: HTMLElement | null = anchor;
    while (cur && cur !== mainRoot && cur !== doc.body) {
      const parent: HTMLElement | null = cur.parentElement;
      if (!parent || parent === doc.documentElement) break;
      if (!parent.querySelector('form') || parent === mainRoot) {
        let entry = ancestorMetrics.get(parent);
        if (!entry) {
          entry = { childBranches: new Set<HTMLElement>(), anchors: new Set<HTMLElement>() };
          ancestorMetrics.set(parent, entry);
        }
        entry.childBranches.add(cur);
        entry.anchors.add(anchor);
      }
      cur = parent;
    }
  }

  let bestList: HTMLElement | null = null;
  let bestAnchorCount = 0;
  let bestDepth = -1;
  for (const [container, metrics] of ancestorMetrics.entries()) {
    if (metrics.childBranches.size < 2) continue;
    const anchorCount = metrics.anchors.size;
    const depth = getElementDomDepth(container, mainRoot);
    if (
      anchorCount > bestAnchorCount ||
      (anchorCount === bestAnchorCount && depth > bestDepth)
    ) {
      bestAnchorCount = anchorCount;
      bestDepth = depth;
      bestList = container;
    }
  }

  if (bestList) {
    const out: Array<{ role: 'user' | 'assistant'; el: HTMLElement }> = [];
    appendDynamicTurnsFromContainer(bestList, out);
    if (out.length > 0) return out;
  }

  // 3. Single-turn fallback: wrap each distinct anchor at the highest safe container inside `<main>`
  const singleTurns: Array<{ role: 'user' | 'assistant'; el: HTMLElement }> = [];
  const seenRoots = new Set<HTMLElement>();
  for (const anchor of anchors) {
    const anchorIsUser =
      USER_GCB_PROMPT_MARKER_RE.test(anchor.textContent ?? '') ||
      anchor.matches(USER_EDIT_ACTION_SELECTOR);
    let candidate: HTMLElement = anchor;
    let cur = anchor.parentElement;
    while (cur && cur !== mainRoot && cur !== doc.body && !cur.querySelector('form')) {
      const curTxt = cur.textContent ?? '';
      if (anchorIsUser) {
        if (
          extractBalancedGcbAiJsonObjects(curTxt).length > 0 ||
          hasValidAssistantOnlyAction(cur)
        ) {
          break;
        }
      } else {
        if (
          USER_GCB_PROMPT_MARKER_RE.test(curTxt) ||
          Boolean(cur.querySelector(USER_EDIT_ACTION_SELECTOR)) ||
          cur.querySelectorAll(ASSISTANT_ONLY_ACTION_SELECTOR).length > 6
        ) {
          break;
        }
      }
      candidate = cur;
      cur = cur.parentElement;
    }
    if (seenRoots.has(candidate)) continue;
    const role = classifyDynamicTurnElement(candidate);
    if (role) {
      seenRoots.add(candidate);
      singleTurns.push({ role, el: candidate });
    }
  }
  return singleTurns;
}

/**
 * Normalizes a ChatGPT Web pathname by stripping trailing slashes and optional locale prefix
 * (such as `/zh-CN/`, `/zh-Hans-CN/`, `/en-US/`).
 */
export function normalizeChatGptPathname(pathname: string): string {
  const cleaned = (pathname || '/').replace(/\/+$/, '') || '/';
  const withoutLocale = cleaned.replace(LOCALE_PREFIX_RE, '') || '/';
  return withoutLocale;
}

/**
 * Strict URL allowlist for ChatGPT Web conversation pages that host a prompt composer.
 * Covers:
 * - `/` and `/<locale>/` (home new chat, including `?model=...` and `?temporary-chat=true`)
 * - `/c/<conversationId>` (and localized `/<locale>/c/<id>`)
 * - `/g/<gizmoOrProjectId>`, `/g/<gizmoOrProjectId>/project`, `/g/<gizmoOrProjectId>/c/<conversationId>`
 * Explicitly excludes store/management/readonly routes: `/gpts`, `/g/create`, `/g/.../edit`,
 * `/settings`, `/admin`, `/workspace`, `/share/*`, `/s/*`, `/codex/*`, `/sora/*`, `/images/*`, `/auth/*`.
 */
const CHATGPT_OPTIMISTIC_LOCAL_THREAD_PATH_RE =
  /^(?:\/g\/(?!create(?:\/|$))[A-Za-z0-9_-]+)?\/c\/local(?:-[A-Za-z0-9_]+)?(?:%3A|:)[A-Za-z0-9_-]+$/i;

export function isSupportedChatGptChatPathname(pathname: string): boolean {
  const norm = normalizeChatGptPathname(pathname);
  if (norm === '/') {
    return true;
  }
  if (/^\/c\/[A-Za-z0-9_-]+$/i.test(norm)) {
    return true;
  }
  if (CHATGPT_OPTIMISTIC_LOCAL_THREAD_PATH_RE.test(norm)) {
    return true;
  }
  if (/^\/g\/(?!create(?:\/|$))[A-Za-z0-9_-]+(?:\/project|\/c\/[A-Za-z0-9_-]+)?$/i.test(norm)) {
    return true;
  }
  return false;
}

/**
 * Derives stable conversation keys across ChatGPT standard chats (`/c/<id>`) and
 * Custom GPT / Project chats (`/g/<gizmo>/c/<id>`), keeping the same key `chatgpt:c:<id>`
 * even if the user navigates between `/c/<id>`, `/zh-CN/c/<id>`, and `/g/<project>/c/<id>`.
 * Optimistic temporary local routes (`/c/local-chatgpt%3A<uuid>`) stay `conv:new` until
 * the permanent server conversation UUID lands.
 */
export function deriveChatGptConversationKey(pathname: string, _search = ''): string {
  const norm = normalizeChatGptPathname(pathname);
  if (CHATGPT_OPTIMISTIC_LOCAL_THREAD_PATH_RE.test(norm)) {
    return 'conv:new';
  }
  const convMatch = norm.match(/^(?:\/g\/[A-Za-z0-9_-]+)?\/c\/([A-Za-z0-9_-]+)$/i);
  if (convMatch?.[1]) {
    return `chatgpt:c:${convMatch[1]}`;
  }
  return 'conv:new';
}

export function findChatGptComposer(root: ParentNode): HTMLElement | null {
  const scope: ParentNode =
    'nodeType' in root && root.nodeType === 9
      ? getActiveChatGptPageRoot(root as Document)
      : root;
  const searchIn = (target: ParentNode): HTMLElement | null => {
    for (const sel of CHATGPT_SELECTORS.composerInputs) {
      const matches = target.querySelectorAll<HTMLElement>(sel);
      for (const el of matches) {
        if (
          isInsideGcbUi(el) ||
          isInsideHostModalDialog(el) ||
          isInsideChatGptTurn(el) ||
          el.closest('[data-app-shell-active-page="false"]')
        ) {
          continue;
        }
        if (isElementVisible(el)) {
          return el;
        }
      }
    }
    return null;
  };
  return searchIn(scope) ?? (scope !== root ? searchIn(root) : null);
}

const COMPOSER_EXPLICIT_GHOST_DECORATION_SELECTOR = [
  '[aria-hidden="true"]',
  '[hidden]',
  '[inert]',
  '[data-cumberbatch]',
  '.ProseMirror-widget',
  '[data-suggestion]',
  '[data-ghost]',
  '[data-placeholder-text]',
  '[class*="ghost" i]',
  '[class*="suggestion" i]',
  '[class*="autocomplete" i]',
  '[class*="typeahead" i]',
  'kbd',
  'button',
  'svg',
  'style',
  'script',
].join(', ');

const COMPOSER_TAB_GHOST_HINT_RE =
  /(?:按\s*Tab\s*键接受|按\s*Tab\s*接受|press\s+tab\s+to\s+accept|tab\s+to\s+accept)\s*$/i;

function isInlineContentLinkChip(el: HTMLElement): boolean {
  if (el.tagName === 'A' && Boolean(el.getAttribute('href'))) {
    return true;
  }
  return Boolean(el.querySelector('a[href]'));
}

function isPlaceholderOrGhostStyleNode(el: HTMLElement): boolean {
  if (el.matches(COMPOSER_EXPLICIT_GHOST_DECORATION_SELECTOR)) {
    return true;
  }
  const isContentLink = isInlineContentLinkChip(el);
  if (el.getAttribute('contenteditable') === 'false' && !isContentLink) {
    return true;
  }
  const view = el.ownerDocument?.defaultView;
  if (view && typeof view.getComputedStyle === 'function') {
    try {
      const st = view.getComputedStyle(el);
      if (
        st.display === 'none' ||
        st.visibility === 'hidden' ||
        (st.opacity !== '' && Number(st.opacity) === 0)
      ) {
        return true;
      }
      if (!isContentLink && (st.pointerEvents === 'none' || st.userSelect === 'none')) {
        return true;
      }
    } catch {
      // Ignore style read errors
    }
  }
  return false;
}

function readEditableComposerTextExcludingGhosts(composer: HTMLElement): string {
  const parts: string[] = [];
  const walk = (node: Node): void => {
    if (node.nodeType === 3) {
      const v = node.nodeValue ?? '';
      if (v) parts.push(v);
      return;
    }
    if (node.nodeType !== 1) return;
    const el = node as HTMLElement;
    if (el !== composer && isPlaceholderOrGhostStyleNode(el)) {
      return;
    }
    if (el.tagName === 'BR') {
      parts.push('\n');
      return;
    }
    const isBlock = el !== composer && (el.tagName === 'P' || el.tagName === 'DIV');
    if (isBlock && parts.length > 0 && !parts[parts.length - 1]!.endsWith('\n')) {
      parts.push('\n');
    }
    for (const child of Array.from(el.childNodes)) {
      walk(child);
    }
  };
  walk(composer);
  return parts.join('').replace(/[\u200B-\u200D\uFEFF\u00A0]/g, ' ').trim();
}

export function readChatGptComposerDraft(composer: HTMLElement | null): string {
  if (!composer) return '';
  if (composer instanceof HTMLTextAreaElement || composer instanceof HTMLInputElement) {
    return composer.value.trim();
  }
  // ChatGPT 2026 ProseMirror marks an empty editor with a single `<p data-empty-paragraph="true">`
  // (which may wrap a `[data-cumberbatch]` ghost Tab suggestion widget). If `execCommand('insertText')`
  // has just written real text into that paragraph before ProseMirror's DOMObserver removes the
  // attribute, `readEditableComposerTextExcludingGhosts` will still read the real text.
  if (
    composer.children.length === 1 &&
    composer.firstElementChild?.getAttribute('data-empty-paragraph') === 'true' &&
    readEditableComposerTextExcludingGhosts(composer).length === 0
  ) {
    return '';
  }

  const rawAll = (composer.textContent ?? '').replace(/[\u200B-\u200D\uFEFF\u00A0]/g, ' ').trim();
  if (!rawAll) return '';

  // Check placeholder attributes matching the entire text
  const placeholderAttrs = [
    composer.getAttribute('placeholder'),
    composer.getAttribute('aria-placeholder'),
    composer.getAttribute('data-placeholder'),
    composer.firstElementChild?.getAttribute('data-placeholder') ?? null,
  ];
  if (placeholderAttrs.some((p) => p && p.trim() === rawAll)) {
    return '';
  }

  // ChatGPT 2026 renders inline empty-state Tab autocomplete suggestions (e.g.
  // "帮我编译一下项目 按 Tab 键接受" / "Press Tab to accept") inside `#prompt-textarea`.
  // Detect these BEFORE stripping child decorations so a non-aria-hidden ghost prefix
  // paired with an aria-hidden "按 Tab 键接受" hint is never mistaken for a user draft.
  if (COMPOSER_TAB_GHOST_HINT_RE.test(rawAll)) {
    const form = composer.closest('form');
    const mirroredTextarea = form?.querySelector<HTMLTextAreaElement>(
      'textarea[name="prompt-textarea"], textarea#prompt-textarea',
    );
    if (mirroredTextarea && mirroredTextarea !== composer && mirroredTextarea.value.trim() === '') {
      return '';
    }
    // Single-line ghost suggestion with no user newlines and <= 160 chars is never a user draft
    if (!rawAll.includes('\n') && rawAll.length <= 160) {
      const hasInteractiveSend = Boolean(
        form &&
          Array.from(form.querySelectorAll<HTMLButtonElement>('button')).some((btn) => {
            if (isInsideGcbUi(btn) || !isButtonInteractable(btn) || isVoiceOrNonSendChatGptButton(btn)) {
              return false;
            }
            const label = [
              btn.getAttribute('data-testid') ?? '',
              btn.getAttribute('aria-label') ?? '',
              btn.getAttribute('title') ?? '',
            ]
              .join(' ')
              .trim();
            return (
              /send-button|composer-submit-button|send\s+(?:prompt|message)|发送提示|发送消息|^发送$|^send$/i.test(
                label,
              ) || btn.getAttribute('type') === 'submit'
            );
          }),
      );
      if (!hasInteractiveSend) {
        return '';
      }
    }
  }

  const cleaned = readEditableComposerTextExcludingGhosts(composer);
  if (!cleaned) return '';
  if (COMPOSER_TAB_GHOST_HINT_RE.test(cleaned) && !cleaned.includes('\n') && cleaned.length <= 160) {
    return '';
  }
  if (placeholderAttrs.some((p) => p && p.trim() === cleaned)) {
    return '';
  }
  return cleaned;
}

export function findVisibleChatGptButton(
  root: ParentNode,
  selectors: readonly string[],
): HTMLButtonElement | null {
  for (const sel of selectors) {
    const matches = root.querySelectorAll<HTMLButtonElement>(sel);
    for (const btn of matches) {
      if (isInsideGcbUi(btn) || isInsideHostModalDialog(btn)) continue;
      if (isElementVisible(btn)) {
        return btn;
      }
    }
  }
  return null;
}

export function findChatGptStopButton(doc: Document): HTMLButtonElement | null {
  const activeRoot = getActiveChatGptPageRoot(doc);
  const explicitStop = findVisibleChatGptButton(activeRoot, CHATGPT_SELECTORS.stopButtons);
  if (explicitStop && isButtonInteractable(explicitStop)) {
    return explicitStop;
  }
  const composerForm = findChatGptComposer(doc)?.closest('form');
  const scopeButtons = composerForm
    ? Array.from(composerForm.querySelectorAll<HTMLButtonElement>('button'))
    : Array.from(activeRoot.querySelectorAll<HTMLButtonElement>('form button'));
  for (const btn of scopeButtons) {
    if (isInsideGcbUi(btn) || isInsideHostModalDialog(btn) || !isButtonInteractable(btn)) continue;
    const label = [
      btn.getAttribute('aria-label') ?? '',
      btn.getAttribute('title') ?? '',
      btn.getAttribute('data-testid') ?? '',
    ]
      .join(' ')
      .trim();
    if (!label || NON_STOP_VOICE_BUTTON_RE.test(label)) continue;
    if (CHATGPT_STOP_LABEL_RE.test(label)) {
      return btn;
    }
  }
  return null;
}

export function isChatGptStopIndicatorPresent(doc: Document): boolean {
  const activeRoot = getActiveChatGptPageRoot(doc);
  const explicitStop = findVisibleChatGptButton(activeRoot, CHATGPT_SELECTORS.stopButtons);
  if (explicitStop) {
    return true;
  }
  return Boolean(findChatGptStopButton(doc));
}

function classifyChatGptTurnRole(turnEl: HTMLElement): 'user' | 'assistant' | null {
  const explicitTurn = (
    turnEl.getAttribute('data-turn') ||
    turnEl.getAttribute('data-turn-role') ||
    turnEl.getAttribute('data-message-author-role') ||
    turnEl.getAttribute('data-author') ||
    turnEl.getAttribute('data-role') ||
    turnEl.getAttribute('data-message-role') ||
    turnEl.getAttribute('data-gcb-role') ||
    ''
  ).toLowerCase();
  if (
    explicitTurn === 'user' ||
    explicitTurn === 'user-message' ||
    explicitTurn === 'human' ||
    explicitTurn === 'prompt'
  ) {
    return 'user';
  }
  if (
    explicitTurn === 'assistant' ||
    explicitTurn === 'model' ||
    explicitTurn === 'assistant-message' ||
    explicitTurn === 'chatgpt' ||
    explicitTurn === 'agent' ||
    explicitTurn === 'response' ||
    explicitTurn === 'bot' ||
    explicitTurn === 'ai'
  ) {
    return 'assistant';
  }
  if (
    turnEl.querySelector(
      '[data-message-author-role="assistant"], [data-author="assistant"], [data-turn="assistant"], [data-turn="model"], [data-turn="chatgpt"], [data-turn="response"]',
    )
  ) {
    return 'assistant';
  }
  if (
    turnEl.querySelector(
      '[data-message-author-role="user"], [data-author="user"], [data-turn="user"]',
    )
  ) {
    return 'user';
  }
  const heading = turnEl.querySelector<HTMLElement>('h5, h6');
  if (heading) {
    const hText = (heading.textContent ?? '').trim();
    if (SPEAKER_HEADING_ASSISTANT_RE.test(hText)) return 'assistant';
    if (SPEAKER_HEADING_USER_RE.test(hText)) return 'user';
  }
  return null;
}

export interface ParsedChatGptTurns {
  userEls: HTMLElement[];
  assistantEls: HTMLElement[];
  /** Multi-node live parts per assistant turn (e.g. commentary + search activity siblings inside `[data-turn-key]`). */
  assistantPartGroups?: HTMLElement[][];
  /** True for each assistant index when only interim live activity/commentary exists (no final answer yet). */
  assistantIsLiveActivityOnly?: boolean[];
  orderedTurns: Array<{ role: 'user' | 'assistant'; el: HTMLElement; roleIdx: number }>;
  lastTurnRole: 'user' | 'assistant' | null;
}

function collectTurnsBySpeakerHeadings(doc: Document): Array<{ role: 'user' | 'assistant'; el: HTMLElement }> {
  const mainRoot = getActiveChatGptPageRoot(doc);
  if (!mainRoot) return [];
  const headings = Array.from(mainRoot.querySelectorAll<HTMLElement>('h4, h5, h6')).filter(
    (h) => !isInsideGcbUi(h) && !h.closest('nav, aside, form'),
  );
  const matched: Array<{ role: 'user' | 'assistant'; heading: HTMLElement }> = [];
  for (const h of headings) {
    const roleAttr = (h.getAttribute('data-conversation-role') ?? '').toLowerCase();
    if (roleAttr === 'user') {
      matched.push({ role: 'user', heading: h });
      continue;
    }
    if (roleAttr === 'assistant') {
      matched.push({ role: 'assistant', heading: h });
      continue;
    }
    const txt = (h.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (SPEAKER_HEADING_USER_RE.test(txt)) {
      matched.push({ role: 'user', heading: h });
    } else if (SPEAKER_HEADING_ASSISTANT_RE.test(txt)) {
      matched.push({ role: 'assistant', heading: h });
    }
  }
  if (matched.length === 0) return [];
  const results: Array<{ role: 'user' | 'assistant'; el: HTMLElement }> = [];
  const seen = new Set<HTMLElement>();
  for (const item of matched) {
    const turnRoot =
      item.heading.closest<HTMLElement>(
        'article, section, [data-testid*="turn" i], [data-turn-id], [data-chatgpt-assistant-response], [data-transcript-key]',
      ) ?? item.heading.parentElement;
    if (!turnRoot || seen.has(turnRoot) || turnRoot === mainRoot || turnRoot === doc.body) continue;
    seen.add(turnRoot);
    results.push({ role: item.role, el: turnRoot });
  }
  return results;
}

function hasNonEmptyNodeText(el: HTMLElement | null): boolean {
  return Boolean(el && (el.textContent ?? '').replace(/[\u200B-\u200D\uFEFF\s]+/g, '').length > 0);
}

function isChatGpt2026FooterChromeNode(el: HTMLElement): boolean {
  if (el.getAttribute('data-markdown-copy') !== 'exclude') {
    return false;
  }
  const clone = el.cloneNode(true) as HTMLElement;
  for (const node of Array.from(clone.querySelectorAll('button, svg, style, script'))) {
    node.remove();
  }
  return (clone.textContent ?? '').replace(/[\u200B-\u200D\uFEFF\s]+/g, '').length === 0;
}

function keepOutermostNodes(nodes: HTMLElement[]): HTMLElement[] {
  const unique = Array.from(new Set(nodes));
  const outermost = unique.filter((el) => !unique.some((other) => other !== el && other.contains(el)));
  outermost.sort((a, b) => {
    if (a === b) return 0;
    const pos = a.compareDocumentPosition(b);
    if (pos & 4 /* DOCUMENT_POSITION_FOLLOWING */) return -1;
    if (pos & 2 /* DOCUMENT_POSITION_PRECEDING */) return 1;
    return 0;
  });
  return outermost;
}

function collectNonUserAssistantBranches(
  root: HTMLElement,
  userEl: HTMLElement | null,
  out: HTMLElement[],
  depth = 0,
): void {
  if (depth > 8) return;
  for (const rawChild of Array.from(root.children)) {
    if (rawChild.nodeType !== 1) continue;
    const child = rawChild as HTMLElement;
    if (
      isInsideGcbUi(child) ||
      isChatGpt2026FooterChromeNode(child) ||
      child.matches('style, script, form, nav, aside, header, hr')
    ) {
      continue;
    }
    if (userEl && (child === userEl || userEl.contains(child))) {
      continue;
    }
    if (userEl && child.contains(userEl)) {
      collectNonUserAssistantBranches(child, userEl, out, depth + 1);
      continue;
    }
    if (hasNonEmptyNodeText(child)) {
      out.push(child);
    }
  }
}

/**
 * First-class ChatGPT 2026 (`codex-web`) turn collector inside `[data-app-shell-active-page="true"]`.
 * Each exchange is wrapped in `[data-turn-key]` containing:
 * - User turn: `[data-transcript-key^="user-message-"]` / `[data-content-search-unit-key$=":user"]`
 * - Assistant turn:
 *   - Final answer: `[data-final-response]` / `[data-chatgpt-assistant-response]` / `[data-turn-response="answer"]`
 *   - Live interim commentary, web search activity & thinking shimmer inside `[data-turn-transcript]` / `[data-turn-activity-window]`
 */
function collectChatGpt2026TurnKeyExchanges(
  activeRoot: HTMLElement,
): Array<{
  role: 'user' | 'assistant';
  el: HTMLElement;
  parts?: HTMLElement[];
  isLiveActivityOnly?: boolean;
}> {
  const turnKeyNodes = Array.from(activeRoot.querySelectorAll<HTMLElement>('[data-turn-key]')).filter(
    (el) => !isInsideGcbUi(el) && !el.closest('[data-app-shell-active-page="false"]'),
  );
  if (turnKeyNodes.length === 0) return [];

  const items: Array<{
    role: 'user' | 'assistant';
    el: HTMLElement;
    parts?: HTMLElement[];
    isLiveActivityOnly?: boolean;
  }> = [];

  for (let i = 0; i < turnKeyNodes.length; i += 1) {
    const tk = turnKeyNodes[i]!;
    const userEl =
      tk.querySelector<HTMLElement>('[data-transcript-key^="user-message-"]') ??
      tk.querySelector<HTMLElement>('[data-content-search-unit-key$=":user"]') ??
      tk.querySelector<HTMLElement>('[data-user-message-bubble="true"]');
    if (userEl && !isInsideGcbUi(userEl)) {
      items.push({ role: 'user', el: userEl });
    }

    const state = (
      tk.querySelector<HTMLElement>('[data-talvt-turn-state]')?.getAttribute('data-talvt-turn-state') ??
      ''
    ).toLowerCase();
    const isInProgress = Boolean(
      state &&
        state !== 'complete' &&
        state !== 'completed' &&
        state !== 'idle' &&
        state !== 'error' &&
        state !== 'cancelled' &&
        state !== 'stopped',
    );

    const filterValidAssistantNodes = (selector: string): HTMLElement[] =>
      keepOutermostNodes(
        Array.from(tk.querySelectorAll<HTMLElement>(selector)).filter(
          (el) =>
            !isInsideGcbUi(el) &&
            !isChatGpt2026FooterChromeNode(el) &&
            !(userEl && (el === userEl || userEl.contains(el) || el.contains(userEl))) &&
            hasNonEmptyNodeText(el),
        ),
      );

    // 1. Prefer non-empty explicit `[data-final-response]` once ChatGPT starts streaming/finishes final answer
    const finalNodes = filterValidAssistantNodes('[data-final-response]');
    if (finalNodes.length > 0) {
      items.push({
        role: 'assistant',
        el: finalNodes[finalNodes.length - 1]!,
        parts: finalNodes,
        isLiveActivityOnly: false,
      });
      continue;
    }

    // 2. Non-empty explicit assistant response nodes (`[data-chatgpt-assistant-response]`, etc.)
    const explicitAnswerNodes = filterValidAssistantNodes(
      '[data-chatgpt-assistant-response], [data-turn-response="answer"], [data-content-search-unit-key$=":assistant"]',
    );

    // 3. During live `in_progress` (or when no explicit final answer exists yet), collect ALL live
    // non-user transcript branches (interim commentary, web search queries, citations, and open/closed activity windows)
    const transcriptRoot =
      tk.querySelector<HTMLElement>('[data-turn-transcript]') ??
      tk.querySelector<HTMLElement>('[data-talvt-turn-state]') ??
      tk;
    const liveBranches: HTMLElement[] = [];
    collectNonUserAssistantBranches(transcriptRoot, userEl, liveBranches);

    if (explicitAnswerNodes.length > 0) {
      const combined = isInProgress
        ? keepOutermostNodes([...explicitAnswerNodes, ...liveBranches])
        : explicitAnswerNodes;
      items.push({
        role: 'assistant',
        el: combined[combined.length - 1]!,
        parts: combined,
        isLiveActivityOnly: false,
      });
      continue;
    }

    if (liveBranches.length > 0) {
      const normalizedBranches = keepOutermostNodes(liveBranches);
      items.push({
        role: 'assistant',
        el: normalizedBranches[normalizedBranches.length - 1]!,
        parts: normalizedBranches,
        isLiveActivityOnly: true,
      });
      continue;
    }

    // 4. Fallback for freshly initialized `in_progress` exchange before first text token lands
    const pendingShell =
      tk.querySelector<HTMLElement>('[data-turn-activity-window][data-open="true"]') ??
      tk.querySelector<HTMLElement>('[data-turn-activity-window]') ??
      tk.querySelector<HTMLElement>('[data-chatgpt-assistant-response]') ??
      tk.querySelector<HTMLElement>('[data-final-response]');
    if (pendingShell && !isInsideGcbUi(pendingShell) && (hasNonEmptyNodeText(pendingShell) || isInProgress)) {
      items.push({
        role: 'assistant',
        el: pendingShell,
        parts: [pendingShell],
        isLiveActivityOnly: true,
      });
      continue;
    }

    // 5. Last-turn safety net: if live commentary/activity mounts as an immediate sibling after the last `[data-turn-key]`
    if (i === turnKeyNodes.length - 1) {
      const nextSib = tk.nextElementSibling as HTMLElement | null;
      if (
        nextSib &&
        !isInsideGcbUi(nextSib) &&
        !nextSib.hasAttribute('data-turn-key') &&
        !nextSib.matches('form, nav, aside, header, style, script') &&
        !nextSib.querySelector('form') &&
        hasNonEmptyNodeText(nextSib) &&
        !isDynamicNonTurnNoiseText(nextSib.textContent ?? '')
      ) {
        items.push({
          role: 'assistant',
          el: nextSib,
          parts: [nextSib],
          isLiveActivityOnly: true,
        });
      }
    }
  }
  return items;
}

function buildParsedChatGptTurns(
  items: ReadonlyArray<{
    role: 'user' | 'assistant';
    el: HTMLElement;
    parts?: HTMLElement[];
    isLiveActivityOnly?: boolean;
  }>,
): ParsedChatGptTurns {
  const userEls: HTMLElement[] = [];
  const assistantEls: HTMLElement[] = [];
  const assistantPartGroups: HTMLElement[][] = [];
  const assistantIsLiveActivityOnly: boolean[] = [];
  const orderedTurns: Array<{ role: 'user' | 'assistant'; el: HTMLElement; roleIdx: number }> = [];
  let lastTurnRole: 'user' | 'assistant' | null = null;
  for (const item of items) {
    if (item.role === 'user') {
      orderedTurns.push({ role: 'user', el: item.el, roleIdx: userEls.length });
      userEls.push(item.el);
      lastTurnRole = 'user';
    } else {
      orderedTurns.push({ role: 'assistant', el: item.el, roleIdx: assistantEls.length });
      assistantEls.push(item.el);
      assistantPartGroups.push(item.parts && item.parts.length > 0 ? item.parts : [item.el]);
      assistantIsLiveActivityOnly.push(Boolean(item.isLiveActivityOnly));
      lastTurnRole = 'assistant';
    }
  }
  return {
    userEls,
    assistantEls,
    assistantPartGroups,
    assistantIsLiveActivityOnly,
    orderedTurns,
    lastTurnRole,
  };
}

/**
 * Collects ordered User / Assistant turns on ChatGPT Web.
 * Groups multi-part assistant responses (such as Reasoning + Web Search + final GCB code block)
 * by outer `<article data-testid^="conversation-turn-">` whenever present so a multi-chunk turn
 * never inflates `assistantTurnCount`. Falls back through `[data-message-author-role]`, accessible
 * speaker headings, and dynamic runtime structural discovery for newer ChatGPT DOM variants.
 */
export function collectChatGptTurns(doc: Document): ParsedChatGptTurns {
  const activeRoot = getActiveChatGptPageRoot(doc);
  let userOnlyFallback: ParsedChatGptTurns | null = null;

  // Layer 0: ChatGPT 2026 (`codex-web`) `[data-turn-key]` exchanges inside the active page root
  const turnKeyItems = collectChatGpt2026TurnKeyExchanges(activeRoot);
  if (turnKeyItems.length > 0) {
    const parsed = buildParsedChatGptTurns(turnKeyItems);
    if (parsed.assistantEls.length > 0) return parsed;
    userOnlyFallback = parsed;
  }

  let rawTurnContainers: HTMLElement[] = [];
  for (const sel of CHATGPT_SELECTORS.turnContainers) {
    const found = Array.from(activeRoot.querySelectorAll<HTMLElement>(sel)).filter(
      (el) => !isInsideGcbUi(el) && !el.closest('[data-app-shell-active-page="false"]'),
    );
    if (found.length > 0) {
      rawTurnContainers = found;
      break;
    }
  }

  if (rawTurnContainers.length > 0) {
    const layer1Items: Array<{ role: 'user' | 'assistant'; el: HTMLElement }> = [];
    for (const t of rawTurnContainers) {
      const role = classifyDynamicTurnElement(t);
      if (role) {
        layer1Items.push({ role, el: t });
      }
    }
    if (layer1Items.length > 0) {
      const parsed = buildParsedChatGptTurns(layer1Items);
      if (parsed.assistantEls.length > 0) return parsed;
      if (!userOnlyFallback) userOnlyFallback = parsed;
    }
  }

  const directMsgNodes = Array.from(
    activeRoot.querySelectorAll<HTMLElement>(
      '[data-message-author-role="user"], [data-message-author-role="assistant"], [data-gcb-role="user-message"], [data-gcb-role="assistant-message"]',
    ),
  ).filter((el) => !isInsideGcbUi(el) && !el.closest('[data-app-shell-active-page="false"]'));
  const outermostDirect = directMsgNodes.filter(
    (el) => !directMsgNodes.some((other) => other !== el && other.contains(el)),
  );
  if (outermostDirect.length > 0) {
    const layer2Items: Array<{ role: 'user' | 'assistant'; el: HTMLElement }> = [];
    for (const el of outermostDirect) {
      const role = classifyDynamicTurnElement(el);
      if (role) layer2Items.push({ role, el });
    }
    if (layer2Items.length > 0) {
      const parsed = buildParsedChatGptTurns(layer2Items);
      if (parsed.assistantEls.length > 0) return parsed;
      if (!userOnlyFallback) userOnlyFallback = parsed;
    }
  }

  const headingItems = collectTurnsBySpeakerHeadings(doc);
  if (headingItems.length > 0) {
    const parsed = buildParsedChatGptTurns(headingItems);
    if (parsed.assistantEls.length > 0) return parsed;
    if (!userOnlyFallback) userOnlyFallback = parsed;
  }

  // Dynamic structural fallback for newer ChatGPT DOM layouts without legacy `data-testid` / `data-message-author-role`
  const dynamicTurns = collectTurnsDynamicallyFromMain(doc);
  if (dynamicTurns.length > 0) {
    const parsed = buildParsedChatGptTurns(dynamicTurns);
    if (parsed.assistantEls.length > 0 || !userOnlyFallback) {
      return parsed;
    }
  }

  return (
    userOnlyFallback ?? {
      userEls: [],
      assistantEls: [],
      orderedTurns: [],
      lastTurnRole: null,
    }
  );
}

export function computeChatGptTurnKey(
  el: HTMLElement,
  prefix: 'a' | 'u',
  index: number,
): string {
  const innerMsgNodes = Array.from(el.querySelectorAll<HTMLElement>('[data-message-id]'));
  const latestInnerId =
    innerMsgNodes.length > 0
      ? innerMsgNodes[innerMsgNodes.length - 1]?.getAttribute('data-message-id')
      : null;
  const explicitId =
    el.getAttribute('data-turn-id') ||
    el.getAttribute('data-message-id') ||
    el.getAttribute('data-chatgpt-search-message-ids')?.split(/\s+/)[0] ||
    el.getAttribute('data-response-body') ||
    el.getAttribute('data-content-search-unit-key') ||
    el.getAttribute('data-accepted-prompt-id') ||
    el.closest<HTMLElement>('[data-turn-key]')?.getAttribute('data-turn-key') ||
    latestInnerId ||
    el.getAttribute('data-testid') ||
    el.getAttribute('id');
  const text = (el.textContent ?? '').trim();
  if (explicitId) {
    return `${prefix}:${explicitId}:len-${text.length}`;
  }
  const head = text.slice(0, 32).replace(/\s+/g, ' ');
  const tail = text.slice(-32).replace(/\s+/g, ' ');
  return `${prefix}:len-${text.length}:${head}|${tail}:idx-${index}`;
}

export function hasActiveChatGptCanvasOrToolCard(turnEl: HTMLElement | null): boolean {
  if (!turnEl) return false;
  const explicit = Array.from(
    turnEl.querySelectorAll<HTMLElement>(CHATGPT_CANVAS_BUSY_CARD_SELECTOR),
  );
  for (const node of explicit) {
    if (node.closest('blockquote') || isInsideThoughts(node)) continue;
    if (isElementVisible(node) && !isHiddenWithinTurn(node, turnEl)) {
      return true;
    }
  }

  const labelNodes = Array.from(
    turnEl.querySelectorAll<HTMLElement>('span, div, p, header, button'),
  );
  for (const node of labelNodes) {
    if (
      node.childElementCount > 3 ||
      node.closest('pre, code, blockquote') ||
      isInsideThoughts(node) ||
      isHiddenWithinTurn(node, turnEl)
    ) {
      continue;
    }
    const text = (node.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (!text || text.length > 48) continue;
    if (CHATGPT_CANVAS_OR_CODE_BUSY_LABEL_RE.test(text) && isElementVisible(node)) {
      return true;
    }
  }
  return false;
}

export function hasVisibleChatGptResponseActions(turnEl: HTMLElement | null): boolean {
  if (!turnEl) return false;
  const isActionButtonValid = (b: HTMLButtonElement, scopeRoot: HTMLElement): boolean =>
    !isInsideThoughts(b) &&
    !isHiddenWithinTurn(b, scopeRoot) &&
    !b.closest('pre, code, .cm-editor, .cm-content, [role="code"], [data-code-block="true"], blockquote') &&
    !isInsideFeedbackBanner(b, scopeRoot) &&
    !b.disabled &&
    b.getAttribute('aria-disabled') !== 'true';

  const buttons = Array.from(
    turnEl.querySelectorAll<HTMLButtonElement>(CHATGPT_RESPONSE_ACTIONS_SELECTOR),
  );
  if (buttons.some((b) => isActionButtonValid(b, turnEl))) {
    return true;
  }
  if (hasVisibleIconActionBar(turnEl)) {
    return true;
  }
  // ChatGPT 2026 (`codex-web`) mounts the 5 assistant footer buttons (`复制`, `反馈`, `朗读`, `分享`, `更多操作`)
  // as a sibling inside `[data-talvt-turn-state]` / `[data-turn-key]` right next to `[data-turn-activity-window]`.
  const exchangeRoot =
    turnEl.closest<HTMLElement>('[data-talvt-turn-state]') ??
    turnEl.closest<HTMLElement>('[data-turn-key]');
  if (exchangeRoot && exchangeRoot !== turnEl) {
    const siblingButtons = Array.from(
      exchangeRoot.querySelectorAll<HTMLButtonElement>(CHATGPT_RESPONSE_ACTIONS_SELECTOR),
    ).filter(
      (b) =>
        !b.closest('[data-transcript-key^="user-message-"], [data-content-search-unit-key$=":user"], [data-user-message-bubble="true"]') &&
        isActionButtonValid(b, exchangeRoot),
    );
    if (siblingButtons.length > 0) {
      return true;
    }
  }
  return false;
}

function isSuppressedChatGptCodeNode(node: HTMLElement, turnRoot: HTMLElement): boolean {
  if (node.closest('blockquote') || isInsideThoughts(node)) {
    return true;
  }
  return isHiddenWithinTurn(node, turnRoot);
}

function cleanChatGptCodeBlockText(raw: string): string {
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  while (
    lines.length > 1 &&
    /^(?:<\/>\s*)?(?:(?:gcb|json|plaintext|text)(?:\s*(?:copy(?:\s+code)?|复制(?:代码)?))?|(?:copy(?:\s+code)?|复制(?:代码)?))$/i.test(
      (lines[0] ?? '').trim(),
    )
  ) {
    lines.shift();
  }
  const joined = lines
    .join('\n')
    .replace(/^(?:<\/>\s*)?(?:gcb|json|plaintext|text)\s*(?:copy(?:\s+code)?|复制(?:代码)?)?\s*(?=\{)/i, '')
    .replace(/^(?:copy(?:\s+code)?|复制(?:代码)?)\s*(?=\{)/i, '');
  return normalizeCodeBlockText(joined);
}

export function extractChatGptAssistantGcbBlocks(el: HTMLElement, rawText: string): string[] {
  const gcbCodeBlocks: string[] = [];
  for (const sel of CHATGPT_SELECTORS.gcbCodeBlocks) {
    const blocks = Array.from(el.querySelectorAll<HTMLElement>(sel));
    if (blocks.length > 0) {
      const seenExplicit = new Set<string>();
      for (const b of blocks) {
        if (isSuppressedChatGptCodeNode(b, el)) continue;
        const code = cleanChatGptCodeBlockText(readCodeNodeText(b));
        if (code && !isStandaloneGcbResultsJson(code) && !seenExplicit.has(code)) {
          seenExplicit.add(code);
          gcbCodeBlocks.push(code);
        }
      }
      if (gcbCodeBlocks.length > 0) {
        break;
      }
    }
  }
  if (gcbCodeBlocks.length === 0 && rawText.includes('```')) {
    gcbCodeBlocks.push(
      ...extractRawGcbFences(rawText).filter((block) => !isStandaloneGcbResultsJson(block)),
    );
  }
  if (gcbCodeBlocks.length === 0) {
    const seen = new Set<string>();
    const genericBlocks = Array.from(
      el.querySelectorAll<HTMLElement>(
        '.cm-content, pre code, pre, [role="code"], [data-language="gcb"], code',
      ),
    );
    for (const b of genericBlocks) {
      if (isSuppressedChatGptCodeNode(b, el)) continue;
      // Skip outer `<pre>` when an inner `.cm-content` or `<code>` exists so toolbar labels aren't mixed into JSON.
      if (b.tagName === 'PRE' && b.querySelector('.cm-content, code')) continue;
      const code = cleanChatGptCodeBlockText(readCodeNodeText(b));
      if (!code || seen.has(code)) continue;
      if (isStandaloneGcbV1Json(code) && !isStandaloneGcbResultsJson(code)) {
        seen.add(code);
        gcbCodeBlocks.push(code);
      }
    }
  }
  if (gcbCodeBlocks.length === 0) {
    // Final universal fallback: extract balanced GCB/1 AI JSON directly from visible turn text
    // (handles CodeMirror line divs, Shiki/Prism token spans, custom code widgets, or un-fenced JSON).
    for (const obj of extractBalancedGcbAiJsonObjects(rawText || (el.textContent ?? ''))) {
      gcbCodeBlocks.push(obj);
    }
  }
  return gcbCodeBlocks;
}

function isTurnShowingBusyIndicator(doc: Document, lastAssistant: HTMLElement | null): boolean {
  const activeRoot = getActiveChatGptPageRoot(doc);
  const docBusyNodes = Array.from(activeRoot.querySelectorAll<HTMLElement>(CHATGPT_BUSY_DOC_SELECTOR));
  if (
    docBusyNodes.some(
      (n) => !isInsideGcbUi(n) && !isInsideHostModalDialog(n) && isElementVisible(n),
    )
  ) {
    return true;
  }
  if (!lastAssistant) {
    return false;
  }
  const talvtState = (
    lastAssistant.closest<HTMLElement>('[data-talvt-turn-state]')?.getAttribute('data-talvt-turn-state') ??
    ''
  ).toLowerCase();
  if (
    talvtState &&
    talvtState !== 'complete' &&
    talvtState !== 'completed' &&
    talvtState !== 'idle' &&
    talvtState !== 'error' &&
    talvtState !== 'cancelled' &&
    talvtState !== 'stopped'
  ) {
    return true;
  }
  if (
    lastAssistant.getAttribute('data-streaming') === 'true' ||
    lastAssistant.getAttribute('aria-busy') === 'true'
  ) {
    return true;
  }
  const turnBusyNodes = Array.from(
    lastAssistant.querySelectorAll<HTMLElement>(CHATGPT_TURN_BUSY_SELECTOR),
  );
  return turnBusyNodes.some(
    (n) => !n.closest('blockquote') && !isHiddenWithinTurn(n, lastAssistant) && isElementVisible(n),
  );
}

function extractBlockTextForThinkingProbe(root: HTMLElement): string {
  const parts: string[] = [];
  const walk = (node: Node): void => {
    if (node.nodeType === 3) {
      const v = (node.nodeValue ?? '').trim();
      if (v) parts.push(v);
      return;
    }
    if (node.nodeType !== 1) return;
    const el = node as HTMLElement;
    if (el.tagName === 'STYLE' || el.tagName === 'SCRIPT' || el.tagName === 'SVG') return;
    for (const child of Array.from(el.childNodes)) {
      walk(child);
    }
  };
  walk(root);
  return parts.join('\n');
}

function extractChatGptUserNodeScope(turnEl: HTMLElement): HTMLElement {
  return (
    turnEl.querySelector<HTMLElement>(
      '[data-user-message-bubble="true"], [data-content-search-unit-key$=":user"], [data-message-author-role="user"]',
    ) ?? turnEl
  );
}

function extractChatGptAssistantNodeText(turnEl: HTMLElement): string {
  const assistantChunks = Array.from(
    turnEl.querySelectorAll<HTMLElement>('[data-message-author-role="assistant"]'),
  );
  if (assistantChunks.length > 1) {
    return assistantChunks
      .map((chunk) => extractAssistantText(chunk))
      .filter(Boolean)
      .join('\n\n');
  }
  return extractAssistantText(turnEl);
}

export function extractChatGptAssistantPartsText(parts: readonly HTMLElement[]): string {
  if (parts.length === 0) return '';
  if (parts.length === 1) return extractChatGptAssistantNodeText(parts[0]!);
  const segments: string[] = [];
  for (const part of parts) {
    const txt = extractChatGptAssistantNodeText(part);
    if (txt && segments[segments.length - 1] !== txt) {
      segments.push(txt);
    }
  }
  return segments.join('\n\n');
}

function computeChatGptPartsTurnKey(
  parts: readonly HTMLElement[],
  prefix: 'a' | 'u',
  index: number,
): string | null {
  if (parts.length === 0) return null;
  if (parts.length === 1) {
    return computeChatGptTurnKey(parts[0]!, prefix, index);
  }
  const primary = parts[parts.length - 1]!;
  const explicitId =
    primary.closest<HTMLElement>('[data-turn-key]')?.getAttribute('data-turn-key') ||
    primary.getAttribute('data-turn-id') ||
    primary.getAttribute('data-message-id') ||
    primary.getAttribute('data-testid') ||
    primary.getAttribute('id');
  const combined = parts
    .map((p) => (p.textContent ?? '').trim())
    .filter(Boolean)
    .join('\n');
  if (explicitId) {
    return `${prefix}:${explicitId}:len-${combined.length}`;
  }
  const head = combined.slice(0, 32).replace(/\s+/g, ' ');
  const tail = combined.slice(-32).replace(/\s+/g, ' ');
  return `${prefix}:len-${combined.length}:${head}|${tail}:idx-${index}`;
}

function extractChatGptAssistantPartsGcbBlocks(
  parts: readonly HTMLElement[],
  rawText: string,
): string[] {
  if (parts.length === 0) return [];
  if (parts.length === 1) {
    return extractChatGptAssistantGcbBlocks(parts[0]!, rawText);
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of parts) {
    const partText = extractChatGptAssistantNodeText(part);
    for (const block of extractChatGptAssistantGcbBlocks(part, partText)) {
      if (!seen.has(block)) {
        seen.add(block);
        out.push(block);
      }
    }
  }
  if (out.length === 0 && rawText) {
    for (const block of extractBalancedGcbAiJsonObjects(rawText)) {
      if (!seen.has(block)) {
        seen.add(block);
        out.push(block);
      }
    }
  }
  return out;
}

const LIVE_ACTIVITY_CHROME_LINE_RE =
  /^(?:copy(?:\s+code|\s+message)?|feedback|share|read\s+aloud|good\s+response|bad\s+response|more(?:\s+actions)?|stop(?:\s+generating)?|skip\s+thinking|answer\s+now|show\s+thinking|hide\s+thinking|复制(?:代码|消息)?|反馈|分享|朗读|好回复|差回复|更多(?:操作)?|停止(?:生成|思考)?|跳过思考|立即回答|显示思考|隐藏思考)[.…:：!?！？\s]*$/i;

/**
 * Extracts visibly rendered live commentary / web-search activity lines from ChatGPT 2026
 * in-progress transcript nodes when normal `extractAssistantDisplay` returns empty (for example
 * when an outer activity wrapper happens to carry a `thinking`/`reasoning` class or data-testid).
 */
function extractChatGptLiveVisibleActivityText(parts: readonly HTMLElement[]): string {
  const lines: string[] = [];
  const pushLine = (raw: string) => {
    const cleaned = collapseRepeatedStatusText(
      raw.replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim(),
    );
    if (!cleaned) return;
    if (
      LIVE_ACTIVITY_CHROME_LINE_RE.test(cleaned) ||
      isThinkingOnlyPlaceholderText(cleaned) ||
      isDynamicNonTurnNoiseText(cleaned)
    ) {
      return;
    }
    if (lines[lines.length - 1] !== cleaned) {
      lines.push(cleaned);
    }
  };

  for (const part of parts) {
    if (!isElementVisible(part)) continue;
    const buf: string[] = [];
    const flushBuf = () => {
      if (buf.length === 0) return;
      const joined = buf.join('').trim();
      buf.length = 0;
      if (joined) {
        for (const sub of joined.split('\n')) {
          pushLine(sub);
        }
      }
    };
    const walk = (node: Node) => {
      if (node.nodeType === 3) {
        const v = node.nodeValue ?? '';
        if (v) buf.push(v);
        return;
      }
      if (node.nodeType !== 1) return;
      const el = node as HTMLElement;
      const tag = el.tagName;
      if (
        tag === 'STYLE' ||
        tag === 'SCRIPT' ||
        tag === 'SVG' ||
        tag === 'NOSCRIPT' ||
        isInsideGcbUi(el) ||
        isHiddenWithinTurn(el, part) ||
        isChatGpt2026FooterChromeNode(el)
      ) {
        return;
      }
      if (tag === 'BR') {
        buf.push('\n');
        return;
      }
      const isBlock =
        tag === 'P' ||
        tag === 'DIV' ||
        tag === 'LI' ||
        tag === 'BUTTON' ||
        tag === 'SECTION' ||
        tag === 'ARTICLE' ||
        /^H[1-6]$/.test(tag);
      if (isBlock) flushBuf();
      for (const child of Array.from(el.childNodes)) {
        walk(child);
      }
      if (isBlock) flushBuf();
    };
    walk(part);
    flushBuf();
  }

  return stripTurnMetadataTimestampLines(lines.join('\n\n')).trim();
}

function extractChatGptAssistantPartsDisplay(
  parts: readonly HTMLElement[],
  generating: boolean,
  gcbCodeBlocks: readonly string[],
  isLiveActivityOnly: boolean,
): { displayProse: string; streamingGcbBlock: boolean; streamingGcbRaw?: string } {
  if (parts.length === 0) {
    return { displayProse: '', streamingGcbBlock: false, streamingGcbRaw: undefined };
  }
  const proseSegments: string[] = [];
  let streamingGcbBlock = false;
  let streamingGcbRaw: string | undefined;

  for (const part of parts) {
    const res = extractAssistantDisplay(
      part,
      generating,
      CHATGPT_SELECTORS.gcbCodeBlocks,
      gcbCodeBlocks,
    );
    if (res.displayProse && proseSegments[proseSegments.length - 1] !== res.displayProse) {
      proseSegments.push(res.displayProse);
    }
    if (res.streamingGcbBlock) streamingGcbBlock = true;
    if (res.streamingGcbRaw) streamingGcbRaw = res.streamingGcbRaw;
  }

  let displayProse = proseSegments.join('\n\n').trim();
  if (
    generating &&
    isLiveActivityOnly &&
    !displayProse &&
    !streamingGcbBlock &&
    gcbCodeBlocks.length === 0
  ) {
    displayProse = extractChatGptLiveVisibleActivityText(parts);
  }

  return { displayProse, streamingGcbBlock, streamingGcbRaw };
}

export function readChatGptTranscript(
  doc: Document,
  locationHref: string,
  documentId: string,
  maxTurns = 200,
): ConversationTranscript {
  const url = new URL(locationHref, 'https://chatgpt.com');
  const route = `${url.pathname}${url.search}`;
  const conversationKey = deriveChatGptConversationKey(url.pathname, url.search);

  const { assistantEls, assistantPartGroups, orderedTurns } = collectChatGptTurns(doc);
  const lastAssistantIdx = assistantEls.length - 1;
  const lastAssistant = lastAssistantIdx >= 0 ? assistantEls[lastAssistantIdx]! : null;
  const lastAssistantParts =
    lastAssistantIdx >= 0
      ? (assistantPartGroups?.[lastAssistantIdx] ?? (lastAssistant ? [lastAssistant] : []))
      : [];
  const lastAssistantRaw = extractChatGptAssistantPartsText(lastAssistantParts);
  const lastAssistantGcb = extractChatGptAssistantPartsGcbBlocks(lastAssistantParts, lastAssistantRaw);
  const stopActive = isChatGptStopIndicatorPresent(doc);
  const lastHasActions = lastAssistantParts.some((p) => hasVisibleChatGptResponseActions(p));
  const definitivelyFinished = !stopActive && lastAssistantGcb.length > 0 && lastHasActions;
  const generating = definitivelyFinished
    ? false
    : Boolean(
        stopActive ||
          isTurnShowingBusyIndicator(doc, lastAssistant) ||
          (lastAssistantParts.length > 0 &&
            lastAssistantGcb.length === 0 &&
            lastAssistantParts.some((p) => hasActiveChatGptCanvasOrToolCard(p))),
      );

  const sliced =
    orderedTurns.length > maxTurns
      ? orderedTurns.slice(orderedTurns.length - maxTurns)
      : orderedTurns;
  const turns: DomTranscriptTurn[] = [];

  for (const item of sliced) {
    if (item.role === 'user') {
      const userScope = extractChatGptUserNodeScope(item.el);
      const rawText = extractUserTurnBlockText(userScope);
      if (!rawText) continue;
      const classified = classifyDomUserTurn(rawText);
      turns.push({
        role: 'user',
        index: item.roleIdx,
        messageKey: computeChatGptTurnKey(item.el, 'u', item.roleIdx),
        rawText,
        isInternalGcbEnvelope: classified.isInternalGcbEnvelope,
        extractedUserPrompt: classified.extractedUserPrompt,
        extractedSteeringTexts: classified.extractedSteeringTexts,
      });
    } else {
      if (generating && item.el === lastAssistant) continue;
      const itemParts = assistantPartGroups?.[item.roleIdx] ?? [item.el];
      const rawText = extractChatGptAssistantPartsText(itemParts);
      const gcbCodeBlocks = extractChatGptAssistantPartsGcbBlocks(itemParts, rawText);
      const display = extractChatGptAssistantPartsDisplay(itemParts, false, gcbCodeBlocks, false);
      if (!display.displayProse && gcbCodeBlocks.length === 0 && !rawText) continue;
      turns.push({
        role: 'assistant',
        index: item.roleIdx,
        messageKey:
          computeChatGptPartsTurnKey(itemParts, 'a', item.roleIdx) ??
          computeChatGptTurnKey(item.el, 'a', item.roleIdx),
        rawText,
        displayProse: display.displayProse,
        gcbCodeBlocks,
      });
    }
  }

  return {
    route,
    conversationKey,
    documentId,
    generating,
    turns,
  };
}

export function readChatGptSnapshot(
  doc: Document,
  locationHref: string,
  documentId: string,
): ConversationSnapshot & { lastTurnRole: 'user' | 'assistant' | null } {
  const url = new URL(locationHref, 'https://chatgpt.com');
  const route = `${url.pathname}${url.search}`;
  const conversationKey = deriveChatGptConversationKey(url.pathname, url.search);

  const { userEls, assistantEls, assistantPartGroups, assistantIsLiveActivityOnly, lastTurnRole } =
    collectChatGptTurns(doc);
  const lastAssistantIdx = assistantEls.length - 1;
  const lastAssistant = lastAssistantIdx >= 0 ? assistantEls[lastAssistantIdx]! : null;
  const lastAssistantParts =
    lastAssistantIdx >= 0
      ? (assistantPartGroups?.[lastAssistantIdx] ?? (lastAssistant ? [lastAssistant] : []))
      : [];
  const lastAssistantIsLiveActivityOnly =
    lastAssistantIdx >= 0 ? Boolean(assistantIsLiveActivityOnly?.[lastAssistantIdx]) : false;
  const lastUser = userEls.length > 0 ? userEls[userEls.length - 1]! : null;

  const assistantMessageKey = computeChatGptPartsTurnKey(lastAssistantParts, 'a', lastAssistantIdx);
  const userMessageKey = lastUser
    ? computeChatGptTurnKey(lastUser, 'u', userEls.length - 1)
    : null;

  const rawExtractedText = extractChatGptAssistantPartsText(lastAssistantParts);
  const gcbCodeBlocks = extractChatGptAssistantPartsGcbBlocks(lastAssistantParts, rawExtractedText);
  const hasResponseActions = lastAssistantParts.some((p) => hasVisibleChatGptResponseActions(p));

  const stopIndicatorActive = isChatGptStopIndicatorPresent(doc);
  const activeCanvasOrTool = Boolean(
    lastAssistantParts.length > 0 &&
      gcbCodeBlocks.length === 0 &&
      lastAssistantParts.some((p) => hasActiveChatGptCanvasOrToolCard(p)),
  );
  const combinedThinkingProbeText = lastAssistantParts
    .map((p) => extractBlockTextForThinkingProbe(p))
    .filter(Boolean)
    .join('\n');
  const isThinkingOnlyTurn = Boolean(
    lastAssistantParts.length > 0 &&
      gcbCodeBlocks.length === 0 &&
      !hasResponseActions &&
      (isThinkingOnlyPlaceholderText(rawExtractedText) ||
        isThinkingOnlyPlaceholderText(combinedThinkingProbeText)),
  );
  // If composer Stop is gone AND the latest assistant turn already rendered a complete GCB/1 block
  // alongside visible response action buttons, do not let stale `.result-streaming` / `aria-busy`
  // attributes keep the run stuck in `generating=true`.
  const definitivelyFinished =
    !stopIndicatorActive && gcbCodeBlocks.length > 0 && hasResponseActions;
  const anyPartBusy = lastAssistantParts.some((p) => isTurnShowingBusyIndicator(doc, p));
  const spinnerBusy = definitivelyFinished
    ? false
    : anyPartBusy || isTurnShowingBusyIndicator(doc, lastAssistant) || activeCanvasOrTool || isThinkingOnlyTurn;
  const generating = stopIndicatorActive || spinnerBusy;

  const composer = findChatGptComposer(doc);
  const composerReady = Boolean(composer);
  const draft = readChatGptComposerDraft(composer);
  const lastUserScope = lastUser ? extractChatGptUserNodeScope(lastUser) : null;
  const lastUserText = lastUserScope
    ? (extractUserTurnBlockText(lastUserScope) || lastUserScope.textContent || '')
        .replace(/[\u200B-\u200D\uFEFF]/g, '')
        .trim()
    : '';

  let error: string | null = null;
  let platformBlocked = false;
  for (const sel of CHATGPT_SELECTORS.alertBanners) {
    const alerts = Array.from(doc.querySelectorAll<HTMLElement>(sel));
    for (const al of alerts) {
      if (isInsideGcbUi(al) || !isElementVisible(al)) continue;
      const msg = (al.textContent ?? '').trim();
      if (!msg) continue;
      error = msg;
      const lower = msg.toLowerCase();
      if (
        PLATFORM_BLOCK_KEYWORDS.some((kw) => lower.includes(kw)) ||
        CHATGPT_INLINE_PLATFORM_ERROR_RE.test(msg)
      ) {
        if (/limit|usage\s+cap|quota|rate\s+limit|too\s+many\s+requests|上限|额度|频繁/i.test(msg)) {
          platformBlocked = true;
        }
      }
    }
  }

  const display = extractChatGptAssistantPartsDisplay(
    lastAssistantParts,
    generating,
    gcbCodeBlocks,
    lastAssistantIsLiveActivityOnly,
  );
  const text = rawExtractedText || (generating ? display.displayProse : '');

  if (
    !error &&
    !generating &&
    gcbCodeBlocks.length === 0 &&
    !display.streamingGcbBlock &&
    display.displayProse.length > 0 &&
    display.displayProse.length <= 280 &&
    CHATGPT_INLINE_PLATFORM_ERROR_RE.test(display.displayProse)
  ) {
    error = display.displayProse;
    if (
      PLATFORM_BLOCK_KEYWORDS.some((kw) => display.displayProse.toLowerCase().includes(kw)) ||
      /limit|usage\s+cap|quota|rate\s+limit|too\s+many\s+requests|上限|额度|频繁/i.test(
        display.displayProse,
      )
    ) {
      platformBlocked = true;
    }
  }

  const allowThinkingFallbackScan =
    !display.displayProse &&
    !display.streamingGcbBlock &&
    !activeCanvasOrTool &&
    gcbCodeBlocks.length === 0;
  let extractedThinkingStatus: string | null = null;
  if (generating && lastTurnRole === 'assistant' && lastAssistantParts.length > 0) {
    for (let idx = lastAssistantParts.length - 1; idx >= 0; idx -= 1) {
      const candidate = extractAssistantThinkingStatus(lastAssistantParts[idx]!, {
        allowFallbackScan: allowThinkingFallbackScan,
      });
      if (candidate) {
        extractedThinkingStatus = candidate;
        break;
      }
    }
  }
  const thinkingStatus =
    generating && lastTurnRole === 'assistant' && lastAssistantParts.length > 0
      ? extractedThinkingStatus ?? (isThinkingOnlyTurn ? '正在思考' : null)
      : null;
  let measuredThoughtsLength = 0;
  for (const part of lastAssistantParts) {
    measuredThoughtsLength += measureAssistantThoughtsLength(part);
  }
  const thinkingTextLength =
    generating && thinkingStatus
      ? Math.max(measuredThoughtsLength, thinkingStatus.length)
      : measuredThoughtsLength;

  const intervention = detectPlatformHumanIntervention(doc, locationHref, {
    existingError: error,
    existingBlocked: platformBlocked,
    composerReady,
  });
  if (intervention.blocked) {
    platformBlocked = true;
    if (!error && intervention.reason) {
      error = intervention.reason;
    }
  }

  return {
    route,
    conversationKey,
    assistantMessageKey,
    userMessageKey,
    assistantTurnCount: assistantEls.length,
    userTurnCount: userEls.length,
    text,
    gcbCodeBlocks,
    displayProse: display.displayProse,
    hasResponseActions,
    streamingGcbBlock: display.streamingGcbBlock,
    streamingGcbRaw: display.streamingGcbRaw,
    thinkingTextLength,
    thinkingStatus,
    generating,
    draft,
    composerReady,
    lastUserText,
    error,
    platformBlocked,
    ...(intervention.kind ? { platformBlockKind: intervention.kind } : {}),
    documentId,
    lastTurnRole,
  };
}
