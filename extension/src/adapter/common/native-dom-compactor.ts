import { classifyDomUserTurn } from '../../storage/history-sync';
import {
  extractUserText,
  extractUserTurnBlockText,
  isStandaloneGcbResultsJson,
  isStandaloneGcbV1Json,
  normalizeCodeBlockText,
} from './display';
import { isInsideGcbUi, isInsideThoughts, queryAllOrdered } from './dom';
import { GEMINI_SELECTORS } from '../gemini/selectors';
import { collectAIStudioTurns } from '../aistudio/reader';
import { AISTUDIO_SELECTORS } from '../aistudio/selectors';

export type CompactorPlatform = 'gemini' | 'aistudio';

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
  dispose(): void;
}

const COMPACTOR_CSS = `
.${COMPACTOR_COLLAPSED_CLASS} {
  display: block !important;
  max-height: 0 !important;
  overflow: hidden !important;
  opacity: 0 !important;
  pointer-events: none !important;
  margin: 0 !important;
  padding: 0 !important;
  border-width: 0 !important;
}

.${COMPACTOR_COLLAPSED_CLASS}[data-gcb-expanded="true"] {
  max-height: none !important;
  overflow: visible !important;
  opacity: 1 !important;
  pointer-events: auto !important;
  margin: revert !important;
  padding: revert !important;
  border-width: revert !important;
}

.gcb-compactor-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  margin: 4px 0;
  padding: 4px 10px;
  border-radius: 999px;
  border: 1px solid rgba(128, 128, 128, 0.28);
  background: rgba(128, 128, 128, 0.1);
  color: inherit;
  font-family: inherit;
  font-size: 12px;
  line-height: 1.4;
  cursor: pointer;
  user-select: none;
  opacity: 0.88;
  transition: background 120ms ease, opacity 120ms ease;
}

.gcb-compactor-pill:hover {
  background: rgba(128, 128, 128, 0.18);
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
  if (doc.getElementById(COMPACTOR_STYLE_ID)) {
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
  const match = text.match(/"round"\s*:\s*(\d+)/) || text.match(/第\s*(\d+)\s*轮/) || text.match(/r(\d+)\.txt/i);
  if (match?.[1]) {
    const n = Number.parseInt(match[1], 10);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return null;
}

function summarizeGcbCallBlock(codeText: string): { callCount: number; toolSummary: string } {
  try {
    const parsed = JSON.parse(codeText) as { calls?: Array<{ tool?: unknown }> };
    if (Array.isArray(parsed?.calls) && parsed.calls.length > 0) {
      const names: string[] = [];
      for (const call of parsed.calls) {
        if (typeof call?.tool === 'string' && call.tool.trim()) {
          const t = call.tool.trim();
          if (!names.includes(t)) {
            names.push(t);
          }
        }
      }
      const toolSummary =
        names.length > 3 ? `${names.slice(0, 3).join(', ')} +${names.length - 3}` : names.join(', ');
      return {
        callCount: parsed.calls.length,
        toolSummary: toolSummary || 'tool',
      };
    }
  } catch {
    // Fallback to regex extraction below
  }
  const toolMatches = Array.from(codeText.matchAll(/"tool"\s*:\s*"([^"]+)"/g)).map((m) => m[1]);
  const unique = Array.from(new Set(toolMatches));
  const callCount = Math.max(1, toolMatches.length);
  const toolSummary =
    unique.length > 3
      ? `${unique.slice(0, 3).join(', ')} +${unique.length - 3}`
      : unique.join(', ') || 'gcb';
  return { callCount, toolSummary };
}

function hasActiveInlineEditor(turnEl: HTMLElement): boolean {
  const editors = turnEl.querySelectorAll<HTMLElement>(
    'textarea, input[type="text"], [contenteditable="true"]',
  );
  for (const ed of Array.from(editors)) {
    if (isInsideGcbUi(ed)) continue;
    return true;
  }
  return false;
}

function createCompactorPill(
  doc: Document,
  collapsedLabel: string,
  expandedLabel: string,
  targets: HTMLElement[],
  ownerEl: HTMLElement,
): HTMLButtonElement {
  const btn = doc.createElement('button');
  btn.type = 'button';
  btn.className = 'gcb-compactor-pill';
  btn.setAttribute('data-gcb-ui', 'true');
  btn.setAttribute(COMPACTOR_PILL_ATTR, 'true');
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
      btn.setAttribute('data-gcb-pill-label', expandedLabel);
    } else {
      ownerEl.removeAttribute('data-gcb-user-expanded');
      btn.setAttribute('data-gcb-pill-label', collapsedLabel);
    }
  });

  return btn;
}

function restoreCompactedTurn(el: HTMLElement): void {
  const prev = el.previousElementSibling;
  if (prev && prev.getAttribute(COMPACTOR_PILL_ATTR) === 'true' && prev.getAttribute('data-gcb-pill-owner') === 'sibling') {
    prev.remove();
  }
  for (const pill of Array.from(el.querySelectorAll(`[${COMPACTOR_PILL_ATTR}="true"]`))) {
    pill.remove();
  }
  if (el.classList.contains(COMPACTOR_COLLAPSED_CLASS)) {
    el.classList.remove(COMPACTOR_COLLAPSED_CLASS);
    el.removeAttribute('data-gcb-expanded');
  }
  for (const node of Array.from(el.querySelectorAll(`.${COMPACTOR_COLLAPSED_CLASS}`))) {
    node.classList.remove(COMPACTOR_COLLAPSED_CLASS);
    node.removeAttribute('data-gcb-expanded');
  }
  el.removeAttribute('data-gcb-compacted');
  el.removeAttribute('data-gcb-user-expanded');
}

function collectPlatformTurns(
  doc: Document,
  platform: CompactorPlatform,
): { userEls: HTMLElement[]; assistantEls: HTMLElement[] } {
  if (platform === 'aistudio') {
    const parsed = collectAIStudioTurns(doc);
    return { userEls: parsed.userEls, assistantEls: parsed.assistantEls };
  }
  return {
    userEls: queryAllOrdered(doc, GEMINI_SELECTORS.userMessages),
    assistantEls: queryAllOrdered(doc, GEMINI_SELECTORS.assistantMessages),
  };
}

function findOuterTurnContainer(el: HTMLElement, platform: CompactorPlatform): HTMLElement {
  if (platform === 'aistudio') {
    return el.closest<HTMLElement>('ms-chat-turn') ?? el;
  }
  return el.closest<HTMLElement>('div.conversation-container') ?? el;
}

function findAssistantGcbBlockContainers(
  assistantEl: HTMLElement,
  platform: CompactorPlatform,
): Array<{ container: HTMLElement; codeText: string }> {
  const results: Array<{ container: HTMLElement; codeText: string }> = [];
  const seenContainers = new Set<HTMLElement>();

  const explicitSelectors =
    platform === 'aistudio' ? AISTUDIO_SELECTORS.gcbCodeBlocks : GEMINI_SELECTORS.gcbCodeBlocks;

  const tryRegister = (blockEl: HTMLElement, requireStandaloneV1: boolean) => {
    if (
      isInsideGcbUi(blockEl) ||
      blockEl.closest('blockquote') ||
      isInsideThoughts(blockEl)
    ) {
      return;
    }
    const codeText = normalizeCodeBlockText(blockEl.textContent ?? '');
    if (!codeText || isStandaloneGcbResultsJson(codeText)) {
      return;
    }
    if (requireStandaloneV1 && !isStandaloneGcbV1Json(codeText)) {
      return;
    }
    const rawContainer =
      blockEl.closest<HTMLElement>('code-block, ms-code-block') ??
      blockEl.closest<HTMLElement>('pre') ??
      blockEl;
    if (!rawContainer || rawContainer === assistantEl || !assistantEl.contains(rawContainer)) {
      return;
    }
    if (seenContainers.has(rawContainer)) {
      return;
    }
    seenContainers.add(rawContainer);
    results.push({ container: rawContainer, codeText });
  };

  for (const sel of explicitSelectors) {
    for (const block of Array.from(assistantEl.querySelectorAll<HTMLElement>(sel))) {
      tryRegister(block, false);
    }
  }

  // Fallback for generic code blocks carrying standalone GCB/1 JSON
  if (results.length === 0) {
    const genericBlocks = Array.from(
      assistantEl.querySelectorAll<HTMLElement>(
        'pre code, code-block pre, code-block code, ms-code-block pre, ms-code-block code, pre',
      ),
    );
    for (const block of genericBlocks) {
      if (block.tagName === 'PRE' && block.querySelector('code')) continue;
      tryRegister(block, true);
    }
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

  const rawText = extractUserTurnBlockText(userEl) || extractUserText(userEl);
  if (!rawText) return false;

  const classified = classifyDomUserTurn(rawText);
  if (!classified.isInternalGcbEnvelope) {
    return false;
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
      return false;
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
      container.classList.add(COMPACTOR_COLLAPSED_CLASS);
      const pill = createCompactorPill(doc, collapsedLabel, expandedLabel, [container], userEl);
      container.parentElement?.insertBefore(pill, container);
      compactedAny = true;
    }
    if (compactedAny) {
      userEl.setAttribute('data-gcb-compacted', 'user-envelope');
    }
    return compactedAny;
  }

  const bytes = utf8ByteLength(rawText);
  const round = extractRoundNumberFromText(rawText) ?? fallbackRoundIndex;
  const collapsedLabel = `⚙ GCB 工具结果 · 第 ${round} 轮 · ${formatSizeKb(bytes)} · 点击展开`;
  const expandedLabel = `⚙ GCB 工具结果 · 第 ${round} 轮 · 点击收起`;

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
      child.classList.add(COMPACTOR_COLLAPSED_CLASS);
    }
    const pill = createCompactorPill(doc, collapsedLabel, expandedLabel, payloadChildren, userEl);
    userEl.insertBefore(pill, userEl.firstChild);
    userEl.setAttribute('data-gcb-compacted', 'user-envelope');
    return true;
  }

  // Flat text node inside `userEl`: collapse `userEl` itself and insert pill as immediate previous sibling.
  if (userEl.parentElement) {
    userEl.classList.add(COMPACTOR_COLLAPSED_CLASS);
    const pill = createCompactorPill(doc, collapsedLabel, expandedLabel, [userEl], userEl);
    pill.setAttribute('data-gcb-pill-owner', 'sibling');
    userEl.parentElement.insertBefore(pill, userEl);
    userEl.setAttribute('data-gcb-compacted', 'user-envelope');
    return true;
  }

  return false;
}

function compactAssistantGcbBlocks(
  doc: Document,
  assistantEl: HTMLElement,
  platform: CompactorPlatform,
): number {
  if (assistantEl.getAttribute('data-gcb-user-expanded') === 'true') {
    return 0;
  }
  const blocks = findAssistantGcbBlockContainers(assistantEl, platform);
  if (blocks.length === 0) return 0;

  let count = 0;
  for (const { container, codeText } of blocks) {
    if (container.classList.contains(COMPACTOR_COLLAPSED_CLASS)) {
      count += 1;
      continue;
    }
    const { callCount, toolSummary } = summarizeGcbCallBlock(codeText);
    const collapsedLabel = `⚙ GCB 工具调用 · ${callCount} 项 (${toolSummary}) · 点击展开`;
    const expandedLabel = `⚙ GCB 工具调用 · ${callCount} 项 (${toolSummary}) · 点击收起`;
    container.classList.add(COMPACTOR_COLLAPSED_CLASS);
    const pill = createCompactorPill(doc, collapsedLabel, expandedLabel, [container], assistantEl);
    container.parentElement?.insertBefore(pill, container);
    count += 1;
  }

  if (count > 0) {
    assistantEl.setAttribute('data-gcb-compacted', 'assistant-gcb');
  }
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
      outer.classList.remove(COMPACTOR_OFFSCREEN_CLASS);
      continue;
    }

    if (compactUserEnvelopeTurn(doc, el, i + 1)) {
      stats.compactedUserEnvelopes += 1;
    }

    if (i < userOffscreenLimit && !hotContainers.has(outer)) {
      outer.classList.add(COMPACTOR_OFFSCREEN_CLASS);
      stats.offscreenTurns += 1;
    } else {
      outer.classList.remove(COMPACTOR_OFFSCREEN_CLASS);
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
      outer.classList.remove(COMPACTOR_OFFSCREEN_CLASS);
      continue;
    }

    stats.compactedAssistantBlocks += compactAssistantGcbBlocks(doc, el, platform);

    if (i < assistantOffscreenLimit && !hotContainers.has(outer)) {
      outer.classList.add(COMPACTOR_OFFSCREEN_CLASS);
      stats.offscreenTurns += 1;
    } else {
      outer.classList.remove(COMPACTOR_OFFSCREEN_CLASS);
    }
  }

  return stats;
}

export function clearNativePageCompaction(doc: Document): void {
  for (const pill of Array.from(doc.querySelectorAll(`[${COMPACTOR_PILL_ATTR}="true"]`))) {
    pill.remove();
  }
  for (const node of Array.from(doc.querySelectorAll(`.${COMPACTOR_COLLAPSED_CLASS}`))) {
    node.classList.remove(COMPACTOR_COLLAPSED_CLASS);
    node.removeAttribute('data-gcb-expanded');
  }
  for (const node of Array.from(doc.querySelectorAll(`.${COMPACTOR_OFFSCREEN_CLASS}`))) {
    node.classList.remove(COMPACTOR_OFFSCREEN_CLASS);
  }
  for (const node of Array.from(doc.querySelectorAll('[data-gcb-compacted]'))) {
    node.removeAttribute('data-gcb-compacted');
  }
  for (const node of Array.from(doc.querySelectorAll('[data-gcb-user-expanded]'))) {
    node.removeAttribute('data-gcb-user-expanded');
  }
}

export function mountNativeDomCompactor(
  options: NativeDomCompactorOptions,
): NativeDomCompactorHandle {
  const doc = options.doc ?? document;
  const throttleMs = Math.max(50, options.throttleMs ?? 150);
  let enabled = options.enabled !== false;
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let observer: MutationObserver | null = null;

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
    timer = setTimeout(() => {
      timer = null;
      runScan();
    }, throttleMs);
  };

  const startObserver = () => {
    if (observer || disposed || typeof MutationObserver === 'undefined' || !doc.body) {
      return;
    }
    observer = new MutationObserver((records) => {
      if (!enabled || disposed) return;
      for (const rec of records) {
        const targetEl = rec.target && rec.target.nodeType === 1 ? (rec.target as Element) : null;
        if (targetEl && isInsideGcbUi(targetEl)) {
          continue;
        }
        let hasExternalNode = false;
        if (rec.addedNodes.length === 0 && rec.removedNodes.length === 0) {
          hasExternalNode = true;
        } else {
          for (const node of Array.from(rec.addedNodes)) {
            if (node.nodeType !== 1 || !isInsideGcbUi(node as Element)) {
              hasExternalNode = true;
              break;
            }
          }
          if (!hasExternalNode) {
            for (const node of Array.from(rec.removedNodes)) {
              if (node.nodeType !== 1 || !isInsideGcbUi(node as Element)) {
                hasExternalNode = true;
                break;
              }
            }
          }
        }
        if (hasExternalNode) {
          scheduleScan();
          break;
        }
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
      if (enabled === normalized) return;
      enabled = normalized;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (enabled) {
        ensureCompactorStyle(doc);
        runScan();
        startObserver();
      } else {
        observer?.disconnect();
        observer = null;
        clearNativePageCompaction(doc);
      }
    },
    isEnabled() {
      return enabled;
    },
    setWorkbenchOccluded(occluded: boolean) {
      if (disposed) return;
      if (occluded && enabled) {
        ensureCompactorStyle(doc);
        doc.documentElement?.setAttribute(WORKBENCH_OCCLUDED_ATTR, 'true');
      } else {
        doc.documentElement?.removeAttribute(WORKBENCH_OCCLUDED_ATTR);
      }
    },
    dispose() {
      disposed = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      observer?.disconnect();
      observer = null;
      clearNativePageCompaction(doc);
      doc.documentElement?.removeAttribute(WORKBENCH_OCCLUDED_ATTR);
    },
  };
}
