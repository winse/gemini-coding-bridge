import { classifyDomUserTurn } from '../storage/history-sync';
import { WebModelPlatform } from '../storage/preferences';
import { AISTUDIO_SELECTORS } from './aistudio';
import { extractUserTurnBlockText } from './reader';
import { GEMINI_SELECTORS, isInsideGcbUi, queryAllOrdered } from './selectors';

export interface EditUserTurnParams {
  originalText: string;
  newText: string;
  userTurnIndex: number;
}

export interface EditUserTurnResult {
  method: 'native-edit' | 'not-found';
}

const EDIT_BUTTON_SELECTORS = [
  'button[aria-label*="Edit" i]',
  'button[aria-label*="编辑"]',
  'button[aria-label*="修改"]',
  'button[data-test-id*="edit" i]',
  'button[mattooltip*="Edit" i]',
  'button[mattooltip*="编辑"]',
  'button.edit-button',
];

const UPDATE_BUTTON_SELECTORS = [
  'button[aria-label*="Update" i]',
  'button[aria-label*="更新"]',
  'button[aria-label*="Save" i]',
  'button[aria-label*="保存"]',
  'button[aria-label*="Send" i]',
  'button[aria-label*="发送"]',
  'button[data-test-id*="update" i]',
  'button[data-test-id*="save" i]',
  'button[data-test-id*="submit" i]',
  'button.update-button',
  'button[type="submit"]',
];

const UPDATE_BUTTON_TEXT_RE =
  /^(?:update|save|send|submit|rerun|confirm|更新|保存|发送|提交|确认|重新发送|重新执行)$/i;

function normalizeCompare(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function findRealUserTurns(doc: Document, platform: WebModelPlatform): Array<{
  el: HTMLElement;
  cleanPrompt: string;
  rawText: string;
}> {
  let rawEls: HTMLElement[] = [];
  if (platform === 'aistudio') {
    rawEls = Array.from(doc.querySelectorAll<HTMLElement>(AISTUDIO_SELECTORS.turnContainers.join(', ')))
      .filter((el) => {
        if (isInsideGcbUi(el)) return false;
        const role = (el.getAttribute('data-turn-role') || el.getAttribute('data-gcb-role') || '').toLowerCase();
        if (role === 'user' || role === 'user-message') return true;
        return Boolean(el.querySelector('.chat-turn-container.user, .user-prompt-container'));
      });
  } else {
    rawEls = queryAllOrdered(doc, GEMINI_SELECTORS.userMessages);
  }

  const results: Array<{ el: HTMLElement; cleanPrompt: string; rawText: string }> = [];
  for (const el of rawEls) {
    const rawText = extractUserTurnBlockText(el);
    const classified = classifyDomUserTurn(rawText);
    if (classified.isInternalGcbEnvelope) continue;
    const cleanPrompt = (classified.extractedUserPrompt ?? rawText).trim();
    if (!cleanPrompt) continue;
    results.push({ el, cleanPrompt, rawText });
  }
  return results;
}

function findEditButtonInScope(scope: HTMLElement): HTMLButtonElement | null {
  for (const sel of EDIT_BUTTON_SELECTORS) {
    const btn = scope.querySelector<HTMLButtonElement>(sel);
    if (btn && !isInsideGcbUi(btn) && !btn.disabled) {
      return btn;
    }
  }
  const allBtns = Array.from(scope.querySelectorAll<HTMLButtonElement>('button'));
  for (const btn of allBtns) {
    if (isInsideGcbUi(btn) || btn.disabled) continue;
    const iconText = Array.from(btn.querySelectorAll('mat-icon'))
      .map((i) => `${i.getAttribute('fonticon') ?? ''} ${i.textContent ?? ''}`.toLowerCase())
      .join(' ');
    if (/\b(?:edit|mode_edit|border_color|drive_file_rename_outline)\b/.test(iconText)) {
      return btn;
    }
  }
  return null;
}

function findInlineEditor(scope: HTMLElement): HTMLTextAreaElement | HTMLElement | null {
  const ta = scope.querySelector<HTMLTextAreaElement>('textarea:not([disabled])');
  if (ta && !isInsideGcbUi(ta)) return ta;
  const ce = scope.querySelector<HTMLElement>('[contenteditable="true"]');
  if (ce && !isInsideGcbUi(ce)) return ce;
  return null;
}

function findUpdateButton(scope: HTMLElement): HTMLButtonElement | null {
  for (const sel of UPDATE_BUTTON_SELECTORS) {
    const btn = scope.querySelector<HTMLButtonElement>(sel);
    if (btn && !isInsideGcbUi(btn) && !btn.disabled && btn.getAttribute('aria-disabled') !== 'true') {
      return btn;
    }
  }
  const allBtns = Array.from(scope.querySelectorAll<HTMLButtonElement>('button'));
  for (const btn of allBtns) {
    if (isInsideGcbUi(btn) || btn.disabled || btn.getAttribute('aria-disabled') === 'true') continue;
    const label = (btn.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (UPDATE_BUTTON_TEXT_RE.test(label)) {
      return btn;
    }
  }
  return null;
}

function buildUpdatedPromptText(
  existingEditorText: string,
  originalText: string,
  newText: string,
): string {
  const trimmedOrig = originalText.trim();
  if (trimmedOrig && existingEditorText.includes(trimmedOrig)) {
    return existingEditorText.replace(trimmedOrig, newText);
  }
  // If existing text has a GCB wrapper header (e.g. 【用户任务】 or [用户追问 · ...])
  const taskMarker = '【用户任务】';
  const taskIdx = existingEditorText.indexOf(taskMarker);
  if (taskIdx !== -1) {
    return `${existingEditorText.slice(0, taskIdx + taskMarker.length)}\n${newText}`;
  }
  if (existingEditorText.startsWith('[用户追问 ·')) {
    const closeIdx = existingEditorText.indexOf(']');
    if (closeIdx !== -1) {
      return `${existingEditorText.slice(0, closeIdx + 1)}\n${newText}`;
    }
  }
  return newText;
}

function writeEditorValue(editor: HTMLTextAreaElement | HTMLElement, value: string): void {
  editor.focus();
  if (editor instanceof HTMLTextAreaElement) {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
    if (setter) {
      setter.call(editor, value);
    } else {
      editor.value = value;
    }
    editor.dispatchEvent(new Event('input', { bubbles: true }));
    editor.dispatchEvent(new Event('change', { bubbles: true }));
    return;
  }
  editor.textContent = value;
  editor.dispatchEvent(
    new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }),
  );
  editor.dispatchEvent(new Event('change', { bubbles: true }));
}

export async function editUserTurnInPage(
  doc: Document,
  platform: WebModelPlatform,
  params: EditUserTurnParams,
): Promise<EditUserTurnResult> {
  const realTurns = findRealUserTurns(doc, platform);
  if (realTurns.length === 0) {
    return { method: 'not-found' };
  }

  const targetNorm = normalizeCompare(params.originalText);
  const matched =
    realTurns.find((t) => normalizeCompare(t.cleanPrompt) === targetNorm) ??
    realTurns.find(
      (t) =>
        targetNorm.length >= 4 &&
        (normalizeCompare(t.cleanPrompt).includes(targetNorm) ||
          normalizeCompare(t.rawText).includes(targetNorm)),
    ) ??
    (params.userTurnIndex >= 0 && params.userTurnIndex < realTurns.length
      ? realTurns[params.userTurnIndex]
      : undefined);

  if (!matched) {
    return { method: 'not-found' };
  }

  const turnEl = matched.el;
  const searchScope =
    (turnEl.closest('div.conversation-container, .turn-container, ms-chat-turn') as HTMLElement | null) ??
    turnEl.parentElement ??
    turnEl;

  // Reveal hover-only edit controls
  turnEl.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
  turnEl.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
  await sleep(40);

  const editBtn = findEditButtonInScope(turnEl) ?? findEditButtonInScope(searchScope);
  if (!editBtn) {
    return { method: 'not-found' };
  }

  editBtn.click();

  // Wait up to 600ms for inline editor to mount
  let editor: HTMLTextAreaElement | HTMLElement | null = null;
  const deadline = Date.now() + 600;
  while (Date.now() <= deadline) {
    editor = findInlineEditor(turnEl) ?? findInlineEditor(searchScope);
    if (editor) break;
    await sleep(35);
  }
  if (!editor) {
    return { method: 'not-found' };
  }

  const currentVal =
    editor instanceof HTMLTextAreaElement ? editor.value : (editor.textContent ?? '');
  const updatedVal = buildUpdatedPromptText(currentVal, params.originalText, params.newText);
  writeEditorValue(editor, updatedVal);
  await sleep(60);

  const updateBtn = findUpdateButton(turnEl) ?? findUpdateButton(searchScope);
  if (!updateBtn) {
    return { method: 'not-found' };
  }
  updateBtn.click();
  await sleep(120);

  return { method: 'native-edit' };
}
