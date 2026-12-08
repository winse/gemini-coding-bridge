export interface RerunFromMessageParams {
  originalText: string;
  newText: string;
  userTurnIndex: number;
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
  let editingDraft = '';
  let submitting = false;

  function extractBubbleText(msgWrap: HTMLElement): string {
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

  function closeInlineEditor(): void {
    editingTurnIndex = null;
    editingDraft = '';
    submitting = false;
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

  function renderInlineEditor(msgWrap: HTMLElement, turnIndex: number, originalText: string): void {
    closeInlineEditor();
    editingTurnIndex = turnIndex;
    editingDraft = originalText;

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
    textarea.rows = Math.min(8, Math.max(2, editingDraft.split('\n').length + 1));
    textarea.addEventListener('input', () => {
      editingDraft = textarea.value;
    });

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
      runBtn.disabled = true;
      runBtn.textContent = '正在重新执行…';
      try {
        await controller.rerunFromMessage({
          originalText,
          newText: nextText,
          userTurnIndex: turnIndex,
        });
        closeInlineEditor();
      } catch {
        submitting = false;
        runBtn.disabled = false;
        runBtn.textContent = '从此处重新执行 →';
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
    box.append(textarea, btnRow);

    if (bubble) {
      bubble.insertAdjacentElement('afterend', box);
    } else {
      msgWrap.prepend(box);
    }
    textarea.focus();
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);
  }

  function syncEditButtons(): void {
    const userMsgs = Array.from(root.querySelectorAll<HTMLElement>('.wb-msg.wb-msg-user'));
    userMsgs.forEach((msgWrap, turnIndex) => {
      const actions = msgWrap.querySelector<HTMLElement>('.wb-msg-actions.user');
      if (!actions) return;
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
        if (editingTurnIndex === turnIndex) {
          closeInlineEditor();
          return;
        }
        const originalText = extractBubbleText(msgWrap);
        if (!originalText) return;
        renderInlineEditor(msgWrap, turnIndex, originalText);
      });

      actions.appendChild(editBtn);
    });
  }

  const observer = new MutationObserver(() => {
    const actionsList = root.querySelectorAll('.wb-msg.wb-msg-user .wb-msg-actions.user');
    for (const actions of Array.from(actionsList)) {
      if (!actions.querySelector('[data-testid="wb-user-msg-edit"]')) {
        syncEditButtons();
        break;
      }
    }
  });
  observer.observe(root, { childList: true, subtree: true });

  syncEditButtons();

  return {
    dispose() {
      closeInlineEditor();
      observer.disconnect();
    },
  };
}
