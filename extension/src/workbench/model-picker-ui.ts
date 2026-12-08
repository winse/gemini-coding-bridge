import { ModelPickerOptionInfo, ModelPickerSnapshot } from '../runtime-messages';

export interface WorkbenchModelPickerController {
  fetchModelPicker(openMenu: boolean): Promise<ModelPickerSnapshot | null>;
  selectModel(label: string, submenuParent?: string): Promise<ModelPickerSnapshot | null>;
}

export interface WorkbenchModelPickerHandle {
  updateSnapshot(next: ModelPickerSnapshot): void;
  refreshNow(): void;
  dispose(): void;
}

/**
 * Mounts a sleek, replicated model selector dropdown inside the Workbench composer bar
 * (`.wb-composer-right`, right next to the primary send button).
 *
 * - Pre-fetches & caches Gemini / AI Studio's model list silently so clicking the button opens
 *   the Workbench's own replicated menu instantaneously (0ms) without popping open the left page.
 * - Renders primary model items (title + subtitle + checkmark) and optional submenu rows
 *   (such as Gemini's "Thinking level") right inside the Workbench popover.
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
  let hasFetchedFullMenu = false;
  let popoverEl: HTMLDivElement | null = null;

  function closePopover(): void {
    menuOpen = false;
    if (popoverEl) {
      popoverEl.remove();
      popoverEl = null;
    }
  }

  function mergeSnapshot(fresh: ModelPickerSnapshot): void {
    if (fresh.options.length > 0) {
      // Preserve existing submenu options if fresh response only updated primary options
      const freshHasSub = fresh.options.some((o) => Boolean(o.submenuParent));
      const existingSubs = freshHasSub
        ? []
        : snapshot.options.filter((o) => Boolean(o.submenuParent));
      snapshot = {
        currentLabel: fresh.currentLabel ?? snapshot.currentLabel,
        options: [...fresh.options, ...existingSubs],
      };
      hasFetchedFullMenu = true;
    } else if (fresh.currentLabel) {
      snapshot = {
        ...snapshot,
        currentLabel: fresh.currentLabel,
      };
    }
  }

  function triggerSelection(opt: ModelPickerOptionInfo): void {
    closePopover();
    const isSub = Boolean(opt.submenuParent);
    snapshot = {
      currentLabel: isSub ? snapshot.currentLabel : opt.label,
      options: snapshot.options.map((o) => {
        if (isSub) {
          return o.submenuParent === opt.submenuParent
            ? { ...o, selected: o.label === opt.label }
            : o;
        }
        return !o.submenuParent ? { ...o, selected: o.label === opt.label } : o;
      }),
    };
    selecting = true;
    syncButtonDom();

    void controller
      .selectModel(opt.label, ...(opt.submenuParent ? [opt.submenuParent] : []))
      .then((updated) => {
        if (updated) {
          mergeSnapshot(updated);
        }
      })
      .catch(() => undefined)
      .finally(() => {
        selecting = false;
        syncButtonDom();
      });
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

    const primaryOptions = snapshot.options.filter((o) => !o.submenuParent);
    const subGroups = new Map<string, ModelPickerOptionInfo[]>();
    for (const opt of snapshot.options) {
      if (opt.submenuParent) {
        const list = subGroups.get(opt.submenuParent) ?? [];
        list.push(opt);
        subGroups.set(opt.submenuParent, list);
      }
    }

    if (loading && primaryOptions.length === 0) {
      const hint = doc.createElement('div');
      hint.className = 'wb-model-popover-empty';
      hint.textContent = '正在同步模型列表…';
      pop.appendChild(hint);
    } else if (primaryOptions.length === 0) {
      const hint = doc.createElement('div');
      hint.className = 'wb-model-popover-empty';
      hint.textContent = snapshot.currentLabel
        ? `当前模型：${snapshot.currentLabel}（未检测到更多选项）`
        : '未检测到左侧模型选择器，请确认已打开 Gemini / AI Studio 页面';
      pop.appendChild(hint);
    } else {
      for (const opt of primaryOptions) {
        const isCurrent = Boolean(opt.selected);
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
          triggerSelection(opt);
        });
        pop.appendChild(item);
      }

      // Render submenu sections (e.g. "Thinking level") as compact inline pill rows
      for (const [groupName, items] of subGroups.entries()) {
        const divider = doc.createElement('div');
        divider.className = 'wb-model-popover-divider';
        pop.appendChild(divider);

        const groupWrap = doc.createElement('div');
        groupWrap.className = 'wb-model-sub-group';
        const groupTitle = doc.createElement('div');
        groupTitle.className = 'wb-model-sub-title';
        groupTitle.textContent = groupName;
        const pillRow = doc.createElement('div');
        pillRow.className = 'wb-model-sub-pills';

        for (const subOpt of items) {
          const pill = doc.createElement('button');
          pill.type = 'button';
          pill.className = `wb-model-sub-pill ${subOpt.selected ? 'active' : ''}`.trim();
          pill.dataset.testid = 'wb-composer-model-suboption';
          pill.textContent = subOpt.label;
          pill.addEventListener('click', (e) => {
            e.stopPropagation();
            triggerSelection(subOpt);
          });
          pillRow.appendChild(pill);
        }
        groupWrap.append(groupTitle, pillRow);
        pop.appendChild(groupWrap);
      }
    }

    doc.body.appendChild(pop);
    popoverEl = pop;

    const r = anchorBtn.getBoundingClientRect();
    const popW = pop.offsetWidth || 232;
    const popH = pop.offsetHeight || 160;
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
      // If we already cached the replicated model list, open immediately without touching left page!
      if (hasFetchedFullMenu && snapshot.options.some((o) => !o.submenuParent)) {
        loading = false;
        renderPopover(btn);
        return;
      }
      loading = true;
      renderPopover(btn);
      void controller
        .fetchModelPicker(true)
        .then((fresh) => {
          if (fresh) {
            mergeSnapshot(fresh);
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
      mergeSnapshot(next);
      syncButtonDom();
      if (menuOpen) {
        const btn = root.querySelector<HTMLButtonElement>('[data-testid="wb-composer-model-btn"]');
        if (btn) renderPopover(btn);
      }
    },
    refreshNow() {
      // Silently pre-fetch the full menu once on tab bind so the very first click is instant
      const shouldInspectMenu = !hasFetchedFullMenu;
      void controller
        .fetchModelPicker(shouldInspectMenu)
        .then((fresh) => {
          if (fresh && (fresh.currentLabel || fresh.options.length > 0)) {
            mergeSnapshot(fresh);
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
