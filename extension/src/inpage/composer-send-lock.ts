import { isInsideGcbUi } from '../adapter/common/dom';

const HOST_SEND_LOCK_STYLE_ID = 'gcb-host-composer-send-lock-style';
const HOST_SEND_LOCK_ATTR = 'data-gcb-send-locked';

const HOST_COMPOSER_INPUT_FALLBACK_SELECTORS = [
  'rich-textarea [contenteditable="true"][role="textbox"]',
  'rich-textarea .ql-editor[contenteditable="true"]',
  'rich-textarea [contenteditable="true"]',
  '[data-testid="prompt-input"][contenteditable="true"]',
  '#prompt-textarea',
  'ms-prompt-box textarea',
  'div[contenteditable="true"][role="textbox"]',
] as const;

const HOST_COMPOSER_CONTAINER_SELECTORS = [
  'input-area-v2',
  '.input-area-container',
  'input-container',
  '.text-input-field',
  'ms-prompt-box',
  'chat-input',
  '.gemini-composer',
  '[data-testid="composer-background"]',
  '#composer-background',
  'rich-textarea',
] as const;

const POINTER_LOCK_EVENTS = [
  'pointerdown',
  'pointerup',
  'mousedown',
  'mouseup',
  'click',
  'dblclick',
  'auxclick',
  'contextmenu',
  'touchstart',
  'touchend',
] as const;

const INPUT_LOCK_EVENTS = [
  'keydown',
  'keypress',
  'keyup',
  'beforeinput',
  'compositionstart',
  'compositionupdate',
  'compositionend',
  'paste',
  'cut',
  'drop',
  'dragover',
] as const;

export interface HostComposerSendLockOptions {
  /** Optional platform-specific composer input locator (avoids importing adapter registry here). */
  findComposer?: (doc: Document) => HTMLElement | null;
  /** Override trusted-event detection (defaults to `event.isTrusted`; useful in unit tests). */
  isTrustedEvent?: (event: Event) => boolean;
}

interface DocumentLockEntry {
  count: number;
  programmaticWriteDepth: number;
  findComposer: ((doc: Document) => HTMLElement | null) | undefined;
  lockedContainer: HTMLElement | null;
  lockedInput: HTMLElement | null;
  isTrustedEvent: (event: Event) => boolean;
  onPointerEvent: (event: Event) => void;
  onInputEvent: (event: Event) => void;
}

const activeLocksByDoc = new WeakMap<Document, DocumentLockEntry>();

function isSafeContainer(el: HTMLElement | null, doc: Document): el is HTMLElement {
  if (!el || !el.isConnected) return false;
  if (el === doc.body || el === doc.documentElement) return false;
  if (el.tagName === 'MAIN' || el.getAttribute('role') === 'main') return false;
  if (isInsideGcbUi(el)) return false;
  return true;
}

function resolveComposerElements(
  doc: Document,
  findComposer?: (doc: Document) => HTMLElement | null,
): { input: HTMLElement | null; container: HTMLElement | null } {
  let input: HTMLElement | null = null;
  if (findComposer) {
    try {
      input = findComposer(doc);
    } catch {
      input = null;
    }
  }
  if (!input) {
    for (const sel of HOST_COMPOSER_INPUT_FALLBACK_SELECTORS) {
      const candidate = doc.querySelector<HTMLElement>(sel);
      if (candidate && !isInsideGcbUi(candidate)) {
        input = candidate;
        break;
      }
    }
  }

  let container: HTMLElement | null = null;
  if (input) {
    for (const sel of HOST_COMPOSER_CONTAINER_SELECTORS) {
      const candidate = input.closest<HTMLElement>(sel);
      if (isSafeContainer(candidate, doc)) {
        container = candidate;
        break;
      }
    }
    if (!container) {
      const form = input.closest<HTMLElement>('form');
      if (isSafeContainer(form, doc)) {
        container = form;
      }
    }
    if (!container && isSafeContainer(input.parentElement, doc)) {
      container = input.parentElement;
    }
    if (!container && isSafeContainer(input, doc)) {
      container = input;
    }
  } else {
    for (const sel of HOST_COMPOSER_CONTAINER_SELECTORS) {
      const candidate = doc.querySelector<HTMLElement>(sel);
      if (isSafeContainer(candidate, doc)) {
        container = candidate;
        break;
      }
    }
  }

  return { input, container };
}

function resolveEventTargetElement(target: EventTarget | null): Element | null {
  if (!target || typeof (target as Node).nodeType !== 'number') return null;
  const node = target as Node;
  if (node.nodeType === 1) return node as Element;
  return node.parentElement;
}

function isEditableHostElement(el: Element | null): boolean {
  if (!el || isInsideGcbUi(el)) return false;
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
    return el.type !== 'hidden' && el.type !== 'button' && el.type !== 'submit';
  }
  if (el instanceof HTMLElement && el.isContentEditable) return true;
  if (el.closest('[contenteditable="true"], [role="textbox"]')) return true;
  return false;
}

function targetMatchesLockedComposer(
  doc: Document,
  entry: DocumentLockEntry,
  event: Event,
): boolean {
  const checkNode = (node: EventTarget | null): boolean => {
    const el = resolveEventTargetElement(node);
    if (!el || isInsideGcbUi(el)) return false;
    if (entry.lockedContainer?.isConnected && entry.lockedContainer.contains(el)) {
      return true;
    }
    if (entry.lockedInput?.isConnected && entry.lockedInput.contains(el)) {
      return true;
    }
    if (el.closest(`[${HOST_SEND_LOCK_ATTR}="1"]`)) {
      return true;
    }
    const live = resolveComposerElements(doc, entry.findComposer);
    if (live.container && live.container.contains(el)) {
      return true;
    }
    if (live.input && live.input.contains(el)) {
      return true;
    }
    return false;
  };

  if (checkNode(event.target)) return true;
  if (typeof event.composedPath === 'function') {
    for (const part of event.composedPath()) {
      if (checkNode(part)) return true;
    }
  }
  return false;
}

function ensureSendLockStyle(doc: Document): void {
  if (doc.getElementById(HOST_SEND_LOCK_STYLE_ID)) return;
  const style = doc.createElement('style');
  style.id = HOST_SEND_LOCK_STYLE_ID;
  style.setAttribute('data-gcb-ui', 'true');
  // Intentionally avoid `pointer-events: none`, `disabled`, `inert`, or `user-select: none` here:
  // `isButtonInteractable()` checks `getComputedStyle(btn).pointerEvents !== 'none'`,
  // and `execCommand('insertText')` / rich-text editors (Quill, Lexical, ProseMirror) require the
  // composer element to stay programmatically focusable and selectable.
  // Real user interactions (`isTrusted`) are blocked via capture-phase listeners instead.
  style.textContent = [
    `[${HOST_SEND_LOCK_ATTR}="1"], [${HOST_SEND_LOCK_ATTR}="1"] * {`,
    '  cursor: not-allowed !important;',
    '  caret-color: transparent !important;',
    '}',
    `[${HOST_SEND_LOCK_ATTR}="1"] {`,
    '  opacity: 0.72 !important;',
    '  transition: opacity 0.12s ease !important;',
    '}',
  ].join('\n');
  (doc.head ?? doc.documentElement)?.appendChild(style);
}

function applyLockAttributes(entry: DocumentLockEntry, doc: Document): void {
  const { input, container } = resolveComposerElements(doc, entry.findComposer);
  if (entry.lockedContainer && entry.lockedContainer !== container) {
    entry.lockedContainer.removeAttribute(HOST_SEND_LOCK_ATTR);
  }
  if (entry.lockedInput && entry.lockedInput !== input && entry.lockedInput !== container) {
    entry.lockedInput.removeAttribute(HOST_SEND_LOCK_ATTR);
  }
  entry.lockedContainer = container;
  entry.lockedInput = input;
  if (container) {
    container.setAttribute(HOST_SEND_LOCK_ATTR, '1');
  } else if (input) {
    input.setAttribute(HOST_SEND_LOCK_ATTR, '1');
  }
}

function clearLockAttributes(entry: DocumentLockEntry, doc: Document): void {
  entry.lockedContainer?.removeAttribute(HOST_SEND_LOCK_ATTR);
  entry.lockedInput?.removeAttribute(HOST_SEND_LOCK_ATTR);
  for (const marked of Array.from(doc.querySelectorAll(`[${HOST_SEND_LOCK_ATTR}="1"]`))) {
    marked.removeAttribute(HOST_SEND_LOCK_ATTR);
  }
  doc.getElementById(HOST_SEND_LOCK_STYLE_ID)?.remove();
}

export function isHostComposerSendLocked(doc: Document): boolean {
  return (activeLocksByDoc.get(doc)?.count ?? 0) > 0;
}

export function isEventInsideLockedHostComposer(doc: Document, event: Event): boolean {
  const entry = activeLocksByDoc.get(doc);
  if (!entry || entry.count <= 0) return false;
  return targetMatchesLockedComposer(doc, entry, event);
}

/**
 * Runs a synchronous programmatic composer mutation (e.g. `document.execCommand('insertText')` or
 * `document.execCommand('delete')`) while temporarily allowing browser-generated trusted input
 * events (`beforeinput` / `input`) to reach the host editor (Angular/Quill, React, ProseMirror).
 */
export function runAllowingProgrammaticComposerWrite<T>(doc: Document, fn: () => T): T {
  const entry = activeLocksByDoc.get(doc);
  if (!entry) {
    return fn();
  }
  entry.programmaticWriteDepth += 1;
  try {
    return fn();
  } finally {
    entry.programmaticWriteDepth = Math.max(0, entry.programmaticWriteDepth - 1);
  }
}

/**
 * Temporarily locks user interaction (typing, mouse clicks, touch, paste, drop) on the left-side
 * host platform composer while GCB programmatically fills and submits an outbound message.
 * Synthetic/programmatic events (`isTrusted === false`) remain completely unaffected.
 */
export function acquireHostComposerSendLock(
  doc: Document,
  opts: HostComposerSendLockOptions = {},
): () => void {
  const existing = activeLocksByDoc.get(doc);
  if (existing) {
    existing.count += 1;
    if (opts.findComposer) {
      existing.findComposer = opts.findComposer;
    }
    applyLockAttributes(existing, doc);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      releaseHostComposerSendLock(doc);
    };
  }

  const isTrustedEvent = opts.isTrustedEvent ?? ((event: Event) => event.isTrusted);

  const entry: DocumentLockEntry = {
    count: 1,
    programmaticWriteDepth: 0,
    findComposer: opts.findComposer,
    lockedContainer: null,
    lockedInput: null,
    isTrustedEvent,
    onPointerEvent: (event: Event) => {
      if (!entry.isTrustedEvent(event)) return;
      if (!targetMatchesLockedComposer(doc, entry, event)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    },
    onInputEvent: (event: Event) => {
      if (entry.programmaticWriteDepth > 0) return;
      if (!entry.isTrustedEvent(event)) return;
      const targetEl = resolveEventTargetElement(event.target);
      if (isInsideGcbUi(targetEl)) return;
      if (
        targetMatchesLockedComposer(doc, entry, event) ||
        isEditableHostElement(targetEl) ||
        (doc.activeElement instanceof Element &&
          !isInsideGcbUi(doc.activeElement) &&
          isEditableHostElement(doc.activeElement))
      ) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    },
  };

  activeLocksByDoc.set(doc, entry);
  ensureSendLockStyle(doc);
  applyLockAttributes(entry, doc);

  for (const type of POINTER_LOCK_EVENTS) {
    doc.addEventListener(type, entry.onPointerEvent, true);
  }
  for (const type of INPUT_LOCK_EVENTS) {
    doc.addEventListener(type, entry.onInputEvent, true);
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    releaseHostComposerSendLock(doc);
  };
}

function releaseHostComposerSendLock(doc: Document): void {
  const entry = activeLocksByDoc.get(doc);
  if (!entry) return;
  entry.count = Math.max(0, entry.count - 1);
  if (entry.count > 0) return;

  activeLocksByDoc.delete(doc);
  for (const type of POINTER_LOCK_EVENTS) {
    doc.removeEventListener(type, entry.onPointerEvent, true);
  }
  for (const type of INPUT_LOCK_EVENTS) {
    doc.removeEventListener(type, entry.onInputEvent, true);
  }
  clearLockAttributes(entry, doc);
}
