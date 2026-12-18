import { el } from '../inspector';
import { SidebarSessionTooltipController } from '../sidebar';

export interface TopbarToolItemOptions {
  icon: string | Node;
  label: string | Node;
  tip: string;
  testid?: string;
  tier?: 1 | 2 | 3;
  iconOnly?: boolean;
}

/**
 * Build a topbar tool item that degrades to icon-only when horizontal space is tight.
 * `icon` always stays visible; `label` is hidden by container-query breakpoints based on
 * `tier` (3 = collapses first, 1 = collapses last). `tip` is shown as a floating tooltip.
 */
export function createTopbarToolItem<T extends 'button' | 'span'>(
  tag: T,
  className: string,
  opts: TopbarToolItemOptions,
): HTMLElementTagNameMap[T] {
  const extraCls = opts.iconOnly ? 'wb-tool wb-tool-icon-only' : 'wb-tool';
  const node = el(tag, `${className} ${extraCls}`.trim());
  if (tag === 'button') (node as HTMLButtonElement).type = 'button';
  if (opts.testid) node.dataset.testid = opts.testid;
  const icon = el('span', 'wb-tool-icon');
  if (typeof opts.icon === 'string') {
    icon.textContent = opts.icon;
  } else {
    icon.appendChild(opts.icon);
  }
  icon.setAttribute('aria-hidden', 'true');
  const label = el('span', 'wb-tool-label');
  if (typeof opts.label === 'string') {
    label.textContent = opts.label;
  } else {
    label.appendChild(opts.label);
  }
  node.append(icon, label);
  node.dataset.tip = opts.tip;
  node.dataset.tier = String(opts.tier ?? 2);
  node.title = opts.tip;
  node.setAttribute('aria-label', opts.tip);
  return node;
}

export interface FloatingTooltipController {
  show(target: HTMLElement): void;
  hide(remove?: boolean): void;
  getActiveTarget(): HTMLElement | null;
}

/**
 * Floating tooltip (`position: fixed` on `document.body`) so topbar pills, handoff lamp,
 * and stream `[data-tip]` buttons are never clipped by container overflow.
 */
export function createFloatingTooltipController(): FloatingTooltipController {
  let tipNode: HTMLDivElement | null = null;
  let activeTipTarget: HTMLElement | null = null;

  function show(target: HTMLElement): void {
    const text = target.dataset.tip;
    if (!text) return;
    if (!tipNode || !tipNode.isConnected) {
      tipNode = document.createElement('div');
      tipNode.className = 'wb-float-tip';
      tipNode.dataset.testid = 'wb-float-tooltip';
      tipNode.setAttribute('role', 'tooltip');
      document.body.appendChild(tipNode);
    }
    activeTipTarget = target;
    tipNode.textContent = text;
    tipNode.style.display = 'block';
    const r = target.getBoundingClientRect();
    const vw = window.innerWidth || document.documentElement?.clientWidth || 1280;
    const vh = window.innerHeight || document.documentElement?.clientHeight || 800;
    const tw = tipNode.offsetWidth;
    const th = tipNode.offsetHeight;
    let left = r.left + r.width / 2 - tw / 2;
    left = Math.max(6, Math.min(left, vw - tw - 6));
    let top = r.bottom + 6;
    if (top + th > vh - 6) top = r.top - th - 6;
    top = Math.max(6, top);
    tipNode.style.left = `${Math.round(left)}px`;
    tipNode.style.top = `${Math.round(top)}px`;
  }

  function hide(remove = false): void {
    activeTipTarget = null;
    if (!tipNode) return;
    if (remove) {
      tipNode.remove();
      tipNode = null;
    } else {
      tipNode.style.display = 'none';
    }
  }

  return {
    show,
    hide,
    getActiveTarget: () => activeTipTarget,
  };
}

export function attachWorkbenchTooltipListeners(params: {
  root: HTMLElement;
  getStreamEl: () => HTMLElement | null;
  tooltip: FloatingTooltipController;
  sessionTooltip: SidebarSessionTooltipController;
}): void {
  const { root, getStreamEl, tooltip, sessionTooltip } = params;

  root.addEventListener('mouseover', (e) => {
    const target = e.target as HTMLElement | null;
    if (!target) return;
    const streamEl = getStreamEl();
    // Fast-path: inside chat stream, only do O(1) direct/parent `data-tip` checks instead of
    // ancestor `.closest()` scans while scrolling long histories.
    if (streamEl && streamEl.contains(target)) {
      if (sessionTooltip.isActive()) sessionTooltip.hide();
      const streamTip = target.dataset?.tip
        ? target
        : target.parentElement?.dataset?.tip
          ? target.parentElement
          : null;
      if (streamTip) {
        tooltip.show(streamTip);
      } else if (tooltip.getActiveTarget() !== null) {
        tooltip.hide();
      }
      return;
    }
    const tipTarget = target.closest?.('.wb-tool, [data-tip]') as HTMLElement | null;
    if (tipTarget) {
      tooltip.show(tipTarget);
    } else if (tooltip.getActiveTarget() !== null) {
      tooltip.hide();
    }
    const actionBtn = target.closest?.('.wb-sidebar-row-icon-btn') as HTMLElement | null;
    if (actionBtn) {
      sessionTooltip.hide();
      return;
    }
    const sessionRow = target.closest?.('.wb-sidebar-item') as HTMLElement | null;
    if (sessionRow) {
      sessionTooltip.show(sessionRow);
    } else if (sessionTooltip.isActive()) {
      sessionTooltip.hide();
    }
  });

  root.addEventListener('mouseout', (e) => {
    const target = e.target as HTMLElement | null;
    if (!target) return;
    const streamEl = getStreamEl();
    if (streamEl && streamEl.contains(target)) {
      const activeTarget = tooltip.getActiveTarget();
      if (activeTarget !== null) {
        const related = (e as MouseEvent).relatedTarget as Node | null;
        if (!related || !activeTarget.contains(related)) {
          tooltip.hide();
        }
      }
      return;
    }
    const tipTarget = target.closest?.('.wb-tool, [data-tip]') as HTMLElement | null;
    if (tipTarget) {
      const related = (e as MouseEvent).relatedTarget as Node | null;
      if (!related || !tipTarget.contains(related)) {
        tooltip.hide();
      }
    }
    const sessionRow = target.closest?.('.wb-sidebar-item') as HTMLElement | null;
    if (sessionRow) {
      const related = (e as MouseEvent).relatedTarget as Node | null;
      if (!related || !sessionRow.contains(related)) {
        sessionTooltip.hide();
      }
    }
  });

  root.addEventListener('focusin', (e) => {
    const target = e.target as HTMLElement | null;
    const tipTarget = target?.closest?.('.wb-tool, [data-tip]') as HTMLElement | null;
    if (tipTarget) tooltip.show(tipTarget);
    const sessionBtn = target?.closest?.('.wb-sidebar-item-btn') as HTMLElement | null;
    const sessionRow = sessionBtn?.closest?.('.wb-sidebar-item') as HTMLElement | null;
    if (sessionRow) sessionTooltip.show(sessionRow);
  });

  root.addEventListener('focusout', () => {
    tooltip.hide();
    sessionTooltip.hide();
  });

  root.addEventListener('mousedown', () => {
    tooltip.hide();
    sessionTooltip.hide();
  });

  root.addEventListener(
    'scroll',
    () => {
      tooltip.hide();
      sessionTooltip.hide();
    },
    { capture: true, passive: true },
  );
}
