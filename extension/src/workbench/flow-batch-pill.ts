import type { FlowBatchStatusSnapshot } from '../adapter/flow/types';
import type { BridgeDashboardState, SidePanelActionMessage } from '../runtime-messages';
import type { StateUpdatableApp } from './responsiveness';

export interface FlowBatchPillController {
  pauseFlowBatch?(): Promise<void>;
  resumeFlowBatch?(): Promise<void>;
  focusFlowTab?(): Promise<void>;
  reInspectFlow?(): Promise<void>;
}

export function createFlowBatchPillController(opts: {
  getState: () => BridgeDashboardState | null | undefined;
  sendScopedAction: (msg: SidePanelActionMessage) => Promise<{ state?: BridgeDashboardState }>;
  applyState: (state: BridgeDashboardState) => void;
}): Required<FlowBatchPillController> {
  async function send(msg: SidePanelActionMessage) {
    const { state } = await opts.sendScopedAction(msg);
    if (state) opts.applyState(state);
  }
  function sendBatchAction(action: 'pauseFlowBatch' | 'resumeFlowBatch') {
    const projectId = opts.getState()?.flowBatchStatus?.projectId;
    return send({ channel: 'gcb:ui-action', action, ...(projectId ? { projectId } : {}) });
  }
  return {
    pauseFlowBatch: () => sendBatchAction('pauseFlowBatch'),
    resumeFlowBatch: () => sendBatchAction('resumeFlowBatch'),
    focusFlowTab: () => send({ channel: 'gcb:ui-action', action: 'focusFlowTab' }),
    reInspectFlow: () => send({ channel: 'gcb:ui-action', action: 'reInspectFlow' }),
  };
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function formatFlowStageLabel(stage: FlowBatchStatusSnapshot['stage']): string {
  switch (stage) {
    case 'images':
      return '生首帧';
    case 'videos':
      return '生视频';
    case 'postprod':
      return '后制合成';
    default:
      return '批处理';
  }
}

/**
 * Mounts a lightweight, non-intrusive Flow batch progress capsule in the Workbench top bar
 * and surfaces a Flow DOM selector degradation/broken warning banner when Flow anchors degrade.
 * Strictly zero `innerHTML` (`document.createElement` only); hides automatically when idle/healthy.
 */
export function enhanceWorkbenchWithFlowBatchPill<T extends StateUpdatableApp>(
  root: HTMLElement,
  controller: FlowBatchPillController,
  app: T,
): T {
  let pillEl: HTMLDivElement | null = null;
  let dismissedHealthSig: string | null = null;

  function findTopbarRightSlot(): HTMLElement | null {
    return (
      root.querySelector<HTMLElement>('.wb-topbar-right, .wb-header-actions, .wb-topbar') ??
      null
    );
  }

  const FLOW_CONNECTIVITY_SENTINELS = new Set(['contentScriptUnreachable', 'flowTabNotOpen']);

  function renderFlowDomHealthBanner(status: FlowBatchStatusSnapshot | null | undefined): void {
    const existing = root.querySelector<HTMLElement>('[data-testid="wb-flow-dom-health-banner"]');
    const broken = status?.brokenAnchors ?? [];
    const degraded = status?.degradedAnchors ?? [];
    if (!status || (broken.length === 0 && degraded.length === 0)) {
      existing?.remove();
      return;
    }

    const sig = `flow:${broken.join(',')}:${degraded.join(',')}`;
    if (dismissedHealthSig === sig) {
      existing?.remove();
      return;
    }
    if (existing && existing.dataset.sig === sig) {
      return;
    }
    existing?.remove();

    const realBroken = broken.filter((a) => !FLOW_CONNECTIVITY_SENTINELS.has(a));
    const connectionIssues = broken.filter((a) => FLOW_CONNECTIVITY_SENTINELS.has(a));
    const isConnectivityOnly =
      realBroken.length === 0 && degraded.length === 0 && connectionIssues.length > 0;
    const isBroken = broken.length > 0;
    const banner = el(
      'div',
      `wb-health-banner ${isBroken ? 'wb-health-banner-err' : 'wb-health-banner-warn'}`,
    );
    banner.dataset.testid = 'wb-flow-dom-health-banner';
    banner.dataset.sig = sig;
    banner.setAttribute('role', 'status');

    const textWrap = el('div', 'wb-health-banner-text');
    const actions = el('div', 'wb-health-banner-actions');

    if (isConnectivityOnly) {
      const isUnreachable = connectionIssues.includes('contentScriptUnreachable');
      textWrap.append(
        el(
          'strong',
          undefined,
          isUnreachable
            ? '⚠ Google Flow 页面脚本未连接 (flow)'
            : '⚠ Google Flow 标签页尚未打开 (flow)',
        ),
        el(
          'span',
          'wb-muted',
          isUnreachable
            ? '未能连接到 Google Flow 页面内容脚本（可能刚重载扩展、停留在旧标签页或未位于 flow.google.com）。请刷新 Flow 页面后重试。'
            : '尚未检测到受控的 Google Flow 标签页，请打开 https://flow.google.com/ 并完成登录。',
        ),
      );
      if (controller.focusFlowTab) {
        const focusBtn = el('button', 'wb-btn wb-btn-sm', '查看 Flow 窗口') as HTMLButtonElement;
        focusBtn.type = 'button';
        focusBtn.dataset.testid = 'wb-flow-dom-health-focus';
        focusBtn.addEventListener('click', () => {
          void controller.focusFlowTab?.();
        });
        actions.appendChild(focusBtn);
      }
      if (controller.reInspectFlow) {
        const reInspectBtn = el('button', 'wb-btn wb-btn-sm', '重新检测') as HTMLButtonElement;
        reInspectBtn.type = 'button';
        reInspectBtn.dataset.testid = 'wb-flow-dom-health-reinspect';
        reInspectBtn.addEventListener('click', () => {
          dismissedHealthSig = null;
          reInspectBtn.disabled = true;
          reInspectBtn.textContent = '检测中…';
          void Promise.resolve(controller.reInspectFlow?.()).finally(() => {
            if (reInspectBtn.isConnected) {
              reInspectBtn.disabled = false;
              reInspectBtn.textContent = '重新检测';
            }
          });
        });
        actions.appendChild(reInspectBtn);
      }
    } else {
      const detailParts: string[] = [];
      if (realBroken.length > 0) {
        detailParts.push(`失效锚点：${realBroken.join(', ')}`);
      }
      if (degraded.length > 0) {
        detailParts.push(`已降级锚点：${degraded.join(', ')}`);
      }
      textWrap.append(
        el(
          'strong',
          undefined,
          realBroken.length > 0
            ? '⚠ Google Flow 页面 DOM 锚点失效 (flow) · 上游网页可能已改版'
            : '⚠ Google Flow 选择器已触发降级匹配 (flow)',
        ),
        el(
          'span',
          'wb-muted',
          `${detailParts.join(' · ')}（支持通过 ~/.gcb/selector-overrides.json 的 "flow" 键 30 秒本地热覆写）`,
        ),
      );
      if (status.sanitizedDomSummary) {
        const copyBtn = el(
          'button',
          'wb-btn wb-btn-sm wb-btn-primary',
          '复制脱敏 DOM 诊断摘要',
        ) as HTMLButtonElement;
        copyBtn.type = 'button';
        copyBtn.dataset.testid = 'wb-flow-dom-health-copy';
        copyBtn.addEventListener('click', () => {
          void Promise.resolve(navigator.clipboard?.writeText(status.sanitizedDomSummary ?? ''))
            .then(() => {
              copyBtn.textContent = '已复制脱敏摘要 ✓';
            })
            .catch(() => {
              copyBtn.textContent = '复制失败，请手动重试';
            });
        });
        actions.appendChild(copyBtn);
      }
      if (controller.focusFlowTab) {
        const focusBtn = el('button', 'wb-btn wb-btn-sm', '查看 Flow 窗口') as HTMLButtonElement;
        focusBtn.type = 'button';
        focusBtn.dataset.testid = 'wb-flow-dom-health-focus';
        focusBtn.addEventListener('click', () => {
          void controller.focusFlowTab?.();
        });
        actions.appendChild(focusBtn);
      }
      if (controller.reInspectFlow) {
        const reInspectBtn = el('button', 'wb-btn wb-btn-sm', '重新检测') as HTMLButtonElement;
        reInspectBtn.type = 'button';
        reInspectBtn.dataset.testid = 'wb-flow-dom-health-reinspect';
        reInspectBtn.addEventListener('click', () => {
          dismissedHealthSig = null;
          reInspectBtn.disabled = true;
          reInspectBtn.textContent = '检测中…';
          void Promise.resolve(controller.reInspectFlow?.()).finally(() => {
            if (reInspectBtn.isConnected) {
              reInspectBtn.disabled = false;
              reInspectBtn.textContent = '重新检测';
            }
          });
        });
        actions.appendChild(reInspectBtn);
      }
    }
    banner.appendChild(textWrap);

    const dismissBtn = el('button', 'wb-btn wb-btn-sm', '忽略') as HTMLButtonElement;
    dismissBtn.type = 'button';
    dismissBtn.dataset.testid = 'wb-flow-dom-health-dismiss';
    dismissBtn.addEventListener('click', () => {
      dismissedHealthSig = sig;
      banner.remove();
    });
    actions.appendChild(dismissBtn);
    banner.appendChild(actions);

    const centerPane = root.querySelector<HTMLElement>('.wb-center-pane') ?? root;
    centerPane.insertBefore(banner, centerPane.firstChild);
  }

  function renderFlowPill(status: FlowBatchStatusSnapshot | null | undefined): void {
    renderFlowDomHealthBanner(status);

    if (!status || (!status.active && status.state === 'idle')) {
      pillEl?.remove();
      pillEl = null;
      return;
    }

    const hostSlot = findTopbarRightSlot();
    if (!hostSlot) return;

    if (!pillEl || !pillEl.isConnected) {
      pillEl = el('div', 'wb-flow-batch-pill');
      pillEl.dataset.testid = 'wb-flow-batch-pill';
      Object.assign(pillEl.style, {
        display: 'inline-flex',
        alignItems: 'center',
        gap: '6px',
        padding: '3px 9px',
        borderRadius: '999px',
        fontSize: '12px',
        lineHeight: '1.3',
        border: '1px solid rgba(148, 163, 184, 0.35)',
        marginRight: '6px',
      });
      hostSlot.insertBefore(pillEl, hostSlot.firstChild);
    }

    // Clear children via DOM API (zero innerHTML)
    while (pillEl.firstChild) {
      pillEl.removeChild(pillEl.firstChild);
    }

    const isPaused = status.state === 'paused_needs_human';
    const isCompleted = status.state === 'completed';
    pillEl.dataset.flowState = status.state;
    pillEl.style.backgroundColor = isPaused
      ? 'rgba(245, 158, 11, 0.14)'
      : isCompleted
        ? 'rgba(16, 185, 129, 0.14)'
        : 'rgba(59, 130, 246, 0.12)';

    const dot = el('span', 'wb-flow-pill-dot');
    Object.assign(dot.style, {
      width: '7px',
      height: '7px',
      borderRadius: '50%',
      backgroundColor: isPaused ? '#f59e0b' : isCompleted ? '#10b981' : '#3b82f6',
      flexShrink: '0',
    });
    pillEl.appendChild(dot);

    const projectLabel = status.title || status.projectId || 'Flow';
    const progressText =
      status.totalShots > 0 ? `${status.completedShots}/${status.totalShots}` : '';
    const summaryText = isPaused
      ? `Flow 暂停 (${status.pauseReason ?? '需人工处理'}) · ${projectLabel} ${progressText}`.trim()
      : status.state === 'cooling_down'
        ? `Flow 批次冷却 · ${projectLabel} ${progressText}`.trim()
        : isCompleted
          ? `Flow 完成 · ${projectLabel} ${progressText}`.trim()
          : `Flow ${formatFlowStageLabel(status.stage)} · ${projectLabel} ${progressText}`.trim();

    const labelSpan = el('span', 'wb-flow-pill-label', summaryText);
    if (status.pauseDetail) {
      pillEl.title = status.pauseDetail;
    } else if (status.currentShotId) {
      pillEl.title = `当前分镜: #${status.currentShotId}`;
    } else {
      pillEl.title = summaryText;
    }
    pillEl.appendChild(labelSpan);

    if (isPaused && controller.resumeFlowBatch) {
      const resumeBtn = el('button', 'wb-flow-pill-btn', '续跑') as HTMLButtonElement;
      resumeBtn.type = 'button';
      resumeBtn.dataset.testid = 'wb-flow-pill-resume';
      Object.assign(resumeBtn.style, {
        border: 'none',
        borderRadius: '999px',
        padding: '1px 7px',
        fontSize: '11px',
        cursor: 'pointer',
        backgroundColor: '#f59e0b',
        color: '#111827',
        fontWeight: '600',
      });
      resumeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        void controller.resumeFlowBatch?.();
      });
      pillEl.appendChild(resumeBtn);
    } else if (
      (status.state === 'running' || status.state === 'cooling_down') &&
      controller.pauseFlowBatch
    ) {
      const pauseBtn = el('button', 'wb-flow-pill-btn', '暂停') as HTMLButtonElement;
      pauseBtn.type = 'button';
      pauseBtn.dataset.testid = 'wb-flow-pill-pause';
      Object.assign(pauseBtn.style, {
        border: 'none',
        borderRadius: '999px',
        padding: '1px 7px',
        fontSize: '11px',
        cursor: 'pointer',
        backgroundColor: 'rgba(100, 116, 139, 0.22)',
        color: 'inherit',
      });
      pauseBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        void controller.pauseFlowBatch?.();
      });
      pillEl.appendChild(pauseBtn);
    }

    if (controller.focusFlowTab) {
      const openBtn = el('button', 'wb-flow-pill-btn', '窗口') as HTMLButtonElement;
      openBtn.type = 'button';
      openBtn.dataset.testid = 'wb-flow-pill-focus';
      openBtn.title = '查看受控 Google Flow 窗口';
      Object.assign(openBtn.style, {
        border: 'none',
        borderRadius: '999px',
        padding: '1px 7px',
        fontSize: '11px',
        cursor: 'pointer',
        backgroundColor: 'rgba(100, 116, 139, 0.16)',
        color: 'inherit',
      });
      openBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        void controller.focusFlowTab?.();
      });
      pillEl.appendChild(openBtn);
    }
  }

  const origUpdate = app.updateState.bind(app);
  app.updateState = (state: BridgeDashboardState) => {
    origUpdate(state);
    renderFlowPill(state.flowBatchStatus);
  };

  return app;
}
