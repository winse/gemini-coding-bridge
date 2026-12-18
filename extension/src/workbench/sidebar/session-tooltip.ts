import { createWorkbenchIcon } from '../icons';
import { el } from '../inspector/dom-helpers';
import { formatSessionUpdatedLabel } from '../sidebar-model';
import { LeftSidebarStore } from './types';

export interface SidebarSessionTooltipController {
  show(row: HTMLElement): void;
  hide(remove?: boolean): void;
  isActive(): boolean;
}

/**
 * Rich floating tooltip card for left sidebar session rows (positioned to the right of the row).
 */
export function createSidebarSessionTooltipController(
  store: LeftSidebarStore,
): SidebarSessionTooltipController {
  let sessionTipNode: HTMLDivElement | null = null;
  let activeSessionTipKey: string | null = null;

  function hide(remove = false): void {
    if (
      !remove &&
      activeSessionTipKey === null &&
      (!sessionTipNode || sessionTipNode.style.display === 'none')
    ) {
      return;
    }
    activeSessionTipKey = null;
    if (!sessionTipNode) return;
    if (remove) {
      sessionTipNode.remove();
      sessionTipNode = null;
    } else {
      sessionTipNode.style.display = 'none';
    }
  }

  function show(row: HTMLElement): void {
    const key = row.dataset.sessionKey;
    if (!key || store.openSidebarMenu !== null || store.renamingSessionKey === key) {
      hide();
      return;
    }
    const item = store.latestSidebarSessionItems.get(key);
    if (!item) {
      hide();
      return;
    }
    if (!sessionTipNode || !sessionTipNode.isConnected) {
      sessionTipNode = document.createElement('div');
      sessionTipNode.className = 'wb-sidebar-session-tip';
      sessionTipNode.setAttribute('role', 'tooltip');
      sessionTipNode.dataset.testid = 'wb-sidebar-session-tooltip';
      document.body.appendChild(sessionTipNode);
    }
    if (activeSessionTipKey !== key || sessionTipNode.style.display !== 'block') {
      activeSessionTipKey = key;
      sessionTipNode.dataset.sessionKey = key;
      sessionTipNode.textContent = '';
      sessionTipNode.appendChild(el('div', 'wb-sidebar-session-tip-title', item.title));

      const metaRows: HTMLElement[] = [];
      if (item.projectName) {
        const projRow = el('div', 'wb-sidebar-session-tip-row');
        projRow.append(
          createWorkbenchIcon('folder', 'wb-svg-icon wb-sidebar-session-tip-icon'),
          el('span', 'wb-sidebar-session-tip-text', item.projectName),
        );
        metaRows.push(projRow);
      }
      const updatedLabel =
        formatSessionUpdatedLabel(item.updatedAtMs) ||
        (item.relativeTime ? `Updated ${item.relativeTime}` : '');
      if (updatedLabel) {
        const timeRow = el('div', 'wb-sidebar-session-tip-row');
        timeRow.append(
          createWorkbenchIcon('clock', 'wb-svg-icon wb-sidebar-session-tip-icon'),
          el('span', 'wb-sidebar-session-tip-text', updatedLabel),
        );
        metaRows.push(timeRow);
      }
      if (metaRows.length > 0) {
        const metaWrap = el('div', 'wb-sidebar-session-tip-meta');
        metaWrap.append(...metaRows);
        sessionTipNode.appendChild(metaWrap);
      }
      sessionTipNode.style.display = 'block';
    }
    const r = row.getBoundingClientRect();
    const vw = window.innerWidth || document.documentElement?.clientWidth || 1280;
    const vh = window.innerHeight || document.documentElement?.clientHeight || 800;
    const tw = sessionTipNode.offsetWidth || 240;
    const th = sessionTipNode.offsetHeight || 84;
    let left = r.right + 10;
    if (left + tw > vw - 8) {
      left = r.left - tw - 10;
    }
    left = Math.max(8, Math.min(left, Math.max(8, vw - tw - 8)));
    let top = r.top - 4;
    if (top + th > vh - 8) {
      top = vh - th - 8;
    }
    top = Math.max(8, top);
    sessionTipNode.style.left = `${Math.round(left)}px`;
    sessionTipNode.style.top = `${Math.round(top)}px`;
  }

  return {
    show,
    hide,
    isActive: () => activeSessionTipKey !== null,
  };
}
