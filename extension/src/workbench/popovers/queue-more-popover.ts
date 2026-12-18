import { QueuedFollowUpMessage } from '../../storage/indexeddb';
import { FollowUpBehavior } from '../../storage/preferences';
import { createWorkbenchIcon, WorkbenchIconName } from '../icons';
import { el } from '../inspector';
import { closeHandoffPopover } from './handoff-lamp-popover';
import { closeApprovalPopover, closeModePopover } from './mode-approval-popovers';
import { WorkbenchPopoversDeps, WorkbenchPopoversStore } from './types';

export function closeQueueMoreMenu(
  store: WorkbenchPopoversStore,
  root: HTMLElement,
): void {
  store.openQueueMenuId = null;
  if (store.queueMenuPopoverEl) {
    store.queueMenuPopoverEl.remove();
    store.queueMenuPopoverEl = null;
  }
  for (const btn of Array.from(
    root.querySelectorAll<HTMLButtonElement>('[data-testid="wb-queued-msg-more"]'),
  )) {
    btn.setAttribute('aria-expanded', 'false');
    btn.classList.remove('active');
  }
}

export function editQueuedItemInComposer(
  store: WorkbenchPopoversStore,
  deps: WorkbenchPopoversDeps,
  item: QueuedFollowUpMessage,
): void {
  closeQueueMoreMenu(store, deps.root);
  const currentDraft = deps.getDraftText();
  deps.setDraftText(currentDraft.trim() ? `${item.text}\n${currentDraft}` : item.text);
  void deps.controller
    .deleteQueuedFollowUp?.(item.id)
    .catch((err) => deps.showToast(err instanceof Error ? err.message : String(err)));
  deps.render();
  if (item.images && item.images.length > 0) {
    deps.controller.restoreComposerImages?.(item.images);
  }
  const ta = deps.root.querySelector<HTMLTextAreaElement>('[data-testid="wb-composer-input"]');
  if (ta) {
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
  }
}

export function renderQueueMoreMenu(
  store: WorkbenchPopoversStore,
  deps: WorkbenchPopoversDeps,
  item: QueuedFollowUpMessage,
  anchorBtn: HTMLButtonElement,
): void {
  if (store.queueMenuPopoverEl) {
    store.queueMenuPopoverEl.remove();
    store.queueMenuPopoverEl = null;
  }
  if (store.openQueueMenuId !== item.id || !anchorBtn.isConnected) return;

  const currentBehavior: FollowUpBehavior =
    deps.getState()?.preferences.followUpBehavior ?? 'queue';
  const menu = el('div', 'wb-queue-more-menu') as HTMLDivElement;
  menu.dataset.testid = 'wb-queued-more-menu';
  menu.setAttribute('role', 'menu');

  const mkItem = (
    icon: WorkbenchIconName,
    label: string,
    testid: string,
    onClick: () => void,
  ): HTMLButtonElement => {
    const btn = el('button', 'wb-queue-menu-item') as HTMLButtonElement;
    btn.type = 'button';
    btn.dataset.testid = testid;
    btn.setAttribute('role', 'menuitem');
    btn.append(createWorkbenchIcon(icon, 'wb-svg-icon'), el('span', undefined, label));
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      closeQueueMoreMenu(store, deps.root);
      onClick();
    });
    return btn;
  };

  menu.appendChild(
    mkItem('pencil', '编辑消息', 'wb-queued-menu-edit', () => {
      editQueuedItemInComposer(store, deps, item);
    }),
  );

  const nextBehavior: FollowUpBehavior = currentBehavior === 'queue' ? 'steer' : 'queue';
  menu.appendChild(
    mkItem(
      'list-return',
      currentBehavior === 'queue' ? '关闭排队' : '开启排队',
      'wb-queued-menu-toggle-queue',
      () => {
        void deps.controller
          .updatePreferences({ followUpBehavior: nextBehavior })
          .then(() =>
            deps.showToast(
              nextBehavior === 'steer'
                ? '已关闭默认排队：运行中 Enter 将直接插队（Ctrl+Enter 可临时排队）。'
                : '已开启默认排队：运行中 Enter 将加入队列（Ctrl+Enter 可直接插队）。',
            ),
          )
          .catch((err) => deps.showToast(err instanceof Error ? err.message : String(err)));
      },
    ),
  );

  document.body.appendChild(menu);
  store.queueMenuPopoverEl = menu;
  anchorBtn.setAttribute('aria-expanded', 'true');
  anchorBtn.classList.add('active');

  const r = anchorBtn.getBoundingClientRect();
  const winW = window.innerWidth || document.documentElement?.clientWidth || 1280;
  const winH = window.innerHeight || document.documentElement?.clientHeight || 800;
  const menuW = menu.offsetWidth || 168;
  const menuH = menu.offsetHeight || 82;
  const left = Math.max(8, Math.min(r.right - menuW, winW - menuW - 8));
  const preferBelow = r.bottom + 6 + menuH <= winH - 8;
  const top = preferBelow ? r.bottom + 6 : Math.max(8, r.top - menuH - 6);
  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(top)}px`;
}

export function toggleQueueMoreMenu(
  store: WorkbenchPopoversStore,
  deps: WorkbenchPopoversDeps,
  item: QueuedFollowUpMessage,
  anchorBtn: HTMLButtonElement,
): void {
  if (store.openQueueMenuId === item.id && store.queueMenuPopoverEl) {
    closeQueueMoreMenu(store, deps.root);
    return;
  }
  closeModePopover(store, deps.root);
  closeApprovalPopover(store, deps.root);
  closeHandoffPopover(store, deps);
  deps.closeSidebarMenu();
  store.openQueueMenuId = item.id;
  renderQueueMoreMenu(store, deps, item, anchorBtn);
}
