import {
  doesModelLabelMatchSelection,
  extractModelShortNameFromOption,
  formatModelDisplayLabel,
  isAutoModelLabel,
  matchesCurrentSubOptionLabel,
  normalizeModelPickerHierarchy,
  resolveModelDisplayLabel,
  splitModelDisplayLabel,
} from '../adapter/common/model-picker-labels';
import { ModelPickerOptionInfo, ModelPickerSnapshot } from '../runtime-messages';
import { PersistedModelSelection } from '../storage/preferences';

export { extractModelShortNameFromOption, resolveModelDisplayLabel, splitModelDisplayLabel };

export interface WorkbenchModelPickerController {
  fetchModelPicker(openMenu: boolean): Promise<ModelPickerSnapshot | null>;
  selectModel(label: string, submenuParent?: string): Promise<ModelPickerSnapshot | null>;
  applyModelSelection?: (selection: PersistedModelSelection) => Promise<ModelPickerSnapshot | null>;
  /**
   * `user`: picked in Workbench. `page`: changed on the host page itself. `restore`: re-applying an
   * already-owned selection onto the page (no new choice). `baseline`: adopting the page's current
   * model for a conversation that has none recorded yet.
   */
  onSelectionChanged?: (
    selection: PersistedModelSelection,
    source: 'user' | 'page' | 'restore' | 'baseline',
  ) => void;
  onModelSwitched?: (info: {
    fromModel: string;
    toModel: string;
    source: 'user' | 'page';
  }) => void;
  onOptionsCached?: (options: ModelPickerOptionInfo[]) => void;
}

export interface WorkbenchModelPickerOptions {
  initialSelection?: PersistedModelSelection | null;
  /** Whether `initialSelection` should trigger an automatic page restore before context sync (default `true`). */
  initialRestoreOnSync?: boolean;
  initialOptions?: ModelPickerOptionInfo[];
  initialReadOnly?: boolean;
  initialTaskRunning?: boolean;
  initialPlatformLabel?: string;
  midRunNoticeAutoHideMs?: number;
}

export interface WorkbenchModelPickerHandle {
  updateSnapshot(next: ModelPickerSnapshot): void;
  refreshNow(opts?: { restoreSaved?: boolean }): void;
  setPersistedContext(ctx: {
    selection?: PersistedModelSelection | null;
    options?: ModelPickerOptionInfo[];
    restoreOnNextSync?: boolean;
    readOnly?: boolean;
    platformLabel?: string;
  }): void;
  setTaskRunning(
    running: boolean,
    contextKey?: string | null,
    opts?: { isRouteUpgrade?: boolean },
  ): void;
  flushPendingSelection(): void;
  /** Creates a synchronized model selector button (e.g. inside the historical message inline editor). */
  createInlineTriggerButton(opts?: { testid?: string; className?: string }): {
    button: HTMLButtonElement;
    dispose(): void;
  };
  /** Returns the current desired model selection when editable, or null in read-only mode. */
  getDesiredSelection(): PersistedModelSelection | null;
  /** Returns the current resolved human-readable model display label (including read-only mode), or null if unknown. */
  getCurrentDisplayLabel(): string | null;
  /** Returns true if the model selection popover is currently open. */
  isMenuOpen(): boolean;
  /** Closes the model selection popover if open. */
  closeMenu(): void;
  dispose(): void;
}

export const MID_RUN_MODEL_SWITCH_NOTICE_TEXT =
  '当前对话进行中，切换模型将在下一轮对话生效。在对话中途更改模型会降低性能，且可能导致积分消耗增加。';

export const MID_RUN_MODEL_SWITCH_NOTICE_AUTO_HIDE_MS = 5000;
const MID_RUN_MODEL_SWITCH_NOTICE_LEAVE_MIN_MS = 1500;

const SVG_NS = 'http://www.w3.org/2000/svg';

function buildOptimisticLabelForPrimary(
  opt: ModelPickerOptionInfo,
  options: readonly ModelPickerOptionInfo[],
  currentLabel: string | null,
  activeSubmenuLabel?: string | null,
): string {
  const shortName = extractModelShortNameFromOption(opt) || opt.label.trim();
  if (!shortName || isAutoModelLabel(shortName)) {
    return shortName;
  }
  const fallbackLevel =
    activeSubmenuLabel?.trim() ||
    resolveModelDisplayLabel(currentLabel, options).thinkingLevel ||
    '';
  if (fallbackLevel && shortName.toLowerCase() !== fallbackLevel.toLowerCase()) {
    return `${shortName} ${fallbackLevel}`;
  }
  return shortName;
}

function buildOptimisticLabelForSubmenu(
  currentLabel: string | null,
  options: readonly ModelPickerOptionInfo[],
  submenuParent: string,
  nextSubLabel: string,
): string {
  const rawCur = (currentLabel ?? '').replace(/\s+/g, ' ').trim();
  const resolvedCur = resolveModelDisplayLabel(rawCur, options, nextSubLabel);
  const cur = formatModelDisplayLabel(resolvedCur) || rawCur;
  const nextSub = nextSubLabel.replace(/\s+/g, ' ').trim();
  if (!cur) return nextSub;
  if (!nextSub) return cur;

  const siblings = options
    .filter((o) => o.submenuParent === submenuParent)
    .sort((a, b) => b.label.trim().length - a.label.trim().length);
  for (const sib of siblings) {
    const sibLabel = sib.label.trim();
    if (!sibLabel) continue;
    if (matchesCurrentSubOptionLabel({ label: sibLabel, selected: false }, cur)) {
      const escaped = sibLabel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (/[\u4e00-\u9fff]/.test(sibLabel)) {
        const cjkSpacedRe = new RegExp(`(^|[\\s·•\\-/|(])${escaped}$`);
        if (cjkSpacedRe.test(cur)) {
          return cur.replace(cjkSpacedRe, `$1${nextSub}`);
        }
        const cjkCompactRe = new RegExp(`^(.*?)(${escaped})$`);
        const m = cur.match(cjkCompactRe);
        if (m?.[1]?.trim()) {
          return `${m[1].trim()} ${nextSub}`;
        }
      } else {
        const re = new RegExp(`(^|[\\s·•\\-/|(])${escaped}(?=$|[\\s·•\\-/|)])`, 'i');
        if (re.test(cur)) {
          return cur.replace(re, `$1${nextSub}`);
        }
      }
    }
  }

  const baseName = resolvedCur.modelName || cur;
  if (baseName.toLowerCase() === nextSub.toLowerCase()) {
    return nextSub;
  }
  return `${baseName} ${nextSub}`;
}

function deriveSelectionFromSnapshot(
  snap: ModelPickerSnapshot,
  fallback?: PersistedModelSelection | null,
): PersistedModelSelection | null {
  const normalizedOpts = normalizeModelPickerHierarchy(snap.options, snap.currentLabel, {
    syncSelectionFromLabel: true,
  });
  const selectedPrimary = normalizedOpts.find((o) => !o.submenuParent && o.selected);
  const selectedSub = normalizedOpts.find((o) => Boolean(o.submenuParent) && o.selected);
  const rawCurrentLabel = (snap.currentLabel ?? selectedPrimary?.label ?? fallback?.currentLabel ?? '').trim();
  if (!rawCurrentLabel) return null;
  const primaryLabel = selectedPrimary?.label ?? fallback?.primaryLabel;
  const submenuParent = selectedSub?.submenuParent ?? (selectedSub ? undefined : fallback?.submenuParent);
  const submenuLabel = selectedSub?.label ?? (selectedSub ? undefined : fallback?.submenuLabel);
  const resolvedCurrent = resolveModelDisplayLabel(rawCurrentLabel, normalizedOpts, submenuLabel);
  const currentLabel = formatModelDisplayLabel(resolvedCurrent) || rawCurrentLabel;
  const hasAnySubmenuOpts = normalizedOpts.some((o) => Boolean(o.submenuParent));
  const keepSubmenu =
    !isAutoModelLabel(resolvedCurrent.modelName) &&
    (Boolean(selectedSub) ||
      (!hasAnySubmenuOpts &&
        Boolean(submenuParent && submenuLabel) &&
        matchesCurrentSubOptionLabel({ label: submenuLabel!, selected: false }, currentLabel)));
  return {
    currentLabel,
    ...(primaryLabel ? { primaryLabel } : {}),
    ...(keepSubmenu && submenuParent && submenuLabel ? { submenuParent, submenuLabel } : {}),
    updatedAtMs: Date.now(),
  };
}

export function buildPersistedSelectionFromModelLabel(
  label: string | null | undefined,
  options: readonly ModelPickerOptionInfo[] = [],
): PersistedModelSelection | null {
  const clean = (label ?? '').replace(/\s+/g, ' ').trim();
  if (!clean) return null;
  const normalizedOpts = normalizeModelPickerHierarchy(options, clean, {
    syncSelectionFromLabel: true,
  });
  return deriveSelectionFromSnapshot(
    {
      currentLabel: clean,
      options: normalizedOpts,
    },
    null,
  );
}

function selectionsRoughlyEqual(
  a: PersistedModelSelection | null | undefined,
  b: PersistedModelSelection | null | undefined,
): boolean {
  if (!a || !b) return false;
  return (
    a.currentLabel.trim().toLowerCase() === b.currentLabel.trim().toLowerCase() &&
    (a.primaryLabel ?? '').trim().toLowerCase() === (b.primaryLabel ?? '').trim().toLowerCase() &&
    (a.submenuParent ?? '').trim().toLowerCase() === (b.submenuParent ?? '').trim().toLowerCase() &&
    (a.submenuLabel ?? '').trim().toLowerCase() === (b.submenuLabel ?? '').trim().toLowerCase()
  );
}

/**
 * Mounts a sleek, Gemini-style two-tier hierarchical model selector inside the Workbench composer bar
 * (`.wb-composer-right`, right next to the primary send button).
 *
 * - Pre-fetches & caches Gemini / AI Studio's model list silently so clicking the button opens
 *   the Workbench's own replicated menu instantaneously (0ms) without popping open the left page.
 * - Supports changing models seamlessly even while a conversation is actively running: if the host
 *   page temporarily disables its native model picker mid-stream, the user's choice is persisted
 *   immediately, shown optimistically with a pending indicator, and synced automatically as soon
 *   as the trigger unlocks or right before the next turn is sent.
 * - Persists the last model state and automatically restores it on subsequent Workbench initialization.
 */
export function mountWorkbenchModelPicker(
  root: HTMLElement,
  controller: WorkbenchModelPickerController,
  doc: Document = document,
  options: WorkbenchModelPickerOptions = {},
): WorkbenchModelPickerHandle {
  let readOnlyMode = Boolean(options.initialReadOnly);
  let activePlatformLabel = options.initialPlatformLabel?.trim() || '当前模型';
  let snapshot: ModelPickerSnapshot = {
    currentLabel: readOnlyMode ? null : (options.initialSelection?.currentLabel ?? null),
    options: !readOnlyMode && options.initialOptions
      ? normalizeModelPickerHierarchy(
          options.initialOptions,
          options.initialSelection?.currentLabel ?? null,
          { syncSelectionFromLabel: Boolean(options.initialSelection?.currentLabel) },
        )
      : [],
    ...(readOnlyMode ? { readOnly: true } : {}),
  };
  let desiredSelection: PersistedModelSelection | null = readOnlyMode
    ? null
    : (options.initialSelection ?? null);
  let pendingSelection: PersistedModelSelection | null = null;
  let needsInitialRestore =
    !readOnlyMode &&
    Boolean(options.initialSelection) &&
    options.initialRestoreOnSync !== false;
  const isReadOnly = (): boolean => readOnlyMode || Boolean(snapshot.readOnly);
  let menuOpen = false;
  let openSubmenuGroup: string | null = null;
  let loading = false;
  let selecting = false;
  let applyingPending = false;
  let hasFetchedFullMenu = false;
  let selectionSeq = 0;
  let popoverEl: HTMLDivElement | null = null;
  let submenuPopoverEl: HTMLDivElement | null = null;
  let submenuCloseTimer: ReturnType<typeof setTimeout> | null = null;
  let activeAnchorBtn: HTMLButtonElement | null = null;
  const externalTriggers = new Set<HTMLButtonElement>();
  let taskRunning = Boolean(options.initialTaskRunning);
  let taskContextKey: string | null = null;
  let awaitingContextBaseline = false;
  const midRunNoticeAutoHideMs =
    typeof options.midRunNoticeAutoHideMs === 'number' && options.midRunNoticeAutoHideMs > 0
      ? options.midRunNoticeAutoHideMs
      : MID_RUN_MODEL_SWITCH_NOTICE_AUTO_HIDE_MS;
  let midRunNoticeVisible = false;
  let noticeEl: HTMLDivElement | null = null;
  let noticeAutoHideTimer: ReturnType<typeof setTimeout> | null = null;
  let noticeAutoHideStartedAt = 0;
  let noticeRemainingMs = midRunNoticeAutoHideMs;
  let noticeHovered = false;

  function formatCleanModelDisplay(
    label: string | null | undefined,
    subLabel?: string | null,
  ): string {
    const raw = (label ?? '').replace(/\s+/g, ' ').trim();
    if (!raw) return '';
    if (isReadOnly()) return raw;
    const formatted =
      formatModelDisplayLabel(resolveModelDisplayLabel(raw, snapshot.options, subLabel)) || raw;
    return formatted.replace(/\s+/g, ' ').trim();
  }

  function normalizeDisplayKey(
    label: string | null | undefined,
    subLabel?: string | null,
  ): string {
    return formatCleanModelDisplay(label, subLabel).toLowerCase();
  }

  function createNoticeInfoIcon(): SVGSVGElement {
    const svg = doc.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 18 18');
    svg.setAttribute('width', '18');
    svg.setAttribute('height', '18');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('class', 'wb-model-switch-notice-icon');

    const bg = doc.createElementNS(SVG_NS, 'circle');
    bg.setAttribute('cx', '9');
    bg.setAttribute('cy', '9');
    bg.setAttribute('r', '8.2');
    bg.setAttribute('fill', 'currentColor');

    const dot = doc.createElementNS(SVG_NS, 'circle');
    dot.setAttribute('cx', '9');
    dot.setAttribute('cy', '5.6');
    dot.setAttribute('r', '1.05');
    dot.setAttribute('fill', '#ffffff');

    const stem = doc.createElementNS(SVG_NS, 'rect');
    stem.setAttribute('x', '8.15');
    stem.setAttribute('y', '7.9');
    stem.setAttribute('width', '1.7');
    stem.setAttribute('height', '4.8');
    stem.setAttribute('rx', '0.85');
    stem.setAttribute('fill', '#ffffff');

    svg.append(bg, dot, stem);
    return svg;
  }

  function createNoticeCloseIcon(): SVGSVGElement {
    const svg = doc.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 14 14');
    svg.setAttribute('width', '14');
    svg.setAttribute('height', '14');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.5');
    svg.setAttribute('stroke-linecap', 'round');

    const l1 = doc.createElementNS(SVG_NS, 'line');
    l1.setAttribute('x1', '3.5');
    l1.setAttribute('y1', '3.5');
    l1.setAttribute('x2', '10.5');
    l1.setAttribute('y2', '10.5');
    const l2 = doc.createElementNS(SVG_NS, 'line');
    l2.setAttribute('x1', '10.5');
    l2.setAttribute('y1', '3.5');
    l2.setAttribute('x2', '3.5');
    l2.setAttribute('y2', '10.5');
    svg.append(l1, l2);
    return svg;
  }

  function resolveNoticeHost(): HTMLElement {
    return (
      root.querySelector<HTMLElement>('.wb-stream-wrap') ??
      root.querySelector<HTMLElement>('.wb-center') ??
      root
    );
  }

  function syncNoticeDom(): void {
    if (!midRunNoticeVisible) {
      if (noticeEl) {
        noticeEl.remove();
        noticeEl = null;
      }
      return;
    }
    const host = resolveNoticeHost();
    if (!noticeEl) {
      const banner = doc.createElement('div');
      banner.className = 'wb-model-switch-notice';
      banner.dataset.testid = 'wb-model-switch-notice';
      banner.setAttribute('role', 'status');
      banner.setAttribute('aria-live', 'polite');

      const textEl = doc.createElement('span');
      textEl.className = 'wb-model-switch-notice-text';
      textEl.textContent = MID_RUN_MODEL_SWITCH_NOTICE_TEXT;

      const closeBtn = doc.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'wb-model-switch-notice-close';
      closeBtn.dataset.testid = 'wb-model-switch-notice-close';
      closeBtn.title = '关闭提示';
      closeBtn.setAttribute('aria-label', '关闭提示');
      closeBtn.appendChild(createNoticeCloseIcon());
      closeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        hideMidRunNotice();
      });

      banner.addEventListener('mouseenter', () => {
        noticeHovered = true;
        pauseMidRunNoticeAutoHide();
      });
      banner.addEventListener('mouseleave', () => {
        noticeHovered = false;
        if (midRunNoticeVisible) {
          const resumeMs = Math.max(
            noticeRemainingMs,
            Math.min(midRunNoticeAutoHideMs, MID_RUN_MODEL_SWITCH_NOTICE_LEAVE_MIN_MS),
          );
          scheduleMidRunNoticeAutoHide(resumeMs);
        }
      });

      banner.append(createNoticeInfoIcon(), textEl, closeBtn);
      noticeEl = banner;
    }
    if (noticeEl.parentElement !== host) {
      host.appendChild(noticeEl);
    }
  }

  function clearMidRunNoticeTimer(): void {
    if (noticeAutoHideTimer !== null) {
      clearTimeout(noticeAutoHideTimer);
      noticeAutoHideTimer = null;
    }
  }

  function pauseMidRunNoticeAutoHide(): void {
    if (noticeAutoHideTimer !== null) {
      const elapsed = Math.max(0, Date.now() - noticeAutoHideStartedAt);
      noticeRemainingMs = Math.max(0, noticeRemainingMs - elapsed);
      clearMidRunNoticeTimer();
    }
  }

  function isPointerOverNotice(): boolean {
    if (noticeHovered) return true;
    if (!noticeEl || !noticeEl.isConnected) return false;
    try {
      return noticeEl.matches(':hover');
    } catch {
      return false;
    }
  }

  function scheduleMidRunNoticeAutoHide(delayMs: number): void {
    clearMidRunNoticeTimer();
    if (!midRunNoticeVisible || noticeHovered) return;
    noticeRemainingMs = Math.max(0, delayMs);
    noticeAutoHideStartedAt = Date.now();
    noticeAutoHideTimer = setTimeout(() => {
      noticeAutoHideTimer = null;
      if (!midRunNoticeVisible) return;
      if (isPointerOverNotice()) {
        if (!noticeHovered) {
          scheduleMidRunNoticeAutoHide(500);
        }
        return;
      }
      hideMidRunNotice();
    }, noticeRemainingMs);
  }

  function showMidRunNotice(): void {
    midRunNoticeVisible = true;
    noticeRemainingMs = midRunNoticeAutoHideMs;
    syncNoticeDom();
    if (!noticeHovered) {
      scheduleMidRunNoticeAutoHide(midRunNoticeAutoHideMs);
    }
  }

  function hideMidRunNotice(): void {
    clearMidRunNoticeTimer();
    noticeHovered = false;
    noticeRemainingMs = midRunNoticeAutoHideMs;
    midRunNoticeVisible = false;
    if (noticeEl) {
      noticeEl.remove();
      noticeEl = null;
    }
  }

  function getLiveModelButton(): HTMLButtonElement | null {
    return root.querySelector<HTMLButtonElement>('[data-testid="wb-composer-model-btn"]');
  }

  function getActiveAnchorButton(): HTMLButtonElement | null {
    if (activeAnchorBtn && activeAnchorBtn.isConnected) {
      return activeAnchorBtn;
    }
    return getLiveModelButton();
  }

  function clearSubmenuCloseTimer(): void {
    if (submenuCloseTimer !== null) {
      clearTimeout(submenuCloseTimer);
      submenuCloseTimer = null;
    }
  }

  function closeSubmenu(): void {
    clearSubmenuCloseTimer();
    openSubmenuGroup = null;
    if (submenuPopoverEl) {
      submenuPopoverEl.remove();
      submenuPopoverEl = null;
    }
    if (popoverEl) {
      for (const trigger of Array.from(
        popoverEl.querySelectorAll<HTMLButtonElement>('[data-testid="wb-composer-model-submenu-trigger"]'),
      )) {
        trigger.classList.remove('active');
        trigger.setAttribute('aria-expanded', 'false');
      }
    }
  }

  function scheduleCloseSubmenu(delayMs = 150): void {
    clearSubmenuCloseTimer();
    submenuCloseTimer = setTimeout(() => {
      submenuCloseTimer = null;
      closeSubmenu();
    }, delayMs);
  }

  function closePopover(): void {
    closeSubmenu();
    menuOpen = false;
    activeAnchorBtn = null;
    if (popoverEl) {
      popoverEl.remove();
      popoverEl = null;
    }
    const btn = getLiveModelButton();
    if (btn) {
      btn.setAttribute('aria-expanded', 'false');
    }
    for (const trig of externalTriggers) {
      if (trig.isConnected && !isReadOnly()) {
        trig.setAttribute('aria-expanded', 'false');
      }
    }
  }

  function applyOptimisticSelectionToSnapshot(sel: PersistedModelSelection): void {
    const resolvedNext = resolveModelDisplayLabel(
      sel.currentLabel,
      snapshot.options,
      sel.submenuLabel,
    );
    const nextLabel = formatModelDisplayLabel(resolvedNext) || sel.currentLabel;
    const primaryTarget = (sel.primaryLabel ?? sel.currentLabel).trim().toLowerCase();
    const subParentTarget = sel.submenuParent?.trim().toLowerCase();
    const subLabelTarget = sel.submenuLabel?.trim().toLowerCase();
    const updatedOpts = snapshot.options.map((o) => {
      if (o.submenuParent) {
        if (subParentTarget && o.submenuParent.trim().toLowerCase() === subParentTarget && subLabelTarget) {
          return { ...o, selected: o.label.trim().toLowerCase() === subLabelTarget };
        }
        return o;
      }
      if (primaryTarget) {
        const matched =
          o.label.trim().toLowerCase() === primaryTarget ||
          (o.description ?? '').trim().toLowerCase() === primaryTarget ||
          extractModelShortNameFromOption(o).trim().toLowerCase() === primaryTarget;
        if (
          matched ||
          snapshot.options.some(
            (c) =>
              !c.submenuParent &&
              (c.label.trim().toLowerCase() === primaryTarget ||
                extractModelShortNameFromOption(c).trim().toLowerCase() === primaryTarget),
          )
        ) {
          return { ...o, selected: matched };
        }
      }
      return o;
    });
    snapshot = {
      currentLabel: nextLabel,
      options: normalizeModelPickerHierarchy(updatedOpts, nextLabel, {
        syncSelectionFromLabel: !sel.primaryLabel,
      }),
    };
  }

  function mergeSnapshot(
    fresh: ModelPickerSnapshot,
    opts?: { preserveCurrentLabel?: boolean },
  ): void {
    const preserveLabel = Boolean(opts?.preserveCurrentLabel && snapshot.currentLabel);
    const nextLabel = preserveLabel
      ? snapshot.currentLabel
      : (fresh.currentLabel ?? snapshot.currentLabel);
    if (fresh.options.length > 0) {
      const normalizedFresh = normalizeModelPickerHierarchy(fresh.options, nextLabel, {
        syncSelectionFromLabel: preserveLabel,
      });
      const freshPrimaries = normalizedFresh.filter((o) => !o.submenuParent);
      const freshSubs = normalizedFresh.filter((o) => Boolean(o.submenuParent));
      const existingPrimaries = snapshot.options.filter((o) => !o.submenuParent);
      const existingSubs = snapshot.options.filter((o) => Boolean(o.submenuParent));
      const mergedPrimaries =
        freshPrimaries.length >= 2 || existingPrimaries.length < 2
          ? freshPrimaries.length > 0
            ? freshPrimaries
            : existingPrimaries
          : existingPrimaries;
      const mergedSubs = freshSubs.length > 0 ? freshSubs : existingSubs;
      snapshot = {
        currentLabel: nextLabel,
        options: normalizeModelPickerHierarchy([...mergedPrimaries, ...mergedSubs], nextLabel, {
          syncSelectionFromLabel: preserveLabel || freshPrimaries.length === 0,
        }),
      };
      hasFetchedFullMenu = true;
      controller.onOptionsCached?.(snapshot.options);
    } else if (!preserveLabel && fresh.currentLabel) {
      snapshot = {
        currentLabel: fresh.currentLabel,
        options: normalizeModelPickerHierarchy(snapshot.options, fresh.currentLabel, {
          syncSelectionFromLabel: true,
        }),
      };
    }
    if (preserveLabel && pendingSelection) {
      applyOptimisticSelectionToSnapshot(pendingSelection);
    }
  }

  async function applySelectionViaController(
    selection: PersistedModelSelection,
  ): Promise<ModelPickerSnapshot | null> {
    if (controller.applyModelSelection) {
      return controller.applyModelSelection(selection);
    }
    let result: ModelPickerSnapshot | null = null;
    const primaryTarget = selection.primaryLabel || selection.currentLabel;
    if (primaryTarget) {
      result = await controller.selectModel(primaryTarget);
      if (!result || result.applied === false || result.triggerDisabled) {
        return result;
      }
    }
    if (selection.submenuParent && selection.submenuLabel) {
      const subResult = await controller.selectModel(
        selection.submenuLabel,
        selection.submenuParent,
      );
      if (subResult) {
        result = subResult;
      }
    }
    return result;
  }

  function flushPendingSelectionInternal(): void {
    const target = pendingSelection;
    if (!target || applyingPending || selecting) return;
    const mySeq = selectionSeq;
    applyingPending = true;
    syncButtonDom();

    void applySelectionViaController(target)
      .then((updated) => {
        if (mySeq !== selectionSeq) return;
        if (updated && updated.applied !== false && !updated.triggerDisabled) {
          pendingSelection = null;
          needsInitialRestore = false;
          mergeSnapshot(updated);
          const refined = deriveSelectionFromSnapshot(snapshot, target);
          if (refined) {
            desiredSelection = refined;
            controller.onSelectionChanged?.(refined, 'restore');
          }
        } else if (updated && updated.options.length > 0) {
          mergeSnapshot(updated, { preserveCurrentLabel: true });
        }
      })
      .catch(() => undefined)
      .finally(() => {
        applyingPending = false;
        syncButtonDom();
        if (menuOpen) {
          const liveBtn = getActiveAnchorButton();
          if (liveBtn) renderPopover(liveBtn);
        }
      });
  }

  function triggerSelection(opt: ModelPickerOptionInfo): void {
    closePopover();
    const mySeq = ++selectionSeq;
    const isSub = Boolean(opt.submenuParent);
    const existingPrimary = snapshot.options.find((o) => !o.submenuParent && o.selected);
    const existingSub = snapshot.options.find((o) => Boolean(o.submenuParent) && o.selected);

    const isAutoPrimary = !isSub && isAutoModelLabel(extractModelShortNameFromOption(opt));
    const optimisticLabel = isSub
      ? buildOptimisticLabelForSubmenu(
          snapshot.currentLabel,
          snapshot.options,
          opt.submenuParent!,
          opt.label,
        )
      : buildOptimisticLabelForPrimary(
          opt,
          snapshot.options,
          snapshot.currentLabel,
          existingSub?.label ?? desiredSelection?.submenuLabel,
        );

    const nextDesired: PersistedModelSelection = isSub
      ? {
          currentLabel: optimisticLabel,
          ...(existingPrimary?.label || desiredSelection?.primaryLabel
            ? { primaryLabel: existingPrimary?.label ?? desiredSelection?.primaryLabel }
            : {}),
          submenuParent: opt.submenuParent!,
          submenuLabel: opt.label,
          updatedAtMs: Date.now(),
        }
      : {
          currentLabel: optimisticLabel,
          primaryLabel: opt.label,
          ...(!isAutoPrimary && existingSub?.submenuParent && existingSub?.label
            ? { submenuParent: existingSub.submenuParent, submenuLabel: existingSub.label }
            : {}),
          updatedAtMs: Date.now(),
        };

    const prevEffectiveLabel = snapshot.currentLabel || desiredSelection?.currentLabel || null;
    const prevDisplay = formatCleanModelDisplay(
      prevEffectiveLabel,
      existingSub?.label ?? desiredSelection?.submenuLabel,
    );
    const nextDisplay = formatCleanModelDisplay(optimisticLabel, nextDesired.submenuLabel);
    const prevDisplayKey = prevDisplay.toLowerCase();
    const nextDisplayKey = nextDisplay.toLowerCase();
    const modelActuallyChanged =
      Boolean(nextDisplayKey) &&
      (prevDisplayKey !== nextDisplayKey || !selectionsRoughlyEqual(desiredSelection, nextDesired));

    desiredSelection = nextDesired;
    needsInitialRestore = false;
    pendingSelection = null;
    awaitingContextBaseline = false;

    snapshot = {
      currentLabel: optimisticLabel,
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
    if (modelActuallyChanged && taskRunning) {
      showMidRunNotice();
    }
    if (prevDisplay && nextDisplay && prevDisplayKey !== nextDisplayKey) {
      controller.onModelSwitched?.({
        fromModel: prevDisplay,
        toModel: nextDisplay,
        source: 'user',
      });
    }
    controller.onSelectionChanged?.(nextDesired, 'user');
    syncButtonDom();

    void controller
      .selectModel(opt.label, ...(opt.submenuParent ? [opt.submenuParent] : []))
      .then((updated) => {
        if (mySeq !== selectionSeq) return;
        const matchOpts = updated && updated.options.length > 0 ? updated.options : snapshot.options;
        const stayedOnPreviousModel =
          Boolean(updated?.currentLabel) &&
          modelActuallyChanged &&
          Boolean(prevEffectiveLabel) &&
          updated!.currentLabel!.replace(/\s+/g, ' ').trim().toLowerCase() ===
            prevEffectiveLabel!.replace(/\s+/g, ' ').trim().toLowerCase() &&
          !doesModelLabelMatchSelection(updated!.currentLabel, nextDesired, matchOpts, {
            trustOptionSelection: Boolean(updated && updated.options.length > 0),
          });
        if (
          !updated ||
          updated.applied === false ||
          updated.triggerDisabled ||
          stayedOnPreviousModel
        ) {
          // Page picker is temporarily locked/disabled or ignored the click (e.g. mid-stream);
          // queue for automatic sync instead of reverting the user's choice.
          pendingSelection = nextDesired;
          if (modelActuallyChanged && (taskRunning || updated?.triggerDisabled)) {
            showMidRunNotice();
          }
          if (updated && updated.options.length > 0) {
            mergeSnapshot(updated, { preserveCurrentLabel: true });
          }
          return;
        }
        pendingSelection = null;
        mergeSnapshot(updated);
        const refined = deriveSelectionFromSnapshot(snapshot, nextDesired);
        if (refined) {
          desiredSelection = refined;
          if (!selectionsRoughlyEqual(refined, nextDesired)) {
            controller.onSelectionChanged?.(refined, 'user');
          }
        }
      })
      .catch(() => {
        if (mySeq !== selectionSeq) return;
        pendingSelection = nextDesired;
      })
      .finally(() => {
        if (mySeq !== selectionSeq) return;
        selecting = false;
        syncButtonDom();
      });
  }

  function createOptionRow(
    opt: ModelPickerOptionInfo,
    opts: { testid: string; isSub?: boolean },
  ): HTMLButtonElement {
    const isCurrent = Boolean(opt.selected);
    const item = doc.createElement('button');
    item.type = 'button';
    item.className = `wb-model-opt ${opts.isSub ? 'wb-model-sub-opt' : ''} ${isCurrent ? 'active' : ''}`.trim();
    item.dataset.testid = opts.testid;
    item.setAttribute('role', 'menuitemradio');
    item.setAttribute('aria-checked', String(isCurrent));

    const checkCol = doc.createElement('span');
    checkCol.className = 'wb-model-opt-check';
    checkCol.setAttribute('aria-hidden', 'true');
    checkCol.textContent = isCurrent ? '✓' : '';

    const bodyCol = doc.createElement('span');
    bodyCol.className = 'wb-model-opt-body';
    const titleSpan = doc.createElement('span');
    titleSpan.className = 'wb-model-opt-label';
    titleSpan.textContent = opt.label;
    bodyCol.appendChild(titleSpan);

    if (opt.description) {
      const desc = doc.createElement('span');
      desc.className = 'wb-model-opt-desc';
      desc.textContent = opt.description;
      bodyCol.appendChild(desc);
    }

    item.append(checkCol, bodyCol);
    item.addEventListener('click', (e) => {
      e.stopPropagation();
      triggerSelection(opt);
    });
    return item;
  }

  function renderSubmenuPopover(
    groupName: string,
    items: readonly ModelPickerOptionInfo[],
    triggerRow: HTMLButtonElement,
    focusActive = false,
  ): void {
    clearSubmenuCloseTimer();
    if (!popoverEl || !menuOpen) return;

    if (submenuPopoverEl) {
      submenuPopoverEl.remove();
      submenuPopoverEl = null;
    }

    openSubmenuGroup = groupName;
    for (const trig of Array.from(
      popoverEl.querySelectorAll<HTMLButtonElement>('[data-testid="wb-composer-model-submenu-trigger"]'),
    )) {
      const active = trig === triggerRow;
      trig.classList.toggle('active', active);
      trig.setAttribute('aria-expanded', String(active));
    }

    const subPop = doc.createElement('div');
    subPop.className = 'wb-model-popover wb-model-submenu-popover';
    subPop.dataset.testid = 'wb-composer-model-submenu';
    subPop.dataset.submenuGroup = groupName;
    subPop.setAttribute('role', 'menu');
    subPop.setAttribute('aria-label', groupName);

    subPop.addEventListener('mouseenter', () => clearSubmenuCloseTimer());
    subPop.addEventListener('mouseleave', () => scheduleCloseSubmenu(170));

    let activeBtn: HTMLButtonElement | null = null;
    let firstBtn: HTMLButtonElement | null = null;
    for (const subOpt of items) {
      const row = createOptionRow(subOpt, {
        testid: 'wb-composer-model-suboption',
        isSub: true,
      });
      row.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowLeft' || e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          closeSubmenu();
          triggerRow.focus();
        }
      });
      if (!firstBtn) firstBtn = row;
      if (subOpt.selected) activeBtn = row;
      subPop.appendChild(row);
    }

    doc.body.appendChild(subPop);
    submenuPopoverEl = subPop;

    const popRect = popoverEl.getBoundingClientRect();
    const trigRect = triggerRow.getBoundingClientRect();
    const subW = subPop.offsetWidth || 196;
    const subH = subPop.offsetHeight || Math.max(120, items.length * 48 + 12);
    const gap = 6;
    const winW = window.innerWidth || doc.documentElement?.clientWidth || 1280;
    const winH = window.innerHeight || doc.documentElement?.clientHeight || 800;

    // Prefer opening to the right like Gemini Web; auto-flip left if near the viewport edge.
    const fitsRight = popRect.right + gap + subW <= winW - 8;
    const rawLeft = fitsRight ? popRect.right + gap : popRect.left - subW - gap;
    const left = Math.max(8, Math.min(rawLeft, winW - subW - 8));

    // Align submenu vertically near trigger row, adapting to downward vs upward main popover placement.
    const rawTop =
      popoverEl.dataset.placement === 'bottom'
        ? trigRect.top - 6
        : Math.max(trigRect.bottom + 6, popRect.bottom) - subH;
    const top = Math.max(8, Math.min(rawTop, winH - subH - 8));

    subPop.style.left = `${Math.round(left)}px`;
    subPop.style.top = `${Math.round(top)}px`;
    subPop.dataset.side = fitsRight ? 'right' : 'left';

    if (focusActive) {
      (activeBtn ?? firstBtn)?.focus();
    }
  }

  function renderPopover(anchorBtn: HTMLButtonElement): void {
    const previouslyOpenGroup = openSubmenuGroup;
    closeSubmenu();
    if (popoverEl) {
      popoverEl.remove();
      popoverEl = null;
    }
    if (!menuOpen) return;

    const pop = doc.createElement('div');
    pop.className = 'wb-model-popover';
    pop.dataset.testid = 'wb-composer-model-menu';
    pop.setAttribute('role', 'menu');

    const hierarchical = normalizeModelPickerHierarchy(snapshot.options, snapshot.currentLabel);
    const primaryOptions = hierarchical.filter((o) => !o.submenuParent);
    const subGroups = new Map<string, ModelPickerOptionInfo[]>();
    for (const opt of hierarchical) {
      if (opt.submenuParent) {
        const list = subGroups.get(opt.submenuParent) ?? [];
        list.push(opt);
        subGroups.set(opt.submenuParent, list);
      }
    }

    let reopenTrigger: { groupName: string; items: ModelPickerOptionInfo[]; el: HTMLButtonElement } | null = null;

    if (loading && primaryOptions.length === 0) {
      const hint = doc.createElement('div');
      hint.className = 'wb-model-popover-empty';
      hint.textContent = '正在同步模型列表…';
      pop.appendChild(hint);
    } else if (primaryOptions.length === 0) {
      const hint = doc.createElement('div');
      hint.className = 'wb-model-popover-empty';
      const currentDisplay = snapshot.currentLabel
        ? formatModelDisplayLabel(
            resolveModelDisplayLabel(
              snapshot.currentLabel,
              snapshot.options,
              desiredSelection?.submenuLabel,
            ),
          ) || snapshot.currentLabel
        : '';
      hint.textContent = currentDisplay
        ? `当前模型：${currentDisplay}（未检测到更多选项）`
        : `未检测到左侧 ${activePlatformLabel} 模型选择器，请确认已打开对应页面并加载完成`;
      pop.appendChild(hint);
    } else {
      for (const opt of primaryOptions) {
        const row = createOptionRow(opt, { testid: 'wb-composer-model-option' });
        row.addEventListener('mouseenter', () => {
          if (openSubmenuGroup) {
            scheduleCloseSubmenu(140);
          }
        });
        pop.appendChild(row);
      }

      if (subGroups.size > 0) {
        const divider = doc.createElement('div');
        divider.className = 'wb-model-popover-divider';
        pop.appendChild(divider);

        for (const [groupName, items] of subGroups.entries()) {
          const activeSub = items.find((i) => i.selected);
          const trig = doc.createElement('button');
          trig.type = 'button';
          trig.className = 'wb-model-submenu-trigger';
          trig.dataset.testid = 'wb-composer-model-submenu-trigger';
          trig.dataset.submenuGroup = groupName;
          trig.setAttribute('role', 'menuitem');
          trig.setAttribute('aria-haspopup', 'menu');
          trig.setAttribute('aria-expanded', 'false');

          const labelSpan = doc.createElement('span');
          labelSpan.className = 'wb-model-submenu-trigger-label';
          labelSpan.textContent = groupName;

          const rightWrap = doc.createElement('span');
          rightWrap.className = 'wb-model-submenu-trigger-right';
          if (activeSub) {
            const valSpan = doc.createElement('span');
            valSpan.className = 'wb-model-submenu-trigger-value';
            valSpan.textContent = activeSub.label;
            rightWrap.appendChild(valSpan);
          }
          const arrowSpan = doc.createElement('span');
          arrowSpan.className = 'wb-model-submenu-arrow';
          arrowSpan.setAttribute('aria-hidden', 'true');
          arrowSpan.textContent = '▸';
          rightWrap.appendChild(arrowSpan);

          trig.append(labelSpan, rightWrap);

          trig.addEventListener('mouseenter', () => {
            renderSubmenuPopover(groupName, items, trig, false);
          });
          trig.addEventListener('mouseleave', () => {
            scheduleCloseSubmenu(170);
          });
          trig.addEventListener('click', (e) => {
            e.stopPropagation();
            if (openSubmenuGroup === groupName && submenuPopoverEl) {
              closeSubmenu();
            } else {
              renderSubmenuPopover(groupName, items, trig, false);
            }
          });
          trig.addEventListener('keydown', (e) => {
            if (e.key === 'ArrowRight' || e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              e.stopPropagation();
              renderSubmenuPopover(groupName, items, trig, true);
            } else if (e.key === 'ArrowLeft') {
              e.preventDefault();
              e.stopPropagation();
              closeSubmenu();
            }
          });

          if (previouslyOpenGroup === groupName) {
            reopenTrigger = { groupName, items, el: trig };
          }
          pop.appendChild(trig);
        }
      }
    }

    doc.body.appendChild(pop);
    popoverEl = pop;

    const r = anchorBtn.getBoundingClientRect();
    const winW = window.innerWidth || doc.documentElement?.clientWidth || 1280;
    const winH = window.innerHeight || doc.documentElement?.clientHeight || 800;
    const popW = pop.offsetWidth || 236;
    const popH = pop.offsetHeight || 160;
    const left = Math.max(8, Math.min(r.right - popW, winW - popW - 8));
    const spaceAbove = r.top - 8;
    const spaceBelow = winH - r.bottom - 8;
    let top: number;
    let placement: 'top' | 'bottom' = 'top';
    if (spaceAbove >= popH + 6) {
      top = r.top - popH - 6;
      placement = 'top';
    } else if (spaceBelow >= popH + 6) {
      top = r.bottom + 6;
      placement = 'bottom';
    } else if (spaceBelow > spaceAbove) {
      top = Math.max(8, Math.min(r.bottom + 6, winH - popH - 8));
      placement = 'bottom';
    } else {
      top = Math.max(8, r.top - popH - 6);
      placement = 'top';
    }
    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(top)}px`;
    pop.dataset.placement = placement;

    activeAnchorBtn = anchorBtn;
    const mainBtn = getLiveModelButton();
    if (mainBtn && mainBtn !== anchorBtn && !isReadOnly()) {
      mainBtn.setAttribute('aria-expanded', 'false');
    }
    for (const trig of externalTriggers) {
      if (trig !== anchorBtn && trig.isConnected && !isReadOnly()) {
        trig.setAttribute('aria-expanded', 'false');
      }
    }
    anchorBtn.setAttribute('aria-expanded', 'true');

    if (reopenTrigger) {
      renderSubmenuPopover(reopenTrigger.groupName, reopenTrigger.items, reopenTrigger.el, false);
    }
  }

  function createModelButton(opts?: { testid?: string; className?: string }): HTMLButtonElement {
    const btn = doc.createElement('button');
    btn.type = 'button';
    btn.className = `wb-btn wb-btn-ghost wb-composer-model-btn ${opts?.className ?? ''}`.trim();
    btn.dataset.testid = opts?.testid ?? 'wb-composer-model-btn';
    btn.title = '切换模型（运行中也可随时修改，将在下一轮请求前自动生效）';

    const labelSpan = doc.createElement('span');
    labelSpan.className = 'wb-composer-model-label';
    const chevronSpan = doc.createElement('span');
    chevronSpan.className = 'wb-composer-model-chevron';
    chevronSpan.setAttribute('aria-hidden', 'true');
    chevronSpan.textContent = '▾';
    btn.append(labelSpan, chevronSpan);

    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (isReadOnly()) {
        closePopover();
        return;
      }
      if (menuOpen && activeAnchorBtn === btn) {
        closePopover();
        return;
      }
      menuOpen = true;
      activeAnchorBtn = btn;
      const hasCachedPrimary = snapshot.options.some((o) => !o.submenuParent);
      // If we already fetched or hydrated the model list, open immediately without blocking on left page!
      if (hasFetchedFullMenu && hasCachedPrimary) {
        loading = false;
        renderPopover(btn);
        return;
      }
      loading = !hasCachedPrimary;
      renderPopover(btn);
      const mySeq = selectionSeq;
      void controller
        .fetchModelPicker(true)
        .then((fresh) => {
          if (!fresh || mySeq !== selectionSeq) return;
          if (fresh.readOnly || readOnlyMode) {
            closePopover();
            snapshot = {
              currentLabel: fresh.currentLabel ?? snapshot.currentLabel,
              options: [],
              readOnly: true,
              ...(fresh.currentLabel
                ? fresh.modelId
                  ? { modelId: fresh.modelId }
                  : {}
                : snapshot.modelId
                  ? { modelId: snapshot.modelId }
                  : {}),
            };
            return;
          }
          mergeSnapshot(fresh, {
            preserveCurrentLabel: Boolean(
              pendingSelection || needsInitialRestore || selecting || applyingPending,
            ),
          });
        })
        .catch(() => undefined)
        .finally(() => {
          loading = false;
          syncButtonDom();
          const liveBtn = getActiveAnchorButton();
          if (menuOpen && liveBtn && !isReadOnly()) {
            renderPopover(liveBtn);
          }
        });
    });

    return btn;
  }

  let cachedModelBtn: HTMLButtonElement | null = null;

  function renderButtonState(btn: HTMLButtonElement): void {
    const readonly = isReadOnly();
    const labelSpan = btn.querySelector<HTMLElement>('.wb-composer-model-label');
    const nextLabel = readonly
      ? snapshot.currentLabel || '未检测到模型'
      : snapshot.currentLabel || desiredSelection?.currentLabel || '模型';
    const activeSubLabel = readonly
      ? undefined
      : (snapshot.options.find((o) => Boolean(o.submenuParent) && o.selected)?.label ??
        desiredSelection?.submenuLabel);
    const parts = resolveModelDisplayLabel(
      nextLabel,
      readonly ? [] : snapshot.options,
      activeSubLabel,
    );
    const displayName = parts.modelName || nextLabel;
    const displayLevel = readonly && !snapshot.currentLabel ? null : parts.thinkingLevel;
    const renderKey = `${readonly ? 'ro' : 'rw'}\u0000${displayName}\u0000${displayLevel ?? ''}`;
    if (labelSpan && labelSpan.dataset.renderedKey !== renderKey) {
      labelSpan.dataset.renderedKey = renderKey;
      labelSpan.textContent = '';
      const nameSpan = doc.createElement('span');
      nameSpan.className = 'wb-composer-model-name';
      nameSpan.textContent = displayName;
      labelSpan.appendChild(nameSpan);
      if (displayLevel) {
        labelSpan.appendChild(doc.createTextNode(' '));
        const levelSpan = doc.createElement('span');
        levelSpan.className = 'wb-composer-model-level';
        levelSpan.textContent = displayLevel;
        labelSpan.appendChild(levelSpan);
      }
    }
    btn.classList.toggle('has-thinking-level', Boolean(displayLevel));
    btn.classList.toggle('is-readonly', readonly);
    if (readonly) {
      btn.dataset.readonly = 'true';
      btn.setAttribute('aria-disabled', 'true');
      btn.removeAttribute('aria-expanded');
      btn.classList.remove('gcb-ux-pending', 'has-pending-model');
      const fullDisplay =
        formatModelDisplayLabel({ modelName: displayName, thinkingLevel: displayLevel }) || displayName;
      btn.title = snapshot.currentLabel
        ? `当前模型：${fullDisplay}${snapshot.modelId ? ` (${snapshot.modelId})` : ''} · 从 AI Studio 面板读取，暂不支持在此修改`
        : '暂未检测到 AI Studio Run settings 面板中的模型配置（暂不支持在此修改）';
      return;
    }
    delete btn.dataset.readonly;
    btn.removeAttribute('aria-disabled');
    btn.classList.toggle('gcb-ux-pending', selecting || applyingPending);
    btn.classList.toggle('has-pending-model', Boolean(pendingSelection));
    const pendingDisplay = pendingSelection
      ? formatModelDisplayLabel(
          resolveModelDisplayLabel(
            pendingSelection.currentLabel,
            snapshot.options,
            pendingSelection.submenuLabel,
          ),
        ) || pendingSelection.currentLabel
      : '';
    btn.title = pendingSelection
      ? `已选定「${pendingDisplay}」，将在页面空闲或下一轮请求前自动切换生效`
      : '切换模型（运行中也可随时修改，将在下一轮请求前自动生效）';
    const expandedStr = String(menuOpen && activeAnchorBtn === btn);
    if (btn.getAttribute('aria-expanded') !== expandedStr) {
      btn.setAttribute('aria-expanded', expandedStr);
    }
  }

  function syncButtonDom(): void {
    const compRight = root.querySelector<HTMLElement>('.wb-composer-right');
    if (compRight) {
      let btn = compRight.querySelector<HTMLButtonElement>('[data-testid="wb-composer-model-btn"]');
      if (!btn) {
        btn = createModelButton();
        compRight.prepend(btn);
      }
      cachedModelBtn = btn;
      renderButtonState(btn);
    } else {
      cachedModelBtn = null;
    }

    for (const trig of externalTriggers) {
      renderButtonState(trig);
    }
  }

  const onDocClick = (e: MouseEvent) => {
    if (!menuOpen) return;
    const target = e.target as Node | null;
    if (popoverEl && target && popoverEl.contains(target)) return;
    if (submenuPopoverEl && target && submenuPopoverEl.contains(target)) return;
    const btn = getLiveModelButton();
    if (btn && target && btn.contains(target)) return;
    for (const trig of externalTriggers) {
      if (target && trig.contains(target)) return;
    }
    closePopover();
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (!menuOpen || e.key !== 'Escape') return;
    if (submenuPopoverEl) {
      closeSubmenu();
      return;
    }
    closePopover();
  };

  const observer = new MutationObserver(() => {
    if (midRunNoticeVisible && (!noticeEl || !noticeEl.isConnected || !root.contains(noticeEl))) {
      syncNoticeDom();
    }
    if (cachedModelBtn && cachedModelBtn.isConnected && root.contains(cachedModelBtn)) {
      return;
    }
    if (!getLiveModelButton()) {
      syncButtonDom();
    }
  });
  observer.observe(root, { childList: true, subtree: true });
  doc.addEventListener('click', onDocClick);
  doc.addEventListener('keydown', onKeyDown);

  syncButtonDom();

  return {
    updateSnapshot(next: ModelPickerSnapshot) {
      if (readOnlyMode || next.readOnly) {
        const wasAwaitingBaseline = awaitingContextBaseline;
        awaitingContextBaseline = false;
        const prevReadOnlyDisplay = (snapshot.currentLabel || snapshot.modelId || '')
          .replace(/\s+/g, ' ')
          .trim();
        const nextReadOnlyDisplay = (next.currentLabel || next.modelId || '')
          .replace(/\s+/g, ' ')
          .trim();
        const prevReadOnlyKey = (snapshot.modelId || snapshot.currentLabel || '').trim().toLowerCase();
        const nextReadOnlyKey = (next.modelId || next.currentLabel || '').trim().toLowerCase();
        closePopover();
        pendingSelection = null;
        needsInitialRestore = false;
        desiredSelection = null;
        snapshot = {
          currentLabel: next.currentLabel ?? snapshot.currentLabel,
          options: [],
          readOnly: true,
          ...(next.currentLabel
            ? next.modelId
              ? { modelId: next.modelId }
              : {}
            : snapshot.modelId
              ? { modelId: snapshot.modelId }
              : {}),
        };
        if (
          !wasAwaitingBaseline &&
          prevReadOnlyKey &&
          nextReadOnlyKey &&
          prevReadOnlyKey !== nextReadOnlyKey
        ) {
          if (taskRunning) {
            showMidRunNotice();
          }
          if (
            prevReadOnlyDisplay &&
            nextReadOnlyDisplay &&
            prevReadOnlyDisplay.toLowerCase() !== nextReadOnlyDisplay.toLowerCase()
          ) {
            controller.onModelSwitched?.({
              fromModel: prevReadOnlyDisplay,
              toModel: nextReadOnlyDisplay,
              source: 'page',
            });
          }
        }
        syncButtonDom();
        return;
      }
      if (selecting || applyingPending) {
        if (next.options.length > 0) {
          mergeSnapshot(next, { preserveCurrentLabel: true });
        }
        syncButtonDom();
        return;
      }
      const matchOpts = next.options.length > 0 ? next.options : snapshot.options;
      const trustOptions = next.options.length > 0;
      if (pendingSelection) {
        if (
          doesModelLabelMatchSelection(next.currentLabel, pendingSelection, matchOpts, {
            trustOptionSelection: trustOptions,
          })
        ) {
          pendingSelection = null;
          needsInitialRestore = false;
          mergeSnapshot(next);
          const refined = deriveSelectionFromSnapshot(snapshot, desiredSelection);
          if (refined) {
            desiredSelection = refined;
            controller.onSelectionChanged?.(refined, 'restore');
          }
        } else {
          if (next.options.length > 0) {
            mergeSnapshot(next, { preserveCurrentLabel: true });
          }
          if (!next.triggerDisabled && !selecting && !applyingPending) {
            flushPendingSelectionInternal();
          }
        }
      } else if (needsInitialRestore && desiredSelection) {
        if (
          doesModelLabelMatchSelection(next.currentLabel, desiredSelection, matchOpts, {
            trustOptionSelection: trustOptions,
          })
        ) {
          needsInitialRestore = false;
          mergeSnapshot(next);
          const refined = deriveSelectionFromSnapshot(snapshot, desiredSelection);
          if (refined) {
            const changed = !selectionsRoughlyEqual(refined, desiredSelection);
            desiredSelection = refined;
            if (changed) {
              controller.onSelectionChanged?.(refined, 'restore');
            }
          }
        } else if (!next.triggerDisabled) {
          pendingSelection = desiredSelection;
          if (next.options.length > 0) {
            mergeSnapshot(next, { preserveCurrentLabel: true });
          }
          flushPendingSelectionInternal();
        } else if (next.options.length > 0) {
          mergeSnapshot(next, { preserveCurrentLabel: true });
        }
      } else {
        const wasAwaitingBaseline = awaitingContextBaseline;
        awaitingContextBaseline = false;
        const prevLabel = snapshot.currentLabel;
        const prevDisplay = formatCleanModelDisplay(prevLabel, desiredSelection?.submenuLabel);
        const prevDisplayKey = prevDisplay.toLowerCase();
        mergeSnapshot(next);
        if (
          !selecting &&
          !applyingPending &&
          next.currentLabel &&
          next.currentLabel !== prevLabel
        ) {
          const derived = deriveSelectionFromSnapshot(snapshot, desiredSelection);
          const nextDisplay = formatCleanModelDisplay(
            derived?.currentLabel ?? next.currentLabel,
            derived?.submenuLabel,
          );
          const nextDisplayKey = nextDisplay.toLowerCase();
          if (
            !wasAwaitingBaseline &&
            prevDisplayKey &&
            nextDisplayKey &&
            prevDisplayKey !== nextDisplayKey
          ) {
            if (taskRunning) {
              showMidRunNotice();
            }
            controller.onModelSwitched?.({
              fromModel: prevDisplay,
              toModel: nextDisplay,
              source: 'page',
            });
          }
          if (derived && !selectionsRoughlyEqual(derived, desiredSelection)) {
            desiredSelection = derived;
            controller.onSelectionChanged?.(derived, wasAwaitingBaseline ? 'baseline' : 'page');
          }
        }
      }
      syncButtonDom();
      if (menuOpen) {
        const btn = getActiveAnchorButton();
        if (btn) renderPopover(btn);
      }
    },
    refreshNow(refreshOpts?: { restoreSaved?: boolean }) {
      const mySeq = selectionSeq;
      if (isReadOnly()) {
        closePopover();
        pendingSelection = null;
        needsInitialRestore = false;
        void controller
          .fetchModelPicker(false)
          .then((fresh) => {
            if (!fresh || mySeq !== selectionSeq) return;
            awaitingContextBaseline = false;
            snapshot = {
              currentLabel: fresh.currentLabel ?? snapshot.currentLabel,
              options: [],
              readOnly: true,
              ...(fresh.currentLabel
                ? fresh.modelId
                  ? { modelId: fresh.modelId }
                  : {}
                : snapshot.modelId
                  ? { modelId: snapshot.modelId }
                  : {}),
            };
            syncButtonDom();
          })
          .catch(() => undefined);
        return;
      }
      if (refreshOpts?.restoreSaved === false) {
        needsInitialRestore = false;
      } else if (refreshOpts?.restoreSaved && desiredSelection) {
        needsInitialRestore = true;
      }
      const shouldInspectMenu = !hasFetchedFullMenu;
      void controller
        .fetchModelPicker(shouldInspectMenu)
        .then((fresh) => {
          if (!fresh || mySeq !== selectionSeq) return;
          if (fresh.readOnly || readOnlyMode) {
            closePopover();
            pendingSelection = null;
            needsInitialRestore = false;
            desiredSelection = null;
            snapshot = {
              currentLabel: fresh.currentLabel ?? snapshot.currentLabel,
              options: [],
              readOnly: true,
              ...(fresh.currentLabel
                ? fresh.modelId
                  ? { modelId: fresh.modelId }
                  : {}
                : snapshot.modelId
                  ? { modelId: snapshot.modelId }
                  : {}),
            };
            syncButtonDom();
            return;
          }
          if (selecting || applyingPending) {
            if (fresh.options.length > 0) {
              mergeSnapshot(fresh, { preserveCurrentLabel: true });
            }
            syncButtonDom();
            return;
          }
          const optsForMatch = fresh.options.length > 0 ? fresh.options : snapshot.options;
          const trustFreshOpts = fresh.options.length > 0;
          if (pendingSelection) {
            if (
              doesModelLabelMatchSelection(fresh.currentLabel, pendingSelection, optsForMatch, {
                trustOptionSelection: trustFreshOpts,
              })
            ) {
              pendingSelection = null;
              needsInitialRestore = false;
              mergeSnapshot(fresh);
            } else {
              mergeSnapshot(fresh, { preserveCurrentLabel: true });
              if (!fresh.triggerDisabled) {
                flushPendingSelectionInternal();
              }
            }
            syncButtonDom();
            return;
          }

          if (needsInitialRestore && desiredSelection) {
            if (
              doesModelLabelMatchSelection(fresh.currentLabel, desiredSelection, optsForMatch, {
                trustOptionSelection: trustFreshOpts,
              })
            ) {
              needsInitialRestore = false;
              mergeSnapshot(fresh);
              const refined = deriveSelectionFromSnapshot(snapshot, desiredSelection);
              if (refined) {
                const changed = !selectionsRoughlyEqual(refined, desiredSelection);
                desiredSelection = refined;
                if (changed) {
                  controller.onSelectionChanged?.(refined, 'restore');
                }
              }
            } else {
              mergeSnapshot(fresh, { preserveCurrentLabel: true });
              pendingSelection = desiredSelection;
              if (!fresh.triggerDisabled) {
                flushPendingSelectionInternal();
              }
            }
            syncButtonDom();
            return;
          }

          awaitingContextBaseline = false;
          if (fresh.currentLabel || fresh.options.length > 0) {
            mergeSnapshot(fresh);
            // Not restoring a saved model (e.g. focusing a conversation that has no recorded model):
            // adopt the page's own model as this conversation's baseline.
            if (!fresh.triggerDisabled) {
              const baseline = deriveSelectionFromSnapshot(snapshot, desiredSelection);
              if (baseline) {
                desiredSelection = baseline;
                controller.onSelectionChanged?.(baseline, 'baseline');
              }
            }
            syncButtonDom();
          }
        })
        .catch(() => undefined);
    },
    setPersistedContext(ctx) {
      if (typeof ctx.platformLabel === 'string' && ctx.platformLabel.trim()) {
        activePlatformLabel = ctx.platformLabel.trim();
      }
      const prevReadOnly = readOnlyMode;
      if (ctx.readOnly !== undefined) {
        readOnlyMode = Boolean(ctx.readOnly);
      }
      if (readOnlyMode) {
        closePopover();
        hideMidRunNotice();
        desiredSelection = null;
        pendingSelection = null;
        needsInitialRestore = false;
        hasFetchedFullMenu = false;
        if (!prevReadOnly || ctx.selection === null) {
          snapshot = { currentLabel: null, options: [], readOnly: true };
        } else {
          snapshot = { ...snapshot, options: [], readOnly: true };
        }
        syncButtonDom();
        return;
      }
      if (prevReadOnly) {
        hasFetchedFullMenu = false;
        snapshot = { currentLabel: null, options: [] };
      }
      const hasIncomingSelection = ctx.selection !== undefined;
      if (ctx.options && ctx.options.length > 0 && !hasFetchedFullMenu) {
        snapshot = {
          currentLabel: snapshot.currentLabel ?? ctx.selection?.currentLabel ?? null,
          options: normalizeModelPickerHierarchy(
            ctx.options,
            snapshot.currentLabel ?? ctx.selection?.currentLabel ?? null,
            { syncSelectionFromLabel: true },
          ),
        };
      }
      if (hasIncomingSelection && !selecting && !pendingSelection) {
        if (ctx.selection) {
          desiredSelection = ctx.selection;
          if (!snapshot.currentLabel || ctx.restoreOnNextSync) {
            applyOptimisticSelectionToSnapshot(ctx.selection);
          }
          if (ctx.restoreOnNextSync) {
            needsInitialRestore = true;
          } else if (ctx.restoreOnNextSync === false) {
            needsInitialRestore = false;
          }
        } else {
          desiredSelection = null;
          needsInitialRestore = false;
        }
      } else if (ctx.restoreOnNextSync === false) {
        needsInitialRestore = false;
      }
      syncButtonDom();
      if (menuOpen) {
        const btn = getActiveAnchorButton();
        if (btn) renderPopover(btn);
      }
    },
    setTaskRunning(
      running: boolean,
      contextKey?: string | null,
      opts?: { isRouteUpgrade?: boolean },
    ) {
      const nextRunning = Boolean(running);
      if (contextKey !== undefined && contextKey !== taskContextKey) {
        const prevKey = taskContextKey;
        taskContextKey = contextKey;
        hideMidRunNotice();
        if (prevKey !== null && contextKey !== null) {
          const [prevPlat, prevTab, ...prevRest] = prevKey.split(':');
          const [nextPlat, nextTab, ...nextRest] = contextKey.split(':');
          const prevConv = prevRest.join(':');
          const nextConv = nextRest.join(':');
          const isSameTabRouteUpgrade =
            opts?.isRouteUpgrade !== undefined
              ? Boolean(opts.isRouteUpgrade)
              : prevPlat === nextPlat &&
                prevTab === nextTab &&
                (prevConv === 'conv:new' || prevConv.endsWith(':conv:new')) &&
                Boolean(nextConv && nextConv !== 'conv:new' && !nextConv.endsWith(':conv:new'));
          if (!isSameTabRouteUpgrade) {
            selectionSeq += 1;
            selecting = false;
            applyingPending = false;
            pendingSelection = null;
            needsInitialRestore = false;
            if (Boolean(snapshot.currentLabel || snapshot.modelId)) {
              awaitingContextBaseline = true;
            }
          }
        }
      }
      taskRunning = nextRunning;
      if (!taskRunning) {
        hideMidRunNotice();
      }
    },
    flushPendingSelection() {
      if (isReadOnly()) return;
      flushPendingSelectionInternal();
    },
    createInlineTriggerButton(triggerOpts) {
      const btn = createModelButton({
        testid: triggerOpts?.testid ?? 'wb-inline-edit-model-btn',
        className: triggerOpts?.className,
      });
      externalTriggers.add(btn);
      renderButtonState(btn);
      return {
        button: btn,
        dispose() {
          if (activeAnchorBtn === btn) {
            closePopover();
          }
          externalTriggers.delete(btn);
        },
      };
    },
    getDesiredSelection() {
      if (isReadOnly()) return null;
      const base = pendingSelection ?? desiredSelection ?? deriveSelectionFromSnapshot(snapshot, null);
      if (!base) return null;
      const cleanLabel = formatCleanModelDisplay(base.currentLabel, base.submenuLabel);
      return {
        ...base,
        ...(cleanLabel ? { currentLabel: cleanLabel } : {}),
      };
    },
    getCurrentDisplayLabel() {
      if (isReadOnly()) {
        const ro = (snapshot.currentLabel || snapshot.modelId || '').replace(/\s+/g, ' ').trim();
        return ro || null;
      }
      const activeSub =
        snapshot.options.find((o) => Boolean(o.submenuParent) && o.selected)?.label ??
        pendingSelection?.submenuLabel ??
        desiredSelection?.submenuLabel;
      const raw =
        pendingSelection?.currentLabel ??
        snapshot.currentLabel ??
        desiredSelection?.currentLabel ??
        null;
      const clean = formatCleanModelDisplay(raw, activeSub);
      return clean || null;
    },
    isMenuOpen() {
      return menuOpen;
    },
    closeMenu() {
      closePopover();
    },
    dispose() {
      closePopover();
      externalTriggers.clear();
      hideMidRunNotice();
      observer.disconnect();
      doc.removeEventListener('click', onDocClick);
      doc.removeEventListener('keydown', onKeyDown);
    },
  };
}
