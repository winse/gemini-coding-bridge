import { QueuedFollowUpMessage } from '../../storage/indexeddb';
import {
  attachWorkbenchTooltipListeners,
  createFloatingTooltipController,
  createTopbarToolItem,
  FloatingTooltipController,
  TopbarToolItemOptions,
} from './floating-tooltip';
import {
  closeHandoffPopover,
  dispatchLessonSave,
  handleHandoffLampClick,
  LampSuggestionsResolution,
  renderHandoffPopover,
  resolveLampSuggestions,
  syncHandoffLampRail,
} from './handoff-lamp-popover';
import {
  closeApprovalPopover,
  closeModePopover,
  renderApprovalPopover,
  renderModePopover,
  selectApprovalPolicy,
  selectComposerMode,
  toggleApprovalPopover,
  toggleModePopover,
} from './mode-approval-popovers';
import {
  closeQueueMoreMenu,
  editQueuedItemInComposer,
  renderQueueMoreMenu,
  toggleQueueMoreMenu,
} from './queue-more-popover';
import {
  COMPOSER_MODE_OPTIONS,
  ComposerModeOption,
  createWorkbenchPopoversStore,
  getComposerModeOption,
  getEffectiveComposerMode,
  iconForApprovalPolicy,
  syncOptimisticModeOnStateUpdate,
  WorkbenchPopoversControllerCallbacks,
  WorkbenchPopoversDeps,
  WorkbenchPopoversStore,
} from './types';

export function closeAllFloatingPopovers(
  store: WorkbenchPopoversStore,
  deps: Pick<WorkbenchPopoversDeps, 'root' | 'getHandoffLampBtn'>,
): void {
  closeModePopover(store, deps.root);
  closeApprovalPopover(store, deps.root);
  closeHandoffPopover(store, deps);
  closeQueueMoreMenu(store, deps.root);
}

export function hasAnyOpenFloatingPopover(store: WorkbenchPopoversStore): boolean {
  return (
    store.modeMenuOpen ||
    store.approvalMenuOpen ||
    store.handoffPopoverOpen ||
    store.openQueueMenuId !== null
  );
}

export function handleOutsideFloatingPopoversClick(
  store: WorkbenchPopoversStore,
  deps: WorkbenchPopoversDeps,
  target: Node | null,
): void {
  if (store.modeMenuOpen) {
    const mBtn = deps.root.querySelector('[data-testid="wb-mode-picker-btn"]');
    if (
      !(store.modePopoverEl && target && store.modePopoverEl.contains(target)) &&
      !(mBtn && target && mBtn.contains(target))
    ) {
      closeModePopover(store, deps.root);
    }
  }
  if (store.approvalMenuOpen) {
    const btn = deps.root.querySelector('[data-testid="wb-approval-policy-btn"]');
    if (
      !(store.approvalPopoverEl && target && store.approvalPopoverEl.contains(target)) &&
      !(btn && target && btn.contains(target))
    ) {
      closeApprovalPopover(store, deps.root);
    }
  }
  if (store.handoffPopoverOpen) {
    const hBtn =
      deps.getHandoffLampBtn() ??
      deps.root.querySelector('[data-testid="wb-handoff-lamp-btn"]');
    if (
      !(store.handoffPopoverEl && target && store.handoffPopoverEl.contains(target)) &&
      !(hBtn && target && hBtn.contains(target))
    ) {
      closeHandoffPopover(store, deps);
      deps.render();
    }
  }
  if (store.openQueueMenuId !== null) {
    const hitMore =
      target instanceof HTMLElement &&
      Boolean(target.closest('[data-testid="wb-queued-msg-more"]'));
    if (
      !(store.queueMenuPopoverEl && target && store.queueMenuPopoverEl.contains(target)) &&
      !hitMore
    ) {
      closeQueueMoreMenu(store, deps.root);
    }
  }
}

export function handleEscapeFloatingPopovers(
  store: WorkbenchPopoversStore,
  deps: Pick<WorkbenchPopoversDeps, 'root' | 'getHandoffLampBtn'>,
): { closedAny: boolean; closedHandoff: boolean } {
  const closedHandoff = store.handoffPopoverOpen;
  const closedAny = hasAnyOpenFloatingPopover(store);
  if (store.modeMenuOpen) closeModePopover(store, deps.root);
  if (store.approvalMenuOpen) closeApprovalPopover(store, deps.root);
  if (store.handoffPopoverOpen) closeHandoffPopover(store, deps);
  if (store.openQueueMenuId !== null) closeQueueMoreMenu(store, deps.root);
  return { closedAny, closedHandoff };
}

export function reanchorFloatingPopoversOnResize(
  store: WorkbenchPopoversStore,
  deps: WorkbenchPopoversDeps,
): void {
  if (store.modeMenuOpen) {
    const mBtn = deps.root.querySelector<HTMLButtonElement>('[data-testid="wb-mode-picker-btn"]');
    if (mBtn) renderModePopover(store, deps, mBtn);
  }
  if (store.approvalMenuOpen) {
    const aBtn = deps.root.querySelector<HTMLButtonElement>(
      '[data-testid="wb-approval-policy-btn"]',
    );
    if (aBtn) renderApprovalPopover(store, deps, aBtn);
  }
  if (store.handoffPopoverOpen) {
    const hBtn =
      deps.getHandoffLampBtn() ??
      deps.root.querySelector<HTMLButtonElement>('[data-testid="wb-handoff-lamp-btn"]');
    if (hBtn) renderHandoffPopover(store, deps, hBtn);
  }
}

export function reanchorFloatingPopoversAfterRender(
  store: WorkbenchPopoversStore,
  deps: WorkbenchPopoversDeps,
  params: {
    shouldRebuildComposer: boolean;
    followUpQueue: readonly QueuedFollowUpMessage[];
  },
): void {
  const { shouldRebuildComposer, followUpQueue } = params;
  if (store.modeMenuOpen) {
    const mBtn = deps.root.querySelector<HTMLButtonElement>('[data-testid="wb-mode-picker-btn"]');
    if (mBtn) {
      if (shouldRebuildComposer || !store.modePopoverEl || !store.modePopoverEl.isConnected) {
        renderModePopover(store, deps, mBtn);
      }
    } else {
      closeModePopover(store, deps.root);
    }
  }
  if (store.approvalMenuOpen) {
    const aBtn = deps.root.querySelector<HTMLButtonElement>(
      '[data-testid="wb-approval-policy-btn"]',
    );
    if (aBtn) {
      if (
        shouldRebuildComposer ||
        !store.approvalPopoverEl ||
        !store.approvalPopoverEl.isConnected
      ) {
        renderApprovalPopover(store, deps, aBtn);
      }
    } else {
      closeApprovalPopover(store, deps.root);
    }
  }
  if (store.openQueueMenuId !== null) {
    const matchedItem = followUpQueue.find((q) => q.id === store.openQueueMenuId);
    const mBtn = matchedItem
      ? Array.from(
          deps.root.querySelectorAll<HTMLButtonElement>('[data-testid="wb-queued-msg-more"]'),
        ).find((b) => b.dataset.queueId === matchedItem.id) ?? null
      : null;
    if (matchedItem && mBtn) {
      if (
        shouldRebuildComposer ||
        !store.queueMenuPopoverEl ||
        !store.queueMenuPopoverEl.isConnected
      ) {
        renderQueueMoreMenu(store, deps, matchedItem, mBtn);
      }
    } else {
      closeQueueMoreMenu(store, deps.root);
    }
  }
}

export {
  attachWorkbenchTooltipListeners,
  closeApprovalPopover,
  closeHandoffPopover,
  closeModePopover,
  closeQueueMoreMenu,
  COMPOSER_MODE_OPTIONS,
  type ComposerModeOption,
  createFloatingTooltipController,
  createTopbarToolItem,
  createWorkbenchPopoversStore,
  dispatchLessonSave,
  editQueuedItemInComposer,
  type FloatingTooltipController,
  getComposerModeOption,
  getEffectiveComposerMode,
  handleHandoffLampClick,
  iconForApprovalPolicy,
  type LampSuggestionsResolution,
  renderApprovalPopover,
  renderHandoffPopover,
  renderModePopover,
  renderQueueMoreMenu,
  resolveLampSuggestions,
  selectApprovalPolicy,
  selectComposerMode,
  syncHandoffLampRail,
  syncOptimisticModeOnStateUpdate,
  toggleApprovalPopover,
  toggleModePopover,
  toggleQueueMoreMenu,
  type TopbarToolItemOptions,
  type WorkbenchPopoversControllerCallbacks,
  type WorkbenchPopoversDeps,
  type WorkbenchPopoversStore,
};
