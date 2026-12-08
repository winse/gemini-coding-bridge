import { ModelPickerSnapshot } from '../runtime-messages';

export interface WorkbenchModelPickerController {
  fetchModelPicker(openMenu: boolean): Promise<ModelPickerSnapshot | null>;
  selectModel(label: string): Promise<ModelPickerSnapshot | null>;
}

export interface WorkbenchModelPickerHandle {
  updateSnapshot(next: ModelPickerSnapshot): void;
  refreshNow(): void;
  dispose(): void;
}

/**
 * Mounts a sleek, synchronized model selector dropdown inside the Workbench composer bar
 * (`.wb-composer-right`, right next to the primary send button).
 *
 * Survives full DOM re-renders by re-attaching via MutationObserver whenever `.wb-composer-right`
 * is rebuilt, while preserving the current model label & option list in closure state.
 */
export function mountWorkbenchModelPicker(
  root: HTMLElement,
  controller: WorkbenchModelPickerController,
  doc: Document = document,
): WorkbenchModelPickerHandle {
  let snapshot: ModelPickerSnapshot = { currentLabel: null, options: [] };
  let menuOpen = false;
  let loading = false;
  let selecting = false;
  let popoverEl: HTMLDivElement | null = null;

  function closePopover(): void {
    menuOpen = false;
    if (popoverEl) {
      popoverEl.remove();
      popoverEl = null;
    }
  }

  function renderPopover(anchorBtn: HTMLButtonElement): void {
    if (popoverEl) {
      popoverEl.remove();
      popoverEl = null;
    }
    if (!menuOpen) return;

    const pop = doc.createElement('div');
    pop.className = 'wb-model-popover';
    pop.dataset.testid = 'wb-composer-model-menu';
    pop.setAttribute('role', 'menu');

    if (loading && snapshot.options.length === 0) {
      const hint = doc.createElement('div');
      hint.className = 'wb-model-popover-empty';
      hint.textContent = '正在读取模型列表…';
      pop.appendChild(hint);
    } else if (snapshot.options.length === 0) {
      const hint = doc.createElement('div');
      hint.className = 'wb-model-popover-empty';
      hint.textContent = snapshot.currentLabel
        ? `当前模型：${snapshot.currentLabel}（未检测到更多选项）`
        : '未检测到左侧模型选择器，请确认已打开 Gemini / AI Studio 页面';
      pop.appendChild(hint);
    } else {
      for (const opt of snapshot.options) {
        const isCurrent = Boolean(
          opt.selected ||
            (snapshot.currentLabel &&
              opt.label.trim().toLowerCase() === snapshot.currentLabel.trim().toLowerCase()),
        );
        const item = doc.createElement('button');
        item.type = 'button';
        item.className = `wb-model-opt ${isCurrent ? 'active' : ''}`.trim();
        item.dataset.testid = 'wb-composer-model-option';
        item.setAttribute('role', 'menuitemradio');
        item.setAttribute('aria-checked', String(isCurrent));

        const topRow = doc.createElement('div');
        topRow.className = 'wb-model-opt-top';
        const titleSpan = doc.createElement('span');
        titleSpan.className = 'wb-model-opt-label';
        titleSpan.textContent = opt.label;
        const checkSpan = doc.createElement('span');
        checkSpan.className = 'wb-model-opt-check';
        checkSpan.textContent = isCurrent ? '✓' : '';
        topRow.append(titleSpan, checkSpan);
        item.appendChild(topRow);

        if (opt.description) {
          const desc = doc.createElement('div');
          desc.className = 'wb-model-opt-desc';
          desc.textContent = opt.description;
          item.appendChild(desc);
        }

        item.addEventListener('click', (e) => {
          e.stopPropagation();
          closePopover();
          // 0ms optimistic label update
          snapshot = {
            currentLabel: opt.label,
            options: snapshot.options.map((o) => ({
              ...o,
              selected: o.label === opt.label,
            })),
          };
          selecting = true;
          syncButtonDom();
          void controller
            .selectModel(opt.label)
            .then((updated) => {
              if (updated && (updated.currentLabel || updated.options.length > 0)) {
                snapshot = {
                  currentLabel: updated.currentLabel ?? snapshot.currentLabel,
                  options: updated.options.length > 0 ? updated.options : snapshot.options,
                };
              }
            })
            .catch(() => undefined)
            .finally(() => {
              selecting = false;
              syncButtonDom();
            });
        });
        pop.appendChild(item);
      }
    }

    doc.body.appendChild(pop);
    popoverEl = pop;

    const r = anchorBtn.getBoundingClientRect();
    const popW = pop.offsetWidth || 220;
    const popH = pop.offsetHeight || 120;
    const left = Math.max(8, Math.min(r.right - popW, window.innerWidth - popW - 8));
    const top = Math.max(8, r.top - popH - 6);
    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(top)}px`;
  }

  function createModelButton(): HTMLButtonElement {
    const btn = doc.createElement('button');
    btn.type = 'button';
    btn.className = 'wb-btn wb-btn-ghost wb-composer-model-btn';
    btn.dataset.testid = 'wb-composer-model-btn';
    btn.title = '切换模型（与左侧 Gemini / AI Studio 实时同步）';

    const labelSpan = doc.createElement('span');
    labelSpan.className = 'wb-composer-model-label';
    const chevronSpan = doc.createElement('span');
    chevronSpan.className = 'wb-composer-model-chevron';
    chevronSpan.setAttribute('aria-hidden', 'true');
    chevronSpan.textContent = '▾';
    btn.append(labelSpan, chevronSpan);

    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (menuOpen) {
        closePopover();
        return;
      }
      menuOpen = true;
      loading = true;
      renderPopover(btn);
      void controller
        .fetchModelPicker(true)
        .then((fresh) => {
          if (fresh) {
            snapshot = {
              currentLabel: fresh.currentLabel ?? snapshot.currentLabel,
              options: fresh.options.length > 0 ? fresh.options : snapshot.options,
            };
          }
        })
        .catch(() => undefined)
        .finally(() => {
          loading = false;
          syncButtonDom();
          if (menuOpen && btn.isConnected) {
            renderPopover(btn);
          }
        });
    });

    return btn;
  }

  function syncButtonDom(): void {
    const compRight = root.querySelector<HTMLElement>('.wb-composer-right');
    if (!compRight) return;

    let btn = compRight.querySelector<HTMLButtonElement>('[data-testid="wb-composer-model-btn"]');
    if (!btn) {
      btn = createModelButton();
      compRight.prepend(btn);
    }

    const labelSpan = btn.querySelector<HTMLElement>('.wb-composer-model-label');
    const nextLabel = snapshot.currentLabel || '模型';
    if (labelSpan && labelSpan.textContent !== nextLabel) {
      labelSpan.textContent = nextLabel;
    }
    btn.classList.toggle('gcb-ux-pending', selecting);
    const expandedStr = String(menuOpen);
    if (btn.getAttribute('aria-expanded') !== expandedStr) {
      btn.setAttribute('aria-expanded', expandedStr);
    }
  }

  const onDocClick = (e: MouseEvent) => {
    if (!menuOpen) return;
    const target = e.target as Node | null;
    if (popoverEl && target && popoverEl.contains(target)) return;
    const btn = root.querySelector('[data-testid="wb-composer-model-btn"]');
    if (btn && target && btn.contains(target)) return;
    closePopover();
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (menuOpen && e.key === 'Escape') {
      closePopover();
    }
  };

  const observer = new MutationObserver(() => {
    if (!root.querySelector('[data-testid="wb-composer-model-btn"]')) {
      syncButtonDom();
    }
  });
  observer.observe(root, { childList: true, subtree: true });
  doc.addEventListener('click', onDocClick);
  doc.addEventListener('keydown', onKeyDown);

  syncButtonDom();

  return {
    updateSnapshot(next: ModelPickerSnapshot) {
      snapshot = {
        currentLabel: next.currentLabel ?? snapshot.currentLabel,
        options: next.options.length > 0 ? next.options : snapshot.options,
      };
      syncButtonDom();
      if (menuOpen) {
        const btn = root.querySelector<HTMLButtonElement>('[data-testid="wb-composer-model-btn"]');
        if (btn) renderPopover(btn);
      }
    },
    refreshNow() {
      void controller
        .fetchModelPicker(false)
        .then((fresh) => {
          if (fresh && (fresh.currentLabel || fresh.options.length > 0)) {
            snapshot = {
              currentLabel: fresh.currentLabel ?? snapshot.currentLabel,
              options: fresh.options.length > 0 ? fresh.options : snapshot.options,
            };
            syncButtonDom();
          }
        })
        .catch(() => undefined);
    },
    dispose() {
      closePopover();
      observer.disconnect();
      doc.removeEventListener('click', onDocClick);
      doc.removeEventListener('keydown', onKeyDown);
    },
  };
}
