import {
  autoResizeTextarea,
  INLINE_EDIT_TEXTAREA_MAX_HEIGHT_PX,
  INLINE_EDIT_TEXTAREA_MIN_HEIGHT_PX,
} from './textarea-autosize';

export interface RerunFromMessageParams {
  originalText: string;
  newText: string;
  userTurnIndex: number;
  messageId?: string;
  domMessageKey?: string;
}

export interface WorkbenchMessageEditorController {
  rerunFromMessage(params: RerunFromMessageParams): Promise<void>;
}

export interface WorkbenchMessageEditorHandle {
  dispose(): void;
}

function createPencilIconSvg(doc: Document): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = doc.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '13');
  svg.setAttribute('height', '13');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');

  const path1 = doc.createElementNS(ns, 'path');
  path1.setAttribute('d', 'M12 20h9');
  const path2 = doc.createElementNS(ns, 'path');
  path2.setAttribute('d', 'M16.5 3.5a2.121 2.121 0 1 1 3 3L7 19l-4 1 1-4 12.5-12.5z');

  svg.append(path1, path2);
  return svg;
}

/**
 * Mounts an inline "Edit & Re-execute from here" pencil button at the bottom-right
 * (`.wb-msg-actions.user`) of every historical user message bubble in the Workbench.
 */
export function mountWorkbenchMessageEditor(
  root: HTMLElement,
  controller: WorkbenchMessageEditorController,
  doc: Document = document,
): WorkbenchMessageEditorHandle {
  let editingTurnIndex: number | null = null;
  let editingMessageId: string | null = null;
  let editingOriginalText = '';
  let editingDraft = '';
  let editingError: string | null = null;
  let editingSelStart: number | null = null;
  let editingSelEnd: number | null = null;
  let submitting = false;

  function getRealUserMsgWraps(): HTMLElement[] {
    return Array.from(root.querySelectorAll<HTMLElement>('.wb-msg.wb-msg-user')).filter((el) =>
      Boolean(el.querySelector('.wb-msg-actions.user') && el.querySelector('.wb-user-bubble')),
    );
  }

  function extractBubbleText(msgWrap: HTMLElement): string {
    const raw = msgWrap.dataset.rawUserText;
    if (typeof raw === 'string' && raw.trim().length > 0) {
      return raw.trim();
    }
    const contentEls = Array.from(msgWrap.querySelectorAll<HTMLElement>('.wb-user-bubble-content'));
    if (contentEls.length > 0) {
      return contentEls
        .map((el) => (el.textContent ?? '').trim())
        .filter(Boolean)
        .join('\n\n')
        .trim();
    }
    const bubble = msgWrap.querySelector<HTMLElement>('.wb-user-bubble');
    return (bubble?.textContent ?? '').trim();
  }

  function isSameEditingTarget(msgWrap: HTMLElement, turnIndex: number): boolean {
    if (editingTurnIndex === null && editingMessageId === null) return false;
    const msgId = msgWrap.dataset.msgId;
    if (editingMessageId && msgId) {
      return editingMessageId === msgId;
    }
    return editingTurnIndex === turnIndex;
  }

  function clearEditorDomOnly(): void {
    for (const box of Array.from(root.querySelectorAll('.wb-inline-edit-box'))) {
      box.remove();
    }
    for (const hiddenBubble of Array.from(
      root.querySelectorAll<HTMLElement>('.wb-user-bubble[data-gcb-editing="1"]'),
    )) {
      hiddenBubble.removeAttribute('data-gcb-editing');
      hiddenBubble.hidden = false;
    }
  }

  function closeInlineEditor(): void {
    editingTurnIndex = null;
    editingMessageId = null;
    editingOriginalText = '';
    editingDraft = '';
    editingError = null;
    editingSelStart = null;
    editingSelEnd = null;
    submitting = false;
    clearEditorDomOnly();
  }

  function renderInlineEditor(
    msgWrap: HTMLElement,
    turnIndex: number,
    originalText: string,
    options?: {
      draft?: string;
      error?: string | null;
      selStart?: number | null;
      selEnd?: number | null;
    },
  ): void {
    clearEditorDomOnly();
    editingTurnIndex = turnIndex;
    editingMessageId = msgWrap.dataset.msgId || null;
    editingOriginalText = originalText;
    editingDraft = options?.draft ?? originalText;
    editingError = options?.error ?? null;

    const bubble = msgWrap.querySelector<HTMLElement>('.wb-user-bubble');
    if (bubble) {
      bubble.setAttribute('data-gcb-editing', '1');
      bubble.hidden = true;
    }

    const box = doc.createElement('div');
    box.className = 'wb-inline-edit-box';
    box.dataset.testid = 'wb-inline-edit-box';

    const textarea = doc.createElement('textarea');
    textarea.className = 'wb-inline-edit-textarea';
    textarea.dataset.testid = 'wb-inline-edit-textarea';
    textarea.value = editingDraft;
    textarea.rows = 2;

    const resizeEditorTextarea = () => {
      autoResizeTextarea(textarea, {
        minHeightPx: INLINE_EDIT_TEXTAREA_MIN_HEIGHT_PX,
        maxHeightPx: INLINE_EDIT_TEXTAREA_MAX_HEIGHT_PX,
      });
    };

    const errorEl = doc.createElement('div');
    errorEl.className = 'wb-inline-edit-error';
    errorEl.dataset.testid = 'wb-inline-edit-error';
    errorEl.setAttribute('role', 'alert');
    if (editingError) {
      errorEl.textContent = editingError;
      errorEl.hidden = false;
    } else {
      errorEl.hidden = true;
    }

    const syncSelection = () => {
      editingSelStart = textarea.selectionStart;
      editingSelEnd = textarea.selectionEnd;
    };

    textarea.addEventListener('input', () => {
      editingDraft = textarea.value;
      syncSelection();
      resizeEditorTextarea();
      if (editingError) {
        editingError = null;
        errorEl.textContent = '';
        errorEl.hidden = true;
      }
    });
    textarea.addEventListener('keyup', syncSelection);
    textarea.addEventListener('click', syncSelection);

    const btnRow = doc.createElement('div');
    btnRow.className = 'wb-inline-edit-actions';

    const hint = doc.createElement('span');
    hint.className = 'wb-inline-edit-hint';
    hint.textContent = 'Ctrl+Enter 重新执行 · Esc 取消';

    const rightBtns = doc.createElement('div');
    rightBtns.className = 'wb-inline-edit-btns';

    const cancelBtn = doc.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'wb-btn wb-btn-ghost';
    cancelBtn.dataset.testid = 'wb-inline-edit-cancel';
    cancelBtn.textContent = '取消';
    cancelBtn.addEventListener('click', () => {
      closeInlineEditor();
    });

    const runBtn = doc.createElement('button');
    runBtn.type = 'button';
    runBtn.className = 'wb-btn wb-btn-primary';
    runBtn.dataset.testid = 'wb-inline-edit-submit';
    runBtn.textContent = '从此处重新执行 →';

    const doSubmit = async () => {
      if (submitting) return;
      const nextText = textarea.value.trim();
      if (!nextText) return;
      submitting = true;
      editingError = null;
      errorEl.textContent = '';
      errorEl.hidden = true;
      runBtn.disabled = true;
      cancelBtn.disabled = true;
      runBtn.textContent = '正在重新执行…';
      try {
        const liveWraps = getRealUserMsgWraps();
        const liveIndex = liveWraps.indexOf(msgWrap);
        const resolvedTurnIndex = liveIndex >= 0 ? liveIndex : turnIndex;
        const params: RerunFromMessageParams = {
          originalText,
          newText: nextText,
          userTurnIndex: resolvedTurnIndex,
        };
        const msgId = msgWrap.dataset.msgId;
        const domKey = msgWrap.dataset.domMessageKey;
        if (msgId) params.messageId = msgId;
        if (domKey) params.domMessageKey = domKey;

        await controller.rerunFromMessage(params);
        closeInlineEditor();
      } catch (err) {
        const errMsg =
          err instanceof Error && err.message.trim()
            ? err.message.trim()
            : '原地编辑重新执行失败，请稍后重试';
        submitting = false;
        editingError = errMsg;
        if (box.isConnected) {
          runBtn.disabled = false;
          cancelBtn.disabled = false;
          runBtn.textContent = '从此处重新执行 →';
          errorEl.textContent = errMsg;
          errorEl.hidden = false;
        } else {
          restoreInlineEditorIfDetached();
        }
      }
    };

    runBtn.addEventListener('click', () => {
      void doSubmit();
    });

    textarea.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeInlineEditor();
        return;
      }
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.isComposing) {
        e.preventDefault();
        void doSubmit();
      }
    });

    rightBtns.append(cancelBtn, runBtn);
    btnRow.append(hint, rightBtns);
    box.append(textarea, errorEl, btnRow);

    if (bubble) {
      bubble.insertAdjacentElement('afterend', box);
    } else {
      msgWrap.prepend(box);
    }
    resizeEditorTextarea();
    textarea.focus();
    const start = options?.selStart ?? textarea.value.length;
    const end = options?.selEnd ?? textarea.value.length;
    textarea.setSelectionRange(start, end);
  }

  function restoreInlineEditorIfDetached(): void {
    if (submitting) return;
    if (editingTurnIndex === null && editingMessageId === null) return;
    if (root.querySelector('.wb-inline-edit-box')) return;

    const userMsgs = getRealUserMsgWraps();
    let targetWrap: HTMLElement | undefined;
    let targetIdx = -1;

    if (editingMessageId) {
      targetIdx = userMsgs.findIndex((w) => w.dataset.msgId === editingMessageId);
      if (targetIdx >= 0) targetWrap = userMsgs[targetIdx];
    }
    if (!targetWrap && editingTurnIndex !== null && editingTurnIndex >= 0 && editingTurnIndex < userMsgs.length) {
      const candidate = userMsgs[editingTurnIndex]!;
      if (!editingOriginalText || extractBubbleText(candidate) === editingOriginalText) {
        targetWrap = candidate;
        targetIdx = editingTurnIndex;
      }
    }

    if (!targetWrap || targetIdx < 0) {
      closeInlineEditor();
      return;
    }

    renderInlineEditor(targetWrap, targetIdx, editingOriginalText || extractBubbleText(targetWrap), {
      draft: editingDraft,
      error: editingError,
      selStart: editingSelStart,
      selEnd: editingSelEnd,
    });
  }

  function attachEditButtonToUserMsgWrap(msgWrap: HTMLElement): void {
    const actions = msgWrap.querySelector<HTMLElement>('.wb-msg-actions.user');
    if (!actions || !msgWrap.querySelector('.wb-user-bubble')) return;
    if (actions.querySelector('[data-testid="wb-user-msg-edit"]')) return;

    const editBtn = doc.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'wb-action-icon-btn wb-user-edit-btn';
    editBtn.dataset.testid = 'wb-user-msg-edit';
    editBtn.title = '编辑并从当前位置重新执行';
    editBtn.setAttribute('aria-label', '编辑并从当前位置重新执行');
    const label = doc.createElement('span');
    label.textContent = '编辑';
    editBtn.append(createPencilIconSvg(doc), label);

    editBtn.addEventListener('click', () => {
      const liveWraps = getRealUserMsgWraps();
      const currentTurnIndex = liveWraps.indexOf(msgWrap);
      if (currentTurnIndex < 0) return;

      if (isSameEditingTarget(msgWrap, currentTurnIndex) && root.querySelector('.wb-inline-edit-box')) {
        closeInlineEditor();
        return;
      }
      const originalText = extractBubbleText(msgWrap);
      if (!originalText) return;
      renderInlineEditor(msgWrap, currentTurnIndex, originalText);
    });

    actions.appendChild(editBtn);
  }

  function syncEditButtons(): void {
    const userMsgs = getRealUserMsgWraps();
    userMsgs.forEach(attachEditButtonToUserMsgWrap);
  }

  const observer = new MutationObserver((records) => {
    for (let r = 0; r < records.length; r += 1) {
      const rec = records[r]!;
      for (let n = 0; n < rec.addedNodes.length; n += 1) {
        const added = rec.addedNodes[n];
        if (!(added instanceof HTMLElement)) continue;
        if (
          added.classList.contains('wb-msg-streaming') ||
          added.classList.contains('wb-live-status-row') ||
          added.classList.contains('wb-msg-assistant') ||
          added.classList.contains('wb-decision-card')
        ) {
          continue;
        }
        if (added.classList.contains('wb-msg-user')) {
          attachEditButtonToUserMsgWrap(added);
        } else if (
          added.classList.contains('wb-msg-actions') &&
          added.classList.contains('user')
        ) {
          const wrap = added.closest<HTMLElement>('.wb-msg.wb-msg-user');
          if (wrap) attachEditButtonToUserMsgWrap(wrap);
        } else if (added.childElementCount > 0) {
          const nested = added.querySelectorAll<HTMLElement>('.wb-msg.wb-msg-user');
          for (let k = 0; k < nested.length; k += 1) {
            attachEditButtonToUserMsgWrap(nested[k]!);
          }
        }
      }
    }
    if (!submitting && (editingTurnIndex !== null || editingMessageId !== null)) {
      if (!root.querySelector('.wb-inline-edit-box')) {
        restoreInlineEditorIfDetached();
      }
    }
  });
  observer.observe(root, { childList: true, subtree: true });

  const onWindowResize = () => {
    const activeTa = root.querySelector<HTMLTextAreaElement>(
      '[data-testid="wb-inline-edit-textarea"]',
    );
    if (activeTa) {
      autoResizeTextarea(activeTa, {
        minHeightPx: INLINE_EDIT_TEXTAREA_MIN_HEIGHT_PX,
        maxHeightPx: INLINE_EDIT_TEXTAREA_MAX_HEIGHT_PX,
      });
    }
  };
  doc.defaultView?.addEventListener('resize', onWindowResize);

  syncEditButtons();

  return {
    dispose() {
      closeInlineEditor();
      observer.disconnect();
      doc.defaultView?.removeEventListener('resize', onWindowResize);
    },
  };
}
