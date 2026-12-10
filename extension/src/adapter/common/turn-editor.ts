import { classifyDomUserTurn } from '../../storage/history-sync';
import { WebModelPlatform } from '../../storage/preferences';
import { computeAIStudioTurnKey, deriveAIStudioConversationKey } from '../aistudio/reader';
import { AISTUDIO_SELECTORS } from '../aistudio/selectors';
import { computeStableMessageKey, deriveConversationKey } from '../gemini/reader';
import { GEMINI_SELECTORS } from '../gemini/selectors';
import { extractAssistantText, extractUserTurnBlockText } from './display';
import { isButtonInteractable, isElementVisible, isInsideGcbUi, queryAllOrdered } from './dom';
import { populateComposer } from './payload';
import { EditUserTurnParams, EditUserTurnResult } from './types';

export type { EditUserTurnParams, EditUserTurnResult } from './types';

const ASSISTANT_TURN_ANCESTOR_SELECTOR = [
  'model-response',
  '[data-message-author-role="model"]',
  '[data-test-id="model-response"]',
  '[data-gcb-role="assistant-message"]',
  '.chat-turn-container.model',
  '.model-prompt-container',
].join(', ');

const MAIN_COMPOSER_ANCESTOR_SELECTOR = [
  'input-area-v2',
  '.input-area-container',
  'ms-prompt-box',
  'chat-input',
  '.gemini-composer',
].join(', ');

const TURN_SCOPE_SELECTOR = [
  'div.conversation-container',
  '[data-test-id*="conversation-turn"]',
  '.turn-container',
  'ms-chat-turn',
].join(', ');

const EDIT_BUTTON_SELECTORS = [
  'button.edit-button',
  'button.toggle-edit-button',
  'button[data-test-id*="edit" i]',
  'button[aria-label*="Edit" i]',
  'button[aria-label*="编辑"]',
  'button[aria-label*="編輯"]',
  'button[aria-label*="修改"]',
  'button[mattooltip*="Edit" i]',
  'button[mattooltip*="编辑"]',
  'button[mattooltip*="編輯"]',
  'button[mattooltip*="修改"]',
  'button[title*="Edit" i]',
  'button[title*="编辑"]',
  'button[title*="修改"]',
  'button[data-tooltip*="Edit" i]',
  'button[data-tooltip*="编辑"]',
  'button[data-tooltip*="修改"]',
];

const NON_EDIT_LABEL_RE =
  /\b(?:cancel|copy|delete|remove|share|feedback|report|good\s+response|bad\s+response|modify\s+response|stop\s+editing|done\s+editing)\b|取消|复制|複製|删除|刪除|移除|分享|反馈|反饋|举报|舉報|修改回答|修改回复|完成编辑|停止编辑/i;

const UPDATE_BUTTON_SELECTORS = [
  'button.update-button',
  'button[data-test-id*="update" i]',
  'button[data-test-id*="save" i]',
  'button[data-test-id*="submit" i]',
  'button[aria-label*="Update" i]',
  'button[aria-label*="更新"]',
  'button[aria-label*="Save" i]',
  'button[aria-label*="保存"]',
  'button[aria-label*="儲存"]',
  'button[aria-label*="Send" i]',
  'button[aria-label*="发送"]',
  'button[aria-label*="傳送"]',
  'button[aria-label*="Rerun" i]',
  'button[aria-label*="重新发送"]',
  'button[aria-label*="重新执行"]',
  'button[aria-label*="重新生成"]',
  'button[aria-label*="Stop editing" i]',
  'button[type="submit"]',
];

const CANCEL_BUTTON_LABEL_RE =
  /^(?:cancel|discard|close|取消|放弃|放棄|关闭|關閉)$/i;

const NON_UPDATE_LABEL_RE =
  /\b(?:cancel|discard|close|copy|delete|remove|attach|upload|mic|voice|more)\b|取消|放弃|放棄|关闭|關閉|复制|複製|删除|刪除|移除|上传|附件|麦克风|语音|更多/i;

const UPDATE_BUTTON_TEXT_RE =
  /^(?:update|save|send|submit|rerun|run|confirm|done|stop\s+editing|更新|保存|儲存|发送|傳送|提交|确认|確認|完成|完成编辑|停止编辑|重新发送|重新执行|重新生成|运行|执行)$/i;

const STOP_EDITING_LABEL_RE = /\b(?:stop\s+editing|done\s+editing)\b|完成编辑|停止编辑/i;

const RERUN_BUTTON_SELECTORS = [
  'button[aria-label*="Rerun" i]',
  'button[mattooltip*="Rerun" i]',
  'button[aria-label*="Regenerate" i]',
  'button[aria-label*="重新运行"]',
  'button[aria-label*="重新执行"]',
  'button[aria-label*="重新生成"]',
];

const INITIAL_TASK_MARKERS = ['[用户需求]', '[当前任务需求]', '【用户任务】'] as const;

export interface ParsedGcbPromptIdentity {
  sessionId: string;
  requestId: string;
  round: number;
}

function normalizeCompare(text: string): string {
  return text
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\u00A0/g, ' ')
    .replace(/^(?:you\s+said|你说|你說)\s*[:：]?\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isExcludedElement(el: Element | null, excludeMainComposer = true): boolean {
  if (!el) return true;
  if (isInsideGcbUi(el)) return true;
  if (el.closest(ASSISTANT_TURN_ANCESTOR_SELECTOR)) return true;
  if (excludeMainComposer && el.closest(MAIN_COMPOSER_ANCESTOR_SELECTOR)) return true;
  return false;
}

function isButtonEnabledIgnoringHoverOpacity(btn: HTMLButtonElement): boolean {
  if (btn.disabled || btn.getAttribute('aria-disabled') === 'true') return false;
  if (
    btn.classList.contains('disabled') ||
    btn.classList.contains('mat-mdc-button-disabled') ||
    btn.classList.contains('mdc-icon-button--disabled')
  ) {
    return false;
  }
  if (btn.hasAttribute('hidden') || btn.closest('[hidden]')) return false;
  const view = btn.ownerDocument?.defaultView;
  if (view && typeof view.getComputedStyle === 'function') {
    try {
      let cur: Element | null = btn;
      let depth = 0;
      while (cur && depth < 10) {
        const style = view.getComputedStyle(cur);
        if (style.display === 'none') return false;
        cur = cur.parentElement;
        depth += 1;
      }
    } catch {
      // Ignore detached node style errors
    }
  }
  return true;
}

function getButtonCombinedLabel(btn: HTMLButtonElement): string {
  return [
    btn.getAttribute('aria-label') ?? '',
    btn.getAttribute('mattooltip') ?? '',
    btn.getAttribute('title') ?? '',
    btn.getAttribute('data-tooltip') ?? '',
    btn.textContent ?? '',
  ]
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function getButtonIconTokens(btn: HTMLButtonElement): string {
  const icons = btn.querySelectorAll(
    'mat-icon, .google-symbols, .material-symbols-outlined, .material-symbols-rounded, .material-icons, [fonticon], [data-mat-icon-name]',
  );
  return Array.from(icons)
    .map((i) =>
      `${i.getAttribute('fonticon') ?? ''} ${i.getAttribute('data-mat-icon-name') ?? ''} ${i.textContent ?? ''}`.toLowerCase(),
    )
    .join(' ');
}

export function parseGcbPromptIdentity(text: string): ParsedGcbPromptIdentity | undefined {
  const normalized = text
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\u00A0/g, ' ');

  const markerMatch = normalized.match(
    /session\s*=\s*"([^"]+)"[\s|,;]+request\s*=\s*"([^"]+)"[\s|,;]+round\s*=\s*(\d+)/,
  );
  if (markerMatch) {
    const round = Number(markerMatch[3]);
    if (Number.isInteger(round) && round >= 1) {
      return {
        sessionId: markerMatch[1]!,
        requestId: markerMatch[2]!,
        round,
      };
    }
  }

  const jsonMatch = normalized.match(
    /"session"\s*:\s*"([^"]+)"\s*,\s*"request"\s*:\s*"([^"]+)"\s*,\s*"round"\s*:\s*(\d+)/,
  );
  if (jsonMatch) {
    const round = Number(jsonMatch[3]);
    if (Number.isInteger(round) && round >= 1) {
      return {
        sessionId: jsonMatch[1]!,
        requestId: jsonMatch[2]!,
        round,
      };
    }
  }

  return undefined;
}

export function rewriteGcbPromptSession(text: string, targetSessionId: string): string {
  const trimmedTarget = targetSessionId.trim();
  if (!trimmedTarget) return text;
  const parsed = parseGcbPromptIdentity(text);
  if (!parsed || parsed.sessionId === trimmedTarget) return text;
  return text
    .split(`session="${parsed.sessionId}"`)
    .join(`session="${trimmedTarget}"`)
    .split(`"session":"${parsed.sessionId}"`)
    .join(`"session":"${trimmedTarget}"`);
}

export function buildUpdatedPromptText(
  existingEditorText: string,
  _originalText: string,
  newText: string,
  options?: { targetSessionId?: string },
): string {
  const existing = existingEditorText.replace(/\r\n/g, '\n');
  const nextBody = newText.trim();
  const trimmedStart = existing.trimStart();

  let updated = nextBody;

  const looksLikeInitialGcbPrompt =
    existing.includes('你是当前用户授权本地项目「') ||
    existing.includes('[内置本地工具签名]') ||
    existing.includes('[本角色可用本地工具签名]') ||
    existing.includes('【用户任务】') ||
    (existing.includes('[本轮标识]') &&
      (existing.includes('[用户需求]') || existing.includes('[当前任务需求]')));

  if (looksLikeInitialGcbPrompt) {
    let bestMarker: string | null = null;
    let bestIdx = -1;
    for (const marker of INITIAL_TASK_MARKERS) {
      const idx = existing.lastIndexOf(marker);
      if (idx > bestIdx) {
        bestIdx = idx;
        bestMarker = marker;
      }
    }
    if (bestMarker && bestIdx !== -1) {
      const header = existing.slice(0, bestIdx + bestMarker.length).replace(/[ \t]+$/, '');
      updated = `${header}\n${nextBody}`;
      return options?.targetSessionId
        ? rewriteGcbPromptSession(updated, options.targetSessionId)
        : updated;
    }
  }

  if (trimmedStart.startsWith('[用户追问 ·') || trimmedStart.startsWith('[主代理追加指令 ·')) {
    const closeIdx = existing.indexOf(']');
    if (closeIdx !== -1) {
      const header = existing.slice(0, closeIdx + 1);
      const afterHeader = existing.slice(closeIdx + 1);
      const trailerPatterns = [
        /(?:\n)+\s*\[本轮标识\]\s*v=1\s*\|/,
        /(?:\n)+\s*请继续在回复末尾输出一个独立完整的/,
        /(?:\n)+\s*请继续使用\s*GCB\/1\s*的/,
        /\s*\[本轮标识\]\s*v=1\s*\|/,
      ];
      let trailerIdx = -1;
      for (const re of trailerPatterns) {
        const idx = afterHeader.search(re);
        if (idx !== -1 && (trailerIdx === -1 || idx < trailerIdx)) {
          trailerIdx = idx;
        }
      }
      if (trailerIdx !== -1) {
        const trailer = afterHeader.slice(trailerIdx).trimStart();
        updated = `${header}\n${nextBody}\n\n${trailer}`;
      } else {
        updated = `${header}\n${nextBody}`;
      }
      return options?.targetSessionId
        ? rewriteGcbPromptSession(updated, options.targetSessionId)
        : updated;
    }
  }

  return options?.targetSessionId
    ? rewriteGcbPromptSession(updated, options.targetSessionId)
    : updated;
}

interface RealUserTurnEntry {
  el: HTMLElement;
  cleanPrompt: string;
  rawText: string;
  messageKey: string;
  rawUserIndex: number;
}

function collectAssistantElements(doc: Document, platform: WebModelPlatform): HTMLElement[] {
  if (platform === 'aistudio') {
    return Array.from(
      doc.querySelectorAll<HTMLElement>(AISTUDIO_SELECTORS.turnContainers.join(', ')),
    ).filter((el) => {
      if (isInsideGcbUi(el)) return false;
      const role = (
        el.getAttribute('data-turn-role') ||
        el.getAttribute('data-gcb-role') ||
        ''
      ).toLowerCase();
      if (role === 'model' || role === 'assistant' || role === 'assistant-message') return true;
      return Boolean(el.querySelector('.chat-turn-container.model, .model-prompt-container'));
    });
  }
  return queryAllOrdered(doc, GEMINI_SELECTORS.assistantMessages);
}

function findRealUserTurns(doc: Document, platform: WebModelPlatform): RealUserTurnEntry[] {
  let rawEls: HTMLElement[] = [];
  if (platform === 'aistudio') {
    rawEls = Array.from(
      doc.querySelectorAll<HTMLElement>(AISTUDIO_SELECTORS.turnContainers.join(', ')),
    ).filter((el) => {
      if (isInsideGcbUi(el)) return false;
      const role = (
        el.getAttribute('data-turn-role') ||
        el.getAttribute('data-gcb-role') ||
        ''
      ).toLowerCase();
      if (role === 'user' || role === 'user-message') return true;
      return Boolean(el.querySelector('.chat-turn-container.user, .user-prompt-container'));
    });
  } else {
    rawEls = queryAllOrdered(doc, GEMINI_SELECTORS.userMessages);
  }

  const results: RealUserTurnEntry[] = [];
  rawEls.forEach((el, rawUserIndex) => {
    const rawText = extractUserTurnBlockText(el);
    const classified = classifyDomUserTurn(rawText);
    if (classified.isInternalGcbEnvelope) return;
    const cleanPrompt = (classified.extractedUserPrompt ?? rawText).trim();
    if (!cleanPrompt) return;
    const messageKey =
      platform === 'aistudio'
        ? computeAIStudioTurnKey(el, 'u', rawUserIndex)
        : computeStableMessageKey(el, 'u', rawUserIndex);
    results.push({ el, cleanPrompt, rawText, messageKey, rawUserIndex });
  });
  return results;
}

function pickNearestByIndex<T>(
  items: readonly T[],
  indices: readonly number[],
  preferredIndex: number,
): T | undefined {
  if (indices.length === 0) return undefined;
  let best = indices[0]!;
  let bestDist = Math.abs(best - preferredIndex);
  for (let i = 1; i < indices.length; i += 1) {
    const idx = indices[i]!;
    const dist = Math.abs(idx - preferredIndex);
    if (dist < bestDist) {
      best = idx;
      bestDist = dist;
    }
  }
  return items[best];
}

function matchTargetUserTurn(
  realTurns: readonly RealUserTurnEntry[],
  params: EditUserTurnParams,
): RealUserTurnEntry | undefined {
  if (realTurns.length === 0) return undefined;

  if (params.domMessageKey) {
    const byKey = realTurns.find((t) => t.messageKey === params.domMessageKey);
    if (byKey) return byKey;
  }

  const targetNorm = normalizeCompare(params.originalText);
  const hasValidIdx = params.userTurnIndex >= 0 && params.userTurnIndex < realTurns.length;
  const preferredIdx = hasValidIdx
    ? params.userTurnIndex
    : Math.max(0, Math.min(realTurns.length - 1, params.userTurnIndex));

  if (hasValidIdx && targetNorm) {
    const atIdx = realTurns[params.userTurnIndex]!;
    const atNorm = normalizeCompare(atIdx.cleanPrompt);
    if (
      atNorm === targetNorm ||
      (targetNorm.length >= 4 &&
        (atNorm.includes(targetNorm) || normalizeCompare(atIdx.rawText).includes(targetNorm)))
    ) {
      return atIdx;
    }
  }

  if (targetNorm) {
    const exactIndices: number[] = [];
    realTurns.forEach((t, idx) => {
      if (normalizeCompare(t.cleanPrompt) === targetNorm) {
        exactIndices.push(idx);
      }
    });
    const exactMatch = pickNearestByIndex(realTurns, exactIndices, preferredIdx);
    if (exactMatch) return exactMatch;

    if (targetNorm.length >= 4) {
      const subIndices: number[] = [];
      realTurns.forEach((t, idx) => {
        const cn = normalizeCompare(t.cleanPrompt);
        const rn = normalizeCompare(t.rawText);
        if (cn.includes(targetNorm) || rn.includes(targetNorm) || (cn.length >= 12 && targetNorm.includes(cn))) {
          subIndices.push(idx);
        }
      });
      const subMatch = pickNearestByIndex(realTurns, subIndices, preferredIdx);
      if (subMatch) return subMatch;
    }
  }

  return hasValidIdx ? realTurns[params.userTurnIndex] : undefined;
}

function isEditButtonCandidate(btn: HTMLButtonElement): boolean {
  if (isExcludedElement(btn)) return false;
  const label = getButtonCombinedLabel(btn);
  if (label && NON_EDIT_LABEL_RE.test(label)) return false;
  return true;
}

function findEditButtonInScope(scope: ParentNode | null): HTMLButtonElement | null {
  if (!scope) return null;
  const candidates: HTMLButtonElement[] = [];
  const seen = new Set<HTMLButtonElement>();
  const add = (btn: HTMLButtonElement) => {
    if (!seen.has(btn) && isEditButtonCandidate(btn)) {
      seen.add(btn);
      candidates.push(btn);
    }
  };

  for (const sel of EDIT_BUTTON_SELECTORS) {
    for (const btn of Array.from(scope.querySelectorAll<HTMLButtonElement>(sel))) {
      add(btn);
    }
  }

  for (const btn of Array.from(scope.querySelectorAll<HTMLButtonElement>('button'))) {
    if (seen.has(btn) || !isEditButtonCandidate(btn)) continue;
    const iconText = getButtonIconTokens(btn);
    if (/\b(?:edit|mode_edit|border_color|drive_file_rename_outline)\b/.test(iconText)) {
      add(btn);
    }
  }

  // Prefer strictly visible buttons first, then allow CSS :hover-only (opacity:0 / visibility:hidden) buttons
  const visible = candidates.find((b) => isButtonInteractable(b));
  if (visible) return visible;
  return candidates.find((b) => isButtonEnabledIgnoringHoverOpacity(b)) ?? null;
}

function findInlineEditorInScope(scope: ParentNode | null): HTMLTextAreaElement | HTMLElement | null {
  if (!scope) return null;
  const textareas = Array.from(scope.querySelectorAll<HTMLTextAreaElement>('textarea:not([disabled])'));
  for (const ta of textareas) {
    if (!isExcludedElement(ta) && isElementVisible(ta)) return ta;
  }
  const editables = Array.from(scope.querySelectorAll<HTMLElement>('[contenteditable="true"]'));
  for (const ce of editables) {
    if (!isExcludedElement(ce) && isElementVisible(ce)) return ce;
  }
  return null;
}

function findInlineEditor(
  doc: Document,
  turnEl: HTMLElement,
  searchScope: HTMLElement,
): HTMLTextAreaElement | HTMLElement | null {
  if (turnEl.isConnected) {
    const insideTurn = findInlineEditorInScope(turnEl);
    if (insideTurn) return insideTurn;
  }
  if (searchScope.isConnected) {
    const insideScope = findInlineEditorInScope(searchScope);
    if (insideScope) return insideScope;
  }
  const active = doc.activeElement as HTMLElement | null;
  if (
    active &&
    !isExcludedElement(active) &&
    ((active instanceof HTMLTextAreaElement && !active.disabled) ||
      active.getAttribute('contenteditable') === 'true')
  ) {
    return active;
  }
  return null;
}

function isUpdateButtonCandidate(btn: HTMLButtonElement): boolean {
  if (isExcludedElement(btn)) return false;
  const text = (btn.textContent ?? '').replace(/\s+/g, ' ').trim();
  const label = getButtonCombinedLabel(btn);
  if (text && CANCEL_BUTTON_LABEL_RE.test(text)) return false;
  if (label && NON_UPDATE_LABEL_RE.test(label) && !UPDATE_BUTTON_TEXT_RE.test(text)) return false;
  return true;
}

function queryUpdateButtonCandidates(scope: ParentNode | null): HTMLButtonElement[] {
  if (!scope) return [];
  const results: HTMLButtonElement[] = [];
  const seen = new Set<HTMLButtonElement>();
  const add = (btn: HTMLButtonElement) => {
    if (!seen.has(btn) && isUpdateButtonCandidate(btn)) {
      seen.add(btn);
      results.push(btn);
    }
  };

  for (const sel of UPDATE_BUTTON_SELECTORS) {
    for (const btn of Array.from(scope.querySelectorAll<HTMLButtonElement>(sel))) {
      add(btn);
    }
  }
  for (const btn of Array.from(scope.querySelectorAll<HTMLButtonElement>('button'))) {
    if (seen.has(btn) || !isUpdateButtonCandidate(btn)) continue;
    const text = (btn.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (text && UPDATE_BUTTON_TEXT_RE.test(text)) {
      add(btn);
    }
  }
  return results;
}

function findUpdateButton(
  scopes: readonly (ParentNode | null)[],
): { enabled: HTMLButtonElement | null; sawDisabled: boolean } {
  let sawDisabled = false;
  for (const scope of scopes) {
    const candidates = queryUpdateButtonCandidates(scope);
    const strict = candidates.find((b) => isButtonInteractable(b));
    if (strict) return { enabled: strict, sawDisabled };
    const relaxed = candidates.find((b) => isButtonEnabledIgnoringHoverOpacity(b));
    if (relaxed) return { enabled: relaxed, sawDisabled };
    if (candidates.length > 0) sawDisabled = true;
  }
  return { enabled: null, sawDisabled };
}

function cancelInlineEdit(
  editor: HTMLElement,
  scopes: readonly (ParentNode | null)[],
): void {
  for (const scope of scopes) {
    if (!scope) continue;
    const btns = Array.from(scope.querySelectorAll<HTMLButtonElement>('button'));
    for (const btn of btns) {
      if (isExcludedElement(btn) || btn.disabled) continue;
      const text = (btn.textContent ?? '').replace(/\s+/g, ' ').trim();
      const aria = (btn.getAttribute('aria-label') ?? '').trim();
      if (CANCEL_BUTTON_LABEL_RE.test(text) || CANCEL_BUTTON_LABEL_RE.test(aria)) {
        btn.click();
        return;
      }
    }
  }
  editor.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }),
  );
}

function findAIStudioRerunButton(scope: ParentNode | null): HTMLButtonElement | null {
  if (!scope) return null;
  for (const sel of RERUN_BUTTON_SELECTORS) {
    for (const btn of Array.from(scope.querySelectorAll<HTMLButtonElement>(sel))) {
      if (!isExcludedElement(btn) && isButtonEnabledIgnoringHoverOpacity(btn)) {
        return btn;
      }
    }
  }
  for (const btn of Array.from(scope.querySelectorAll<HTMLButtonElement>('button'))) {
    if (isExcludedElement(btn) || !isButtonEnabledIgnoringHoverOpacity(btn)) continue;
    const iconText = getButtonIconTokens(btn);
    if (/\b(?:refresh|replay|play_arrow|autorenew)\b/.test(iconText)) {
      return btn;
    }
  }
  return null;
}

function dispatchHoverReveal(targets: readonly (HTMLElement | null)[]): void {
  const seen = new Set<HTMLElement>();
  for (const target of targets) {
    if (!target || !target.isConnected || seen.has(target)) continue;
    seen.add(target);
    if (typeof PointerEvent === 'function') {
      target.dispatchEvent(new PointerEvent('pointerenter', { bubbles: false, pointerType: 'mouse' }));
      target.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }));
    }
    target.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false }));
    target.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    target.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
  }
}

function isPageCurrentlyGenerating(doc: Document, platform: WebModelPlatform): boolean {
  if (platform === 'aistudio') {
    return Boolean(
      doc.querySelector(
        'ms-chat-turn[aria-busy="true"], ms-chat-turn .thinking-indicator, ms-thought-chunk[data-streaming="true"], button.stoppable',
      ),
    );
  }
  for (const sel of GEMINI_SELECTORS.stopButtons) {
    const btn = doc.querySelector<HTMLButtonElement>(sel);
    if (btn && !isInsideGcbUi(btn) && isButtonInteractable(btn)) return true;
  }
  for (const sel of GEMINI_SELECTORS.streamingIndicators) {
    const node = doc.querySelector(sel);
    if (node && !isInsideGcbUi(node) && isElementVisible(node)) return true;
  }
  return false;
}

function computePreEditBaseline(
  doc: Document,
  platform: WebModelPlatform,
  turnEl: HTMLElement,
  locationHref: string,
): {
  baselineAssistantCount: number;
  baselineAssistantKey: string | null;
  replacedAssistantSignature: string | null;
  preEditTailSignature: string | null;
  replacedAssistantTexts: string[];
} {
  const fallbackOrigin =
    platform === 'aistudio' ? 'https://aistudio.google.com' : 'https://gemini.google.com';
  let convKey = 'conv:new';
  try {
    const url = new URL(locationHref, fallbackOrigin);
    convKey =
      platform === 'aistudio'
        ? deriveAIStudioConversationKey(url.pathname, url.search)
        : deriveConversationKey(url.pathname, url.search);
  } catch {
    convKey = 'conv:new';
  }

  const assistantEls = collectAssistantElements(doc, platform);
  let precedingCount = 0;
  for (const aEl of assistantEls) {
    const pos = turnEl.compareDocumentPosition(aEl);
    if (pos & Node.DOCUMENT_POSITION_PRECEDING) {
      precedingCount += 1;
    }
  }

  const getKey = (el: HTMLElement, idx: number): string =>
    platform === 'aistudio'
      ? computeAIStudioTurnKey(el, 'a', idx)
      : computeStableMessageKey(el, 'a', idx);

  const getText = (el: HTMLElement): string =>
    platform === 'aistudio' ? (el.textContent ?? '').trim() : extractAssistantText(el);

  const baselineAssistantKey =
    precedingCount > 0 ? getKey(assistantEls[precedingCount - 1]!, precedingCount - 1) : null;

  const replacedAssistantTexts: string[] = [];
  let replacedAssistantSignature: string | null = null;
  if (precedingCount < assistantEls.length) {
    const replacedEl = assistantEls[precedingCount]!;
    const replacedKey = getKey(replacedEl, precedingCount);
    const replacedText = getText(replacedEl);
    if (replacedText) {
      replacedAssistantTexts.push(replacedText);
      replacedAssistantSignature = `${convKey}|${precedingCount + 1}|${replacedKey}|${replacedText}`;
    }
  }

  let preEditTailSignature: string | null = null;
  if (assistantEls.length > precedingCount + 1) {
    const tailIdx = assistantEls.length - 1;
    const tailEl = assistantEls[tailIdx]!;
    const tailKey = getKey(tailEl, tailIdx);
    const tailText = getText(tailEl);
    if (tailText) {
      replacedAssistantTexts.push(tailText);
      preEditTailSignature = `${convKey}|${assistantEls.length}|${tailKey}|${tailText}`;
    }
  }

  return {
    baselineAssistantCount: precedingCount,
    baselineAssistantKey,
    replacedAssistantSignature,
    preEditTailSignature,
    replacedAssistantTexts,
  };
}

export async function editUserTurnInPage(
  doc: Document,
  platform: WebModelPlatform,
  params: EditUserTurnParams,
  locationHref?: string,
): Promise<EditUserTurnResult> {
  const realTurns = findRealUserTurns(doc, platform);
  if (realTurns.length === 0) {
    return {
      method: 'not-found',
      reason: '左侧页面当前没有已发送的历史用户消息',
    };
  }

  const matched = matchTargetUserTurn(realTurns, params);
  if (!matched) {
    return {
      method: 'not-found',
      reason: '未在左侧页面匹配到目标用户消息（可能因滚动虚拟化未渲染）',
    };
  }

  const turnEl = matched.el;
  const closestTurnScope = turnEl.closest(TURN_SCOPE_SELECTOR) as HTMLElement | null;
  const allRawUserEls =
    platform === 'aistudio'
      ? Array.from(doc.querySelectorAll<HTMLElement>(AISTUDIO_SELECTORS.turnContainers.join(', '))).filter(
          (el) => !isInsideGcbUi(el),
        )
      : queryAllOrdered(doc, GEMINI_SELECTORS.userMessages);
  const containsOtherUserTurn = (container: HTMLElement | null): boolean => {
    if (!container) return true;
    return allRawUserEls.some((el) => el !== turnEl && container.contains(el));
  };
  const searchScope =
    closestTurnScope && !containsOtherUserTurn(closestTurnScope)
      ? closestTurnScope
      : turnEl.parentElement &&
          turnEl.parentElement !== doc.body &&
          turnEl.parentElement !== doc.documentElement &&
          !containsOtherUserTurn(turnEl.parentElement)
        ? turnEl.parentElement
        : turnEl;
  const resolvedHref =
    locationHref ??
    doc.defaultView?.location?.href ??
    (platform === 'aistudio' ? 'https://aistudio.google.com/' : 'https://gemini.google.com/');

  const baseline = computePreEditBaseline(doc, platform, turnEl, resolvedHref);

  // If the inline editor for this turn is already open, reuse it directly.
  let editor = findInlineEditor(doc, turnEl, searchScope);

  if (!editor) {
    const innerContent = turnEl.querySelector<HTMLElement>(
      '.user-query-container, user-query-content, .query-content, .user-prompt-container',
    );
    dispatchHoverReveal([turnEl, innerContent, searchScope]);

    let editBtn: HTMLButtonElement | null = null;
    const btnDeadline = Date.now() + 180;
    while (Date.now() <= btnDeadline) {
      editBtn = findEditButtonInScope(turnEl) ?? findEditButtonInScope(searchScope);
      if (editBtn) break;
      await sleep(30);
    }
    if (!editBtn) {
      return {
        method: 'not-found',
        reason:
          platform === 'gemini'
            ? '左侧 Gemini 页面该条消息未提供「编辑」按钮（Gemini 通常仅支持编辑当前可编辑的用户消息，不会重复追加历史卡片）'
            : '左侧 AI Studio 页面该条消息未提供「编辑」按钮',
      };
    }

    editBtn.click();

    const editorDeadline = Date.now() + 900;
    while (Date.now() <= editorDeadline) {
      editor = findInlineEditor(doc, turnEl, searchScope);
      if (editor) break;
      await sleep(35);
    }
    if (!editor) {
      return {
        method: 'not-found',
        reason: '已点击左侧页面的「编辑」按钮，但未检测到内联编辑框打开',
      };
    }
  }

  const editorContainer =
    (editor.closest(
      '.edit-container, .query-edit-container, form, user-query, ms-chat-turn, div.conversation-container',
    ) as HTMLElement | null) ?? editor.parentElement;

  const currentVal =
    editor instanceof HTMLTextAreaElement || editor instanceof HTMLInputElement
      ? editor.value
      : (editor.textContent ?? '');
  const updatedVal = buildUpdatedPromptText(currentVal, params.originalText, params.newText, {
    targetSessionId: params.targetSessionId,
  });

  populateComposer(doc, editor, updatedVal);
  editor.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true }));

  const updateScopes: Array<ParentNode | null> = [
    editorContainer,
    turnEl.isConnected ? turnEl : null,
    searchScope.isConnected ? searchScope : null,
  ];

  let updateBtn: HTMLButtonElement | null = null;
  let sawDisabledUpdate = false;
  const updateDeadline = Date.now() + 500;
  while (Date.now() <= updateDeadline) {
    const found = findUpdateButton(updateScopes);
    if (found.enabled) {
      updateBtn = found.enabled;
      break;
    }
    if (found.sawDisabled) sawDisabledUpdate = true;
    await sleep(35);
  }

  if (!updateBtn) {
    cancelInlineEdit(editor, updateScopes);
    if (sawDisabledUpdate && normalizeCompare(updatedVal) === normalizeCompare(currentVal)) {
      return {
        method: 'not-found',
        reason: '提示词内容未修改，左侧页面的「更新」按钮处于禁用状态；请修改内容后再重新执行',
      };
    }
    return {
      method: 'not-found',
      reason: '已填入修改后的提示词，但未找到可用的「更新 / 发送」按钮',
    };
  }

  const clickedLabel = getButtonCombinedLabel(updateBtn);
  updateBtn.click();

  // Wait briefly for the inline editor to close or generation to start (exits immediately once confirmed).
  const settleDeadline = Date.now() + 260;
  while (Date.now() <= settleDeadline) {
    if (
      !editor.isConnected ||
      !isElementVisible(editor) ||
      isPageCurrentlyGenerating(doc, platform)
    ) {
      break;
    }
    await sleep(35);
  }

  // AI Studio often separates "Stop editing" (save) from "Rerun this turn".
  if (platform === 'aistudio' && STOP_EDITING_LABEL_RE.test(clickedLabel)) {
    await sleep(60);
    const rerunBtn =
      findAIStudioRerunButton(turnEl.isConnected ? turnEl : null) ??
      findAIStudioRerunButton(searchScope.isConnected ? searchScope : null);
    if (rerunBtn) {
      rerunBtn.click();
      await sleep(80);
    }
  }

  const postTurns = findRealUserTurns(doc, platform);
  const updatedMatch = postTurns.find(
    (t) =>
      t.rawUserIndex === matched.rawUserIndex ||
      normalizeCompare(t.cleanPrompt) === normalizeCompare(params.newText),
  );

  return {
    method: 'native-edit',
    baselineAssistantCount: baseline.baselineAssistantCount,
    baselineAssistantKey: baseline.baselineAssistantKey,
    replacedAssistantSignature: baseline.replacedAssistantSignature,
    preEditTailSignature: baseline.preEditTailSignature,
    replacedAssistantTexts: baseline.replacedAssistantTexts,
    editedDomMessageKey: updatedMatch?.messageKey,
    gcbIdentity: parseGcbPromptIdentity(updatedVal),
  };
}
