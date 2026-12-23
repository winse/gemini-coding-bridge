import { APPROVAL_POLICY_OPTIONS } from '../../approval/policy-view';
import { PermissionMode } from '../../native/client';
import { ApprovalPolicy } from '../../storage/preferences';
import { createWorkbenchIcon } from '../icons';
import { el } from '../inspector';
import { closeHandoffPopover } from './handoff-lamp-popover';
import { closeQueueMoreMenu } from './queue-more-popover';
import {
  COMPOSER_MODE_OPTIONS,
  getEffectiveComposerMode,
  iconForApprovalPolicy,
  WorkbenchPopoversDeps,
  WorkbenchPopoversStore,
} from './types';

export function closeModePopover(
  store: WorkbenchPopoversStore,
  root: HTMLElement,
): void {
  store.modeMenuOpen = false;
  if (store.modePopoverEl) {
    store.modePopoverEl.remove();
    store.modePopoverEl = null;
  }
  const btn = root.querySelector<HTMLButtonElement>('[data-testid="wb-mode-picker-btn"]');
  if (btn) {
    btn.setAttribute('aria-expanded', 'false');
    btn.classList.remove('open');
  }
}

export function selectComposerMode(
  store: WorkbenchPopoversStore,
  deps: WorkbenchPopoversDeps,
  nextMode: PermissionMode,
): void {
  closeModePopover(store, deps.root);
  const state = deps.getState();
  const curEffective = getEffectiveComposerMode(store, state);
  if (curEffective === nextMode && !store.modePending) return;
  store.optimisticMode = nextMode;
  store.modePending = true;
  deps.render();
  void deps.controller
    .updatePreferences({ mode: nextMode })
    .then(() => {
      store.modePending = false;
      if (deps.getState()?.preferences.mode === nextMode) {
        store.optimisticMode = null;
      }
      deps.render();
    })
    .catch((err) => {
      store.modePending = false;
      store.optimisticMode = null;
      deps.showToast(err instanceof Error ? err.message : String(err));
    });
}

export function renderModePopover(
  store: WorkbenchPopoversStore,
  deps: WorkbenchPopoversDeps,
  anchorBtn: HTMLButtonElement,
): void {
  if (store.modePopoverEl) {
    store.modePopoverEl.remove();
    store.modePopoverEl = null;
  }
  if (!store.modeMenuOpen || !anchorBtn.isConnected) return;

  const currentMode = getEffectiveComposerMode(store, deps.getState());
  const pop = el('div', 'wb-mode-popover') as HTMLDivElement;
  pop.dataset.testid = 'wb-mode-picker-menu';
  pop.setAttribute('role', 'menu');
  pop.setAttribute('aria-label', '选择工作模式');

  for (const opt of COMPOSER_MODE_OPTIONS) {
    const isSelected = currentMode === opt.id;
    const row = el(
      'button',
      `wb-mode-popover-opt ${isSelected ? 'active' : ''}`.trim(),
    ) as HTMLButtonElement;
    row.type = 'button';
    row.dataset.testid = `wb-mode-opt-${opt.id}`;
    row.dataset.mode = opt.id;
    row.setAttribute('role', 'menuitemradio');
    row.setAttribute('aria-checked', String(isSelected));
    row.title = opt.description;

    const iconWrap = el('span', 'wb-mode-popover-icon');
    iconWrap.appendChild(createWorkbenchIcon(opt.icon, 'wb-svg-icon'));

    const labelWrap = el('span', 'wb-mode-popover-main');
    labelWrap.append(
      el('span', 'wb-mode-popover-label', opt.label),
      el('span', 'wb-mode-popover-hint', opt.hint),
    );

    const checkWrap = el('span', 'wb-mode-popover-check');
    if (isSelected) {
      checkWrap.appendChild(createWorkbenchIcon('check', 'wb-svg-icon'));
    }

    row.append(iconWrap, labelWrap, checkWrap);
    row.addEventListener('click', (e) => {
      e.stopPropagation();
      selectComposerMode(store, deps, opt.id);
    });
    pop.appendChild(row);
  }

  document.body.appendChild(pop);
  store.modePopoverEl = pop;
  anchorBtn.setAttribute('aria-expanded', 'true');
  anchorBtn.classList.add('open');

  const r = anchorBtn.getBoundingClientRect();
  const winW = window.innerWidth || document.documentElement?.clientWidth || 1280;
  const popW = pop.offsetWidth || 196;
  const popH = pop.offsetHeight || 128;
  const left = Math.max(8, Math.min(r.left, winW - popW - 8));
  const top = Math.max(8, r.top - popH - 6);
  pop.style.left = `${Math.round(left)}px`;
  pop.style.top = `${Math.round(top)}px`;
}

export function toggleModePopover(
  store: WorkbenchPopoversStore,
  deps: WorkbenchPopoversDeps,
  anchorBtn: HTMLButtonElement,
): void {
  if (store.modeMenuOpen && store.modePopoverEl) {
    closeModePopover(store, deps.root);
    return;
  }
  closeApprovalPopover(store, deps.root);
  closeHandoffPopover(store, deps);
  closeQueueMoreMenu(store, deps.root);
  deps.closeSidebarMenu();
  store.modeMenuOpen = true;
  renderModePopover(store, deps, anchorBtn);
}

export function closeApprovalPopover(
  store: WorkbenchPopoversStore,
  root: HTMLElement,
): void {
  store.approvalMenuOpen = false;
  if (store.approvalPopoverEl) {
    store.approvalPopoverEl.remove();
    store.approvalPopoverEl = null;
  }
  const btn = root.querySelector<HTMLButtonElement>('[data-testid="wb-approval-policy-btn"]');
  if (btn) btn.setAttribute('aria-expanded', 'false');
}

export function selectApprovalPolicy(
  store: WorkbenchPopoversStore,
  deps: WorkbenchPopoversDeps,
  policy: ApprovalPolicy,
): void {
  closeApprovalPopover(store, deps.root);
  const state = deps.getState();
  const curMode = state?.preferences.mode ?? 'agent';
  const hadPending = Boolean(state?.checkpoint?.pendingApproval);
  void deps.controller
    .updatePreferences({ approvalPolicy: policy })
    .then(() => {
      if (policy === 'full_access') {
        if (curMode === 'ask') {
          deps.showToast('已切换为 Full access（当前为 Ask 只读模式，写入与命令仍受限）。');
        } else if (hadPending) {
          deps.showToast('已开启 Full access，正在自动放行当前及后续受控操作。');
        } else {
          deps.showToast('已开启 Full access：将自动放行工作区内编辑、命令与 MCP 工具。');
        }
      } else if (policy === 'smart') {
        deps.showToast('已切换为智能放行：常规操作自动执行，潜在风险仍会弹窗审批。');
      } else {
        deps.showToast('已切换为每次询问：按权限模式请求人工审批。');
      }
    })
    .catch((err) => deps.showToast(err instanceof Error ? err.message : String(err)));
}

export function renderApprovalPopover(
  store: WorkbenchPopoversStore,
  deps: WorkbenchPopoversDeps,
  anchorBtn: HTMLButtonElement,
): void {
  if (store.approvalPopoverEl) {
    store.approvalPopoverEl.remove();
    store.approvalPopoverEl = null;
  }
  if (!store.approvalMenuOpen || !anchorBtn.isConnected) return;

  const state = deps.getState();
  const currentPolicy: ApprovalPolicy = state?.preferences.approvalPolicy ?? 'smart';
  const currentMode: PermissionMode = state?.preferences.mode ?? 'agent';

  const pop = el('div', 'wb-approval-popover') as HTMLDivElement;
  pop.dataset.testid = 'wb-approval-policy-menu';
  pop.setAttribute('role', 'menu');

  const header = el('div', 'wb-approval-popover-head');
  header.append(
    el('span', 'wb-approval-popover-title', '如何审批本地操作？'),
    el('span', 'wb-approval-popover-hint', '保留审计日志'),
  );
  pop.appendChild(header);

  for (const opt of APPROVAL_POLICY_OPTIONS) {
    const isSelected = currentPolicy === opt.id;
    const row = el(
      'button',
      `wb-approval-opt ${opt.danger ? 'is-danger' : ''} ${isSelected ? 'active' : ''}`.trim(),
    ) as HTMLButtonElement;
    row.type = 'button';
    row.dataset.testid = `wb-approval-policy-opt-${opt.id}`;
    row.setAttribute('role', 'menuitemradio');
    row.setAttribute('aria-checked', String(isSelected));

    const iconWrap = el('span', 'wb-approval-opt-icon');
    iconWrap.appendChild(createWorkbenchIcon(iconForApprovalPolicy(opt.id), 'wb-svg-icon'));

    const textWrap = el('span', 'wb-approval-opt-body');
    textWrap.append(
      el('span', 'wb-approval-opt-label', opt.label),
      el('span', 'wb-approval-opt-desc', opt.description),
    );

    const checkWrap = el('span', 'wb-approval-opt-check');
    if (isSelected) {
      checkWrap.appendChild(createWorkbenchIcon('check', 'wb-svg-icon'));
    }

    row.append(iconWrap, textWrap, checkWrap);
    row.addEventListener('click', (e) => {
      e.stopPropagation();
      selectApprovalPolicy(store, deps, opt.id);
    });
    pop.appendChild(row);
  }

  if (currentMode === 'ask') {
    pop.appendChild(
      el(
        'div',
        'wb-approval-popover-foot',
        '当前为 Ask 只读模式：如需修改文件或执行命令，请同时切换至 Edit / Agent。',
      ),
    );
  }

  document.body.appendChild(pop);
  store.approvalPopoverEl = pop;
  anchorBtn.setAttribute('aria-expanded', 'true');

  const r = anchorBtn.getBoundingClientRect();
  const winW = window.innerWidth || document.documentElement?.clientWidth || 1280;
  const popW = pop.offsetWidth || 318;
  const popH = pop.offsetHeight || 200;
  const left = Math.max(8, Math.min(r.left, winW - popW - 8));
  const top = Math.max(8, r.top - popH - 8);
  pop.style.left = `${Math.round(left)}px`;
  pop.style.top = `${Math.round(top)}px`;
}

export function toggleApprovalPopover(
  store: WorkbenchPopoversStore,
  deps: WorkbenchPopoversDeps,
  anchorBtn: HTMLButtonElement,
): void {
  if (store.approvalMenuOpen && store.approvalPopoverEl) {
    closeApprovalPopover(store, deps.root);
    return;
  }
  closeModePopover(store, deps.root);
  closeHandoffPopover(store, deps);
  closeQueueMoreMenu(store, deps.root);
  deps.closeSidebarMenu();
  store.approvalMenuOpen = true;
  renderApprovalPopover(store, deps, anchorBtn);
}
