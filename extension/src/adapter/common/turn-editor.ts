import { runWithTemporaryHostFocus } from '../../inpage/focus-guard';
import { ComposerImageAttachment } from '../../runtime-messages';
import { classifyDomUserTurn } from './dom-turn-classifier';
import { getPlatformDescriptor, WebModelPlatform } from '../../platform/registry';
import { getPlatformDomDriver } from '../registry';
import { extractAssistantText, extractUserTurnBlockText } from './display';
import { isButtonInteractable, isElementVisible, isInsideGcbUi } from './dom';
import { dataUrlToFile } from './image-uploader';
import { populateComposer } from './payload';
import {
  AutoScrollLocateOptions,
  autoScrollToLocateTurn,
  findConversationScrollContainer,
  revealTurnForEditing,
} from './turn-scroller';
import { EditUserTurnParams, EditUserTurnResult } from './types';

export type { EditUserTurnParams, EditUserTurnResult } from './types';

export interface EditUserTurnInPageOptions {
  /** Override auto-scroll budgets/timings (useful in tests). */
  autoScroll?: Partial<
    Pick<
      AutoScrollLocateOptions<unknown>,
      | 'maxTotalMs'
      | 'maxStepsPerDirection'
      | 'maxLazyLoadPages'
      | 'middleStepWaitMs'
      | 'boundaryIdleWaitMs'
      | 'boundaryNudgeWaitMs'
      | 'boundarySpinnerWaitMs'
      | 'batchSettleMs'
    >
  >;
}

const ASSISTANT_TURN_ANCESTOR_SELECTOR = [
  'model-response',
  '[data-message-author-role="model"]',
  '[data-message-author-role="assistant"]',
  'article[data-turn="assistant"]',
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
  '[data-testid="composer-background"]',
  '#composer-background',
].join(', ');

const TURN_SCOPE_SELECTOR = [
  'div.conversation-container',
  'article[data-testid^="conversation-turn-"]',
  '[data-testid^="conversation-turn-"]',
  '[data-test-id*="conversation-turn"]',
  '.turn-container',
  'ms-chat-turn',
].join(', ');

const EDIT_BUTTON_SELECTORS = [
  'button.edit-button',
  'button.toggle-edit-button',
  'button[data-test-id*="edit" i]',
  'button[data-testid*="edit" i]',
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
  'button[data-testid*="update" i]',
  'button[data-testid*="save" i]',
  'button[data-testid*="submit" i]',
  'button[data-testid*="send" i]',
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

const INLINE_IMAGE_PREVIEW_SELECTORS = [
  'uploader-file-preview',
  'file-preview-chip',
  'ms-image-preview',
  '[data-test-id*="image-preview"]',
  '[data-test-id*="file-preview"]',
  '.file-preview-container img',
  'img[src^="blob:"]',
  'img[src^="data:"]',
];

const INLINE_IMAGE_CHIP_SELECTOR =
  'uploader-file-preview, file-preview-chip, ms-image-preview, [data-test-id*="image-preview"], [data-test-id*="file-preview"], .file-preview-container';

const INLINE_IMAGE_BUSY_SELECTORS = [
  'mat-progress-spinner',
  'mat-spinner',
  '[role="progressbar"]',
  '[aria-busy="true"]',
  '.uploading',
];

const INLINE_IMAGE_REMOVE_BTN_SELECTORS = [
  'button[aria-label*="remove" i]',
  'button[aria-label*="delete" i]',
  'button[aria-label*="cancel" i]',
  'button[aria-label*="close" i]',
  'button[aria-label*="discard" i]',
  'button[aria-label*="移除"]',
  'button[aria-label*="删除"]',
  'button[aria-label*="刪除"]',
  'button[aria-label*="取消"]',
  'button[aria-label*="关闭"]',
  'button[aria-label*="關閉"]',
  'button[data-test-id*="remove" i]',
  'button[data-test-id*="delete" i]',
  'button[data-test-id*="cancel" i]',
  'button.remove-button',
  'button.cancel-button',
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

export function rewriteGcbPromptIdentity(
  text: string,
  options: { targetSessionId?: string; targetRound?: number; targetRequestId?: string },
): string {
  const parsed = parseGcbPromptIdentity(text);
  if (!parsed) return text;
  const nextSession = options.targetSessionId?.trim() || parsed.sessionId;
  const shouldUpgradeRound =
    typeof options.targetRound === 'number' &&
    Number.isInteger(options.targetRound) &&
    options.targetRound > parsed.round;
  const nextRound = shouldUpgradeRound ? options.targetRound! : parsed.round;
  const nextRequest = shouldUpgradeRound
    ? options.targetRequestId?.trim() || `r${nextRound}`
    : parsed.requestId;

  if (
    nextSession === parsed.sessionId &&
    nextRound === parsed.round &&
    nextRequest === parsed.requestId
  ) {
    return text;
  }

  let out = text;
  if (nextSession !== parsed.sessionId) {
    out = out
      .split(`session="${parsed.sessionId}"`)
      .join(`session="${nextSession}"`)
      .split(`"session":"${parsed.sessionId}"`)
      .join(`"session":"${nextSession}"`);
  }
  if (nextRequest !== parsed.requestId || nextRound !== parsed.round) {
    const escapedSession = nextSession.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const escapedOldReq = parsed.requestId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(
      new RegExp(
        `(session="${escapedSession}"[\\s|,;、]+request=")${escapedOldReq}("[\\s|,;、]+(?:整数\\s*)?round=)${parsed.round}\\b`,
        'g',
      ),
      `$1${nextRequest}$2${nextRound}`,
    );
    out = out.replace(
      new RegExp(
        `("session"\\s*:\\s*"${escapedSession}"\\s*,\\s*"request"\\s*:\\s*")${escapedOldReq}("\\s*,\\s*"round"\\s*:\\s*)${parsed.round}\\b`,
        'g',
      ),
      `$1${nextRequest}$2${nextRound}`,
    );
  }
  return out;
}

export function rewriteGcbPromptSession(text: string, targetSessionId: string): string {
  return rewriteGcbPromptIdentity(text, { targetSessionId });
}

/**
 * Bumps a harmless `rerun=N` metadata suffix on the `[本轮标识]` line so native editors
 * that disable their Update button when text is unchanged still enable re-execution after a model switch.
 * Invisible to `classifyDomUserTurn` and fully compatible with `parseGcbPromptIdentity`.
 */
export function bumpGcbRerunTag(text: string): string | null {
  const re = /(\[本轮标识\]\s*v=1\s*\|[^\n]*?round\s*=\s*\d+)(?:\s*\|\s*rerun=(\d+))?/;
  const match = text.match(re);
  if (!match) return null;
  const nextCount = match[2] ? Number(match[2]) + 1 : 1;
  return text.replace(re, `$1 | rerun=${nextCount}`);
}

function buildInlineDataTransfer(
  files: File[],
): DataTransfer | { files: File[]; items: Array<{ kind: string; type: string; getAsFile: () => File }> } {
  if (typeof DataTransfer === 'function') {
    const dt = new DataTransfer();
    for (const f of files) {
      dt.items.add(f);
    }
    return dt;
  }
  return {
    files,
    items: files.map((f) => ({
      kind: 'file',
      type: f.type,
      getAsFile: () => f,
    })),
  };
}

function countInlineEditorImagePreviews(scopes: readonly (HTMLElement | null)[]): number {
  const seen = new Set<Element>();
  for (const scope of scopes) {
    if (!scope || !scope.isConnected) continue;
    for (const sel of INLINE_IMAGE_PREVIEW_SELECTORS) {
      for (const el of Array.from(scope.querySelectorAll(sel))) {
        if (!isExcludedElement(el)) {
          seen.add(el);
        }
      }
    }
  }
  const all = Array.from(seen);
  return all.filter((el) => !all.some((other) => other !== el && el.contains(other))).length;
}

function isInlineEditorUploadBusy(scopes: readonly (HTMLElement | null)[]): boolean {
  for (const scope of scopes) {
    if (!scope || !scope.isConnected) continue;
    for (const sel of INLINE_IMAGE_BUSY_SELECTORS) {
      for (const el of Array.from(scope.querySelectorAll(sel))) {
        if (!isExcludedElement(el)) return true;
      }
    }
  }
  return false;
}

async function waitForInlinePreviewIncrease(
  scopes: readonly (HTMLElement | null)[],
  baselineCount: number,
  baselineBusy: boolean,
  timeoutMs = 300,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    if (
      countInlineEditorImagePreviews(scopes) > baselineCount ||
      (!baselineBusy && isInlineEditorUploadBusy(scopes))
    ) {
      return true;
    }
    await sleep(35);
  }
  return (
    countInlineEditorImagePreviews(scopes) > baselineCount ||
    (!baselineBusy && isInlineEditorUploadBusy(scopes))
  );
}

async function waitForInlineUploadSettle(
  scopes: readonly (HTMLElement | null)[],
  timeoutMs = 3000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    if (!isInlineEditorUploadBusy(scopes)) return;
    await sleep(50);
  }
}

function findInlineFileInput(scopes: readonly (HTMLElement | null)[]): HTMLInputElement | null {
  for (const scope of scopes) {
    if (!scope || !scope.isConnected) continue;
    const inputs = Array.from(scope.querySelectorAll<HTMLInputElement>('input[type="file"]')).filter(
      (el) => !isExcludedElement(el) && !el.disabled,
    );
    if (inputs.length > 0) {
      return (
        inputs.find((i) => !i.accept || i.accept.includes('image') || i.accept === '*/*') ??
        inputs[0]!
      );
    }
  }
  return null;
}

async function tryRemoveInlineEditorImages(
  scopes: readonly (HTMLElement | null)[],
  removedNames: readonly string[],
): Promise<number> {
  if (removedNames.length === 0) return 0;
  const chipsSet = new Set<HTMLElement>();
  for (const scope of scopes) {
    if (!scope || !scope.isConnected) continue;
    for (const el of Array.from(scope.querySelectorAll<HTMLElement>(INLINE_IMAGE_CHIP_SELECTOR))) {
      if (!isExcludedElement(el)) chipsSet.add(el);
    }
  }
  const allChips = Array.from(chipsSet);
  const chips = allChips.filter((el) => !allChips.some((other) => other !== el && el.contains(other)));
  if (chips.length === 0) return 0;

  const findChipRemoveBtn = (chip: HTMLElement): HTMLButtonElement | null => {
    for (const sel of INLINE_IMAGE_REMOVE_BTN_SELECTORS) {
      const btn = chip.querySelector<HTMLButtonElement>(sel);
      if (btn && !btn.disabled && !isExcludedElement(btn)) return btn;
    }
    const buttons = Array.from(chip.querySelectorAll<HTMLButtonElement>('button')).filter(
      (b) => !b.disabled && !isExcludedElement(b),
    );
    return buttons.length === 1 ? buttons[0]! : null;
  };

  const targets = new Set<HTMLElement>();
  for (const name of removedNames) {
    const norm = name.trim().toLowerCase();
    if (!norm) continue;
    const matched = chips.find((chip) => {
      if (targets.has(chip)) return false;
      const textBag = [
        chip.getAttribute('aria-label') ?? '',
        chip.getAttribute('title') ?? '',
        chip.textContent ?? '',
        ...Array.from(chip.querySelectorAll('img')).map((img) => img.getAttribute('alt') ?? ''),
      ]
        .join(' ')
        .toLowerCase();
      return textBag.includes(norm);
    });
    if (matched) targets.add(matched);
  }
  if (targets.size === 0) {
    for (const chip of chips.slice(0, removedNames.length)) {
      if (findChipRemoveBtn(chip)) targets.add(chip);
    }
  }

  let removedCount = 0;
  for (const chip of Array.from(targets).reverse()) {
    const btn = findChipRemoveBtn(chip);
    if (btn) {
      btn.click();
      removedCount += 1;
      await sleep(25);
    }
  }
  return removedCount;
}

async function tryAttachImagesToInlineEditor(
  editor: HTMLElement,
  scopes: readonly (HTMLElement | null)[],
  addedImages: readonly ComposerImageAttachment[],
): Promise<{ accepted: boolean; delta: number }> {
  if (addedImages.length === 0) return { accepted: true, delta: 0 };
  const files = addedImages.map(dataUrlToFile);
  const baseline = countInlineEditorImagePreviews(scopes);
  const baselineBusy = isInlineEditorUploadBusy(scopes);

  const dispatchPaste = () => {
    const dt = buildInlineDataTransfer(files);
    let evt: Event;
    if (typeof ClipboardEvent === 'function') {
      try {
        evt = new ClipboardEvent('paste', {
          bubbles: true,
          cancelable: true,
          clipboardData: dt as DataTransfer,
        });
      } catch {
        evt = new Event('paste', { bubbles: true, cancelable: true });
      }
    } else {
      evt = new Event('paste', { bubbles: true, cancelable: true });
    }
    if (!('clipboardData' in evt) || !(evt as ClipboardEvent).clipboardData?.files?.length) {
      try {
        Object.defineProperty(evt, 'clipboardData', { value: dt, configurable: true });
      } catch {
        // ignore
      }
    }
    runWithTemporaryHostFocus(editor.ownerDocument, () => {
      try {
        editor.focus({ preventScroll: true });
      } catch {
        editor.focus();
      }
      editor.dispatchEvent(evt);
    });
  };

  dispatchPaste();
  let increased = await waitForInlinePreviewIncrease(scopes, baseline, baselineBusy, 260);

  if (!increased) {
    const fileInput = findInlineFileInput(scopes);
    if (fileInput) {
      const dt = buildInlineDataTransfer(files);
      let assigned = false;
      if (typeof DataTransfer === 'function' && dt instanceof DataTransfer) {
        try {
          fileInput.files = dt.files;
          assigned = fileInput.files?.length === files.length;
        } catch {
          assigned = false;
        }
      }
      if (!assigned) {
        try {
          Object.defineProperty(fileInput, 'files', { value: dt.files, configurable: true });
        } catch {
          // ignore
        }
      }
      fileInput.dispatchEvent(new Event('input', { bubbles: true }));
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
      increased = await waitForInlinePreviewIncrease(scopes, baseline, baselineBusy, 260);
    }
  }

  if (!increased) {
    const dropTarget = scopes.find((s): s is HTMLElement => Boolean(s && s.isConnected)) ?? editor;
    const dt = buildInlineDataTransfer(files);
    let evt: Event;
    if (typeof DragEvent === 'function') {
      try {
        evt = new DragEvent('drop', {
          bubbles: true,
          cancelable: true,
          dataTransfer: dt as DataTransfer,
        });
      } catch {
        evt = new Event('drop', { bubbles: true, cancelable: true });
      }
    } else {
      evt = new Event('drop', { bubbles: true, cancelable: true });
    }
    if (!('dataTransfer' in evt) || !(evt as DragEvent).dataTransfer?.files?.length) {
      try {
        Object.defineProperty(evt, 'dataTransfer', { value: dt, configurable: true });
      } catch {
        // ignore
      }
    }
    dropTarget.dispatchEvent(evt);
    increased = await waitForInlinePreviewIncrease(scopes, baseline, baselineBusy, 260);
  }

  if (increased) {
    await waitForInlineUploadSettle(scopes, 3000);
  }
  const after = countInlineEditorImagePreviews(scopes);
  const delta = Math.max(0, after - baseline);
  return { accepted: delta > 0, delta };
}

function stripExistingMentionContext(text: string): string {
  if (!text.includes('[GCB_MENTION_CONTEXT_START]')) return text;
  return text
    .replace(/\n*\[GCB_MENTION_CONTEXT_START\][\s\S]*?\[GCB_MENTION_CONTEXT_END\]\n*/g, '\n\n')
    .replace(/\n{3,}/g, '\n\n');
}

export function buildUpdatedPromptText(
  existingEditorText: string,
  _originalText: string,
  newText: string,
  options?: {
    targetSessionId?: string;
    targetRound?: number;
    targetRequestId?: string;
    hydratedMentionContext?: string;
  },
): string {
  const existing = stripExistingMentionContext(existingEditorText.replace(/\r\n/g, '\n'));
  const nextBody = stripExistingMentionContext(newText).trim();
  const mentionBlock = (options?.hydratedMentionContext ?? '').trim();
  const trimmedStart = existing.trimStart();

  const applyIdentityRewrite = (text: string): string =>
    options?.targetSessionId || typeof options?.targetRound === 'number'
      ? rewriteGcbPromptIdentity(text, {
          targetSessionId: options.targetSessionId,
          targetRound: options.targetRound,
          targetRequestId: options.targetRequestId,
        })
      : text;

  let updated = mentionBlock ? `${nextBody}\n\n${mentionBlock}` : nextBody;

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
      const beforeMarker = existing.slice(0, bestIdx).trimEnd();
      const header = mentionBlock
        ? `${beforeMarker}\n\n${mentionBlock}\n\n${bestMarker}`
        : `${beforeMarker}\n\n${bestMarker}`;
      updated = `${header}\n${nextBody}`;
      return applyIdentityRewrite(updated);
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
        const mid = mentionBlock ? `${nextBody}\n\n${mentionBlock}` : nextBody;
        updated = `${header}\n${mid}\n\n${trailer}`;
      } else {
        const mid = mentionBlock ? `${nextBody}\n\n${mentionBlock}` : nextBody;
        updated = `${header}\n${mid}`;
      }
      return applyIdentityRewrite(updated);
    }
  }

  return applyIdentityRewrite(updated);
}

interface RealUserTurnEntry {
  el: HTMLElement;
  cleanPrompt: string;
  rawText: string;
  messageKey: string;
  rawUserIndex: number;
}

function collectAssistantElements(doc: Document, platform: WebModelPlatform): HTMLElement[] {
  return getPlatformDomDriver(platform).collectTurns(doc).assistantEls;
}

function findRealUserTurns(doc: Document, platform: WebModelPlatform): RealUserTurnEntry[] {
  const driver = getPlatformDomDriver(platform);
  const rawEls = driver.collectTurns(doc).userEls;

  const results: RealUserTurnEntry[] = [];
  rawEls.forEach((el, rawUserIndex) => {
    const rawText = extractUserTurnBlockText(el);
    const classified = classifyDomUserTurn(rawText);
    if (classified.isInternalGcbEnvelope) return;
    const cleanPrompt = (classified.extractedUserPrompt ?? rawText).trim();
    if (!cleanPrompt) return;
    const messageKey = driver.computeTurnKey(el, 'u', rawUserIndex);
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

interface MatchTurnContext {
  initialRealTurnCount: number;
  tailUnmounted: boolean;
}

function isPositionalDomMessageKey(key: string): boolean {
  return /^u:idx-\d+:len-\d+$/.test(key) || /:idx-\d+$/.test(key);
}

function computeEffectiveUserTurnIndex(
  realTurnCount: number,
  params: EditUserTurnParams,
  ctx: MatchTurnContext,
): number {
  if (
    !ctx.tailUnmounted &&
    typeof params.absoluteUserTurnIndex === 'number' &&
    typeof params.totalSentUserTurns === 'number' &&
    params.totalSentUserTurns > 0
  ) {
    return realTurnCount - (params.totalSentUserTurns - params.absoluteUserTurnIndex);
  }
  if (!ctx.tailUnmounted && realTurnCount > ctx.initialRealTurnCount) {
    return params.userTurnIndex + (realTurnCount - ctx.initialRealTurnCount);
  }
  return params.userTurnIndex;
}

function textMatchesNormalized(turn: RealUserTurnEntry, targetNorm: string): boolean {
  if (!targetNorm) return true;
  const cn = normalizeCompare(turn.cleanPrompt);
  if (cn === targetNorm) return true;
  if (targetNorm.length >= 4) {
    const rn = normalizeCompare(turn.rawText);
    if (cn.includes(targetNorm) || rn.includes(targetNorm)) return true;
  }
  if (cn.length >= 12 && targetNorm.includes(cn)) return true;
  return false;
}

function matchTargetUserTurn(
  realTurns: readonly RealUserTurnEntry[],
  params: EditUserTurnParams,
  ctx: MatchTurnContext = { initialRealTurnCount: realTurns.length, tailUnmounted: false },
): RealUserTurnEntry | undefined {
  if (realTurns.length === 0) return undefined;

  const targetNorm = normalizeCompare(params.originalText);
  const expectedRound =
    typeof params.expectedGcbRound === 'number' && params.expectedGcbRound >= 1
      ? params.expectedGcbRound
      : null;
  const expectedSessionId = params.expectedGcbSessionId?.trim() || params.targetSessionId?.trim() || null;
  const knownSessionSet = new Set<string>(
    (params.knownGcbSessionIds ?? []).map((s) => s.trim()).filter(Boolean),
  );
  if (expectedSessionId) knownSessionSet.add(expectedSessionId);
  if (params.targetSessionId?.trim()) knownSessionSet.add(params.targetSessionId.trim());

  const effectiveIdx = computeEffectiveUserTurnIndex(realTurns.length, params, ctx);

  const conflictsWithExpectedRound = (turn: RealUserTurnEntry): boolean => {
    if (expectedRound === null || !expectedSessionId) return false;
    const parsed = parseGcbPromptIdentity(turn.rawText);
    return Boolean(
      parsed && parsed.sessionId === expectedSessionId && parsed.round !== expectedRound,
    );
  };

  const textMatchesTurn = (turn: RealUserTurnEntry): boolean =>
    textMatchesNormalized(turn, targetNorm);

  // Tier 1: Match by DOM messageKey (explicit stable IDs match directly; positional `idx-` keys
  // require text verification and never override negative/unmounted virtualized windows ambiguously).
  if (params.domMessageKey) {
    const isPositional = isPositionalDomMessageKey(params.domMessageKey);
    const byKey = realTurns.find((t) => {
      if (t.messageKey !== params.domMessageKey) return false;
      if (conflictsWithExpectedRound(t)) return false;
      if (!isPositional) return true;
      if (!textMatchesTurn(t)) return false;
      if ((effectiveIdx < 0 || ctx.tailUnmounted) && !params.isUniqueOriginalText) return false;
      return true;
    });
    if (byKey) return byKey;
  }

  // Tier 2: Match by embedded GCB identity (`session` + `round`) + text.
  if (expectedRound !== null) {
    const exactSessionMatches: number[] = [];
    const knownSessionMatches: number[] = [];
    realTurns.forEach((t, idx) => {
      const parsed = parseGcbPromptIdentity(t.rawText);
      if (!parsed || parsed.round !== expectedRound) return;
      if (!textMatchesTurn(t)) return;
      if (!expectedSessionId || parsed.sessionId === expectedSessionId) {
        exactSessionMatches.push(idx);
      } else if (knownSessionSet.has(parsed.sessionId)) {
        knownSessionMatches.push(idx);
      }
    });
    const clampedPref = Math.max(0, Math.min(realTurns.length - 1, effectiveIdx));
    if (exactSessionMatches.length > 0) {
      return pickNearestByIndex(realTurns, exactSessionMatches, clampedPref);
    }
    if (knownSessionMatches.length > 0) {
      return pickNearestByIndex(realTurns, knownSessionMatches, clampedPref);
    }
  }

  // Tier 3: Unique prompt text across the whole conversation (safe even inside sliding-window
  // virtualizers or negative shifted indices, as long as it doesn't conflict with expected round).
  if (params.isUniqueOriginalText && targetNorm) {
    const uniqueExactIndices: number[] = [];
    realTurns.forEach((t, idx) => {
      if (!conflictsWithExpectedRound(t) && normalizeCompare(t.cleanPrompt) === targetNorm) {
        uniqueExactIndices.push(idx);
      }
    });
    if (uniqueExactIndices.length === 1) {
      return realTurns[uniqueExactIndices[0]!];
    }
    if (targetNorm.length >= 6) {
      const uniqueSubIndices: number[] = [];
      realTurns.forEach((t, idx) => {
        if (!conflictsWithExpectedRound(t) && textMatchesTurn(t)) {
          uniqueSubIndices.push(idx);
        }
      });
      if (uniqueSubIndices.length === 1) {
        return realTurns[uniqueSubIndices[0]!];
      }
    }
  }

  // Tier 4: Neighbor-anchored text match for repeated prompts (e.g. "继续") inside virtualized
  // windows where index arithmetic alone cannot pinpoint the exact occurrence.
  if ((effectiveIdx < 0 || ctx.tailUnmounted) && targetNorm) {
    const prevNorm = params.prevUserText ? normalizeCompare(params.prevUserText) : '';
    const nextNorm = params.nextUserText ? normalizeCompare(params.nextUserText) : '';
    if (prevNorm || nextNorm) {
      const neighborMatches: number[] = [];
      realTurns.forEach((t, idx) => {
        if (conflictsWithExpectedRound(t) || !textMatchesTurn(t)) return;
        const prevOk = Boolean(
          prevNorm && idx > 0 && textMatchesNormalized(realTurns[idx - 1]!, prevNorm),
        );
        const nextOk = Boolean(
          nextNorm &&
            idx + 1 < realTurns.length &&
            textMatchesNormalized(realTurns[idx + 1]!, nextNorm),
        );
        if (prevOk || nextOk) {
          neighborMatches.push(idx);
        }
      });
      if (neighborMatches.length === 1) {
        return realTurns[neighborMatches[0]!];
      }
    }
  }

  // Negative effective index or unmounted tail without a high-confidence identity match:
  // never clamp to index 0 or overwrite an unrelated visible duplicate turn (e.g. "继续").
  if (effectiveIdx < 0 || ctx.tailUnmounted) {
    return undefined;
  }

  const hasValidIdx = effectiveIdx >= 0 && effectiveIdx < realTurns.length;
  const preferredIdx = hasValidIdx
    ? effectiveIdx
    : Math.max(0, Math.min(realTurns.length - 1, effectiveIdx));

  if (hasValidIdx && targetNorm) {
    const atIdx = realTurns[effectiveIdx]!;
    if (!conflictsWithExpectedRound(atIdx) && textMatchesTurn(atIdx)) {
      return atIdx;
    }
  }

  if (targetNorm) {
    const exactIndices: number[] = [];
    realTurns.forEach((t, idx) => {
      if (!conflictsWithExpectedRound(t) && normalizeCompare(t.cleanPrompt) === targetNorm) {
        exactIndices.push(idx);
      }
    });
    const exactMatch = pickNearestByIndex(realTurns, exactIndices, preferredIdx);
    if (exactMatch) return exactMatch;

    if (targetNorm.length >= 4) {
      const subIndices: number[] = [];
      realTurns.forEach((t, idx) => {
        if (!conflictsWithExpectedRound(t) && textMatchesTurn(t)) {
          subIndices.push(idx);
        }
      });
      const subMatch = pickNearestByIndex(realTurns, subIndices, preferredIdx);
      if (subMatch) return subMatch;
    }
  }

  return hasValidIdx && !conflictsWithExpectedRound(realTurns[effectiveIdx]!)
    ? realTurns[effectiveIdx]
    : undefined;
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
  return getPlatformDomDriver(platform).isGenerating(doc);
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
  const desc = getPlatformDescriptor(platform);
  const driver = getPlatformDomDriver(platform);
  let convKey = 'conv:new';
  try {
    const url = new URL(locationHref, desc.origin);
    convKey = desc.deriveConversationKey(url.pathname, url.search);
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

  const getKey = (el: HTMLElement, idx: number): string => driver.computeTurnKey(el, 'a', idx);

  const getText = (el: HTMLElement): string =>
    driver.turnEditor.extractAssistantText
      ? driver.turnEditor.extractAssistantText(el)
      : extractAssistantText(el);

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
  options?: EditUserTurnInPageOptions,
): Promise<EditUserTurnResult> {
  const desc = getPlatformDescriptor(platform);
  const driver = getPlatformDomDriver(platform);
  let parsedTurns = driver.collectTurns(doc);
  let realTurns = findRealUserTurns(doc, platform);
  const initialRealTurnCount = realTurns.length;
  let matchCtx: MatchTurnContext = { initialRealTurnCount, tailUnmounted: false };

  let matched = matchTargetUserTurn(realTurns, params, matchCtx);
  let scrollContainer = findConversationScrollContainer(doc, platform);

  // If the target turn is not currently mounted/matched (e.g. scroll virtualization or Gemini's
  // lazy-loading `<infinite-scroller>`), automatically scroll the left page to load & locate it
  // instead of asking the user to manually scroll.
  if (
    !matched &&
    (parsedTurns.userEls.length > 0 || parsedTurns.assistantEls.length > 0 || scrollContainer !== null)
  ) {
    const initialEffectiveIdx = computeEffectiveUserTurnIndex(realTurns.length, params, matchCtx);
    const scrollRes = await autoScrollToLocateTurn<RealUserTurnEntry>(doc, platform, {
      ...(options?.autoScroll ?? {}),
      expectedGcbRound: params.expectedGcbRound,
      expectedGcbSessionId: params.expectedGcbSessionId ?? params.targetSessionId,
      knownGcbSessionIds: params.knownGcbSessionIds,
      initialEffectiveUserTurnIndex: initialEffectiveIdx,
      absoluteUserTurnIndex: params.absoluteUserTurnIndex,
      totalSentUserTurns: params.totalSentUserTurns,
      extractRoundIdentity: parseGcbPromptIdentity,
      tryMatch: (scrollState) => {
        matchCtx = {
          initialRealTurnCount,
          tailUnmounted: scrollState.tailUnmounted,
        };
        const curTurns = findRealUserTurns(doc, platform);
        return matchTargetUserTurn(curTurns, params, matchCtx);
      },
    });
    if (scrollRes.scrollContainer) {
      scrollContainer = scrollRes.scrollContainer;
    }
    matched = scrollRes.matched;
    parsedTurns = driver.collectTurns(doc);
    realTurns = findRealUserTurns(doc, platform);
  }

  if (!matched) {
    if (realTurns.length === 0) {
      return {
        method: 'not-found',
        reason:
          parsedTurns.userEls.length > 0 || parsedTurns.assistantEls.length > 0
            ? '已自动滚动查找，仍未在左侧页面找到该历史消息（长对话可能被滚动折叠或尚未加载完成）'
            : '左侧页面当前没有已发送的历史用户消息',
      };
    }
    return {
      method: 'not-found',
      reason: '已自动滚动查找，仍未在左侧页面匹配到目标用户消息（可能因页面历史尚未完全加载或会话已变更）',
    };
  }

  // Always bring the matched turn squarely into view (and clear `content-visibility: auto`
  // offscreen compaction) so hover toolbars / edit buttons render and the user sees it on the left.
  await revealTurnForEditing(
    matched.el,
    driver.findOuterTurnContainer(matched.el),
    scrollContainer,
  );
  if (!matched.el.isConnected) {
    const refreshedTurns = findRealUserTurns(doc, platform);
    const rematched = matchTargetUserTurn(refreshedTurns, params, matchCtx);
    if (rematched) {
      matched = rematched;
    }
  }
  parsedTurns = driver.collectTurns(doc);

  const turnEl = matched.el;
  const closestTurnScope = turnEl.closest(TURN_SCOPE_SELECTOR) as HTMLElement | null;
  const allRawTurnEls = [...parsedTurns.userEls, ...parsedTurns.assistantEls];
  const containsOtherUserTurn = (container: HTMLElement | null): boolean => {
    if (!container) return true;
    return allRawTurnEls.some((el) => el !== turnEl && container.contains(el));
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
    `${desc.origin}/`;

  const baseline = computePreEditBaseline(doc, platform, turnEl, resolvedHref);

  // If the inline editor for this turn is already open, reuse it directly.
  let editor = findInlineEditor(doc, turnEl, searchScope);

  if (!editor) {
    const innerContent = turnEl.querySelector<HTMLElement>(
      '.user-query-container, user-query-content, .query-content, .user-prompt-container',
    );
    dispatchHoverReveal([turnEl, innerContent, searchScope]);

    let editBtn: HTMLButtonElement | null = null;
    const btnDeadline = Date.now() + 260;
    while (Date.now() <= btnDeadline) {
      editBtn = findEditButtonInScope(turnEl) ?? findEditButtonInScope(searchScope);
      if (editBtn) break;
      await sleep(30);
    }
    if (!editBtn) {
      return {
        method: 'not-found',
        reason: driver.turnEditor.missingEditButtonReason,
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

  const updateScopes: Array<ParentNode | null> = [
    editorContainer,
    turnEl.isConnected ? turnEl : null,
    searchScope.isConnected ? searchScope : null,
  ];
  const inlineMediaScopes: Array<HTMLElement | null> = [
    editorContainer,
    turnEl.isConnected ? turnEl : null,
  ];

  // Handle inline image edits strictly scoped to the turn editor (never leaking into the main composer).
  if (params.imagesModified) {
    const removedNames = params.removedImageNames ?? [];
    const addedImages = params.addedImages ?? [];

    if (removedNames.length > 0) {
      const removedCount = await tryRemoveInlineEditorImages(inlineMediaScopes, removedNames);
      if (removedCount === 0 && addedImages.length === 0) {
        cancelInlineEdit(editor, updateScopes);
        return {
          method: 'not-found',
          imagesUnsupportedInInlineEditor: true,
          reason: driver.turnEditor.removeImageUnsupportedReason,
        };
      }
    }

    if (addedImages.length > 0) {
      const attachRes = await tryAttachImagesToInlineEditor(editor, inlineMediaScopes, addedImages);
      if (!attachRes.accepted) {
        cancelInlineEdit(editor, updateScopes);
        return {
          method: 'not-found',
          imagesUnsupportedInInlineEditor: true,
          reason: driver.turnEditor.addImageUnsupportedReason,
        };
      }
    }
  }

  const currentVal =
    editor instanceof HTMLTextAreaElement || editor instanceof HTMLInputElement
      ? editor.value
      : (editor.textContent ?? '');
  let updatedVal = buildUpdatedPromptText(currentVal, params.originalText, params.newText, {
    targetSessionId: params.targetSessionId,
    targetRound: params.targetRound,
    targetRequestId: params.targetRequestId,
    hydratedMentionContext: params.hydratedMentionContext,
  });

  populateComposer(doc, editor, updatedVal);
  editor.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true }));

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

  // If the user switched model (or modified inline images) without changing text and the host page
  // kept Update disabled, bump an internal `[本轮标识] ... | rerun=N` tag so the form enables cleanly.
  if (
    !updateBtn &&
    sawDisabledUpdate &&
    (params.modelChanged || params.imagesModified) &&
    normalizeCompare(updatedVal) === normalizeCompare(currentVal)
  ) {
    const bumped = bumpGcbRerunTag(updatedVal);
    if (bumped && bumped !== updatedVal) {
      updatedVal = bumped;
      populateComposer(doc, editor, updatedVal);
      editor.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true }));
      const retryDeadline = Date.now() + 360;
      while (Date.now() <= retryDeadline) {
        const found = findUpdateButton(updateScopes);
        if (found.enabled) {
          updateBtn = found.enabled;
          break;
        }
        await sleep(35);
      }
    }
  }

  if (!updateBtn) {
    cancelInlineEdit(editor, updateScopes);
    if (sawDisabledUpdate && normalizeCompare(updatedVal) === normalizeCompare(currentVal)) {
      return {
        method: 'not-found',
        reason: params.modelChanged
          ? '提示词内容未修改，左侧页面的「更新」按钮处于禁用状态；切换模型后请微调内容再重新执行'
          : '提示词内容未修改，左侧页面的「更新」按钮处于禁用状态；请修改内容后再重新执行',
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

  // Platforms like AI Studio separate "Stop editing" (save) from "Rerun this turn".
  if (driver.turnEditor.requiresSeparateRerunClick && STOP_EDITING_LABEL_RE.test(clickedLabel)) {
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
