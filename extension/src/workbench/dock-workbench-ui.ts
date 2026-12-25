import { BridgeDashboardState } from '../runtime-messages';
import {
  DEFAULT_WEB_MODEL_PLATFORM,
  listPlatformDescriptors,
  normalizePlatformId,
} from '../platform/registry';
import { WebModelPlatform } from '../storage/preferences';
import { createWorkbenchIcon } from './icons';
import { makeSessionCompositeKey } from './sidebar-model';
import { StateUpdatableApp } from './responsiveness';

export interface DockUiController {
  updatePreferences(patch: {
    dockEnabled?: boolean;
    dockDefaultPlatform?: WebModelPlatform;
    dockMaxConcurrentSlots?: number;
    dockAutoApproveSafeEdits?: boolean;
  }): Promise<void>;
  stopDockTask?(taskId: string): Promise<void>;
  takeOverDockTask?(taskId: string): Promise<number | null | void>;
  resumeDockTask?(taskId: string): Promise<void>;
  reloadSelectorOverrides?(): Promise<void>;
}

interface DockSessionMeta {
  compositeKey: string;
  title: string;
  callerAgent: string;
  workspaceRoot?: string;
  taskId?: string;
  isRunning: boolean;
}

const ACTIVE_DOCK_STATES = new Set([
  'BINDING',
  'WAIT_AI',
  'PARSE',
  'APPROVAL',
  'EXECUTE',
  'WAIT_SUBAGENTS',
  'WAIT_JOBS',
  'CHECKPOINT',
  'SEND_RESULT',
  'STOPPING',
]);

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

/**
 * Modular V8 External Agent Dock UI enhancer (`dock-workbench-ui.ts`).
 * Decorates sidebar session rows with external caller badges (`Antigravity` / `Cursor` / `Codex` / `Claude Code`),
 * bound workspace hints, 1-click Stop / Take Over controls, and renders the V8 Dock governance card inside
 * the Right Inspector `配置项` (`progress`) tab without bloating the core `ui.ts` monolith.
 */
export function enhanceWorkbenchWithDockUi<T extends StateUpdatableApp>(
  root: HTMLElement,
  controller: DockUiController,
  app: T,
): T {
  let latestState: BridgeDashboardState | null = null;
  let dismissedDomHealthSig: string | null = null;
  const dockByCompositeKey = new Map<string, DockSessionMeta>();

  function rebuildDockIndex(state: BridgeDashboardState | null): void {
    dockByCompositeKey.clear();
    if (!state) return;

    for (const s of state.recentSessions ?? []) {
      if (!s.dockCallerAgent || !s.conversationKey) continue;
      const ck = makeSessionCompositeKey(s.platform, s.conversationKey);
      dockByCompositeKey.set(ck, {
        compositeKey: ck,
        title: s.title ?? s.projectName,
        callerAgent: s.dockCallerAgent,
        workspaceRoot: s.dockWorkspaceRoot,
        taskId: s.dockTaskId,
        isRunning: ACTIVE_DOCK_STATES.has(s.state),
      });
    }

    const cp = state.checkpoint;
    if (cp?.dockCallerAgent && cp.binding.conversationKey) {
      const ck = makeSessionCompositeKey(cp.platform ?? 'gemini', cp.binding.conversationKey);
      dockByCompositeKey.set(ck, {
        compositeKey: ck,
        title: cp.title ?? cp.projectName,
        callerAgent: cp.dockCallerAgent,
        workspaceRoot: cp.dockWorkspaceRoot,
        taskId: cp.dockTaskId,
        isRunning: ACTIVE_DOCK_STATES.has(cp.state),
      });
    }

    for (const lt of state.activeTasks ?? []) {
      if (!lt.dockCallerAgent) continue;
      const isNew = !lt.conversationKey || lt.conversationKey === 'conv:new';
      const ck = isNew
        ? `${lt.platform}::conv:new::tab:${lt.tabId}`
        : makeSessionCompositeKey(lt.platform, lt.conversationKey);
      dockByCompositeKey.set(ck, {
        compositeKey: ck,
        title: lt.title ?? lt.projectName,
        callerAgent: lt.dockCallerAgent,
        workspaceRoot: lt.dockWorkspaceRoot,
        taskId: lt.dockTaskId,
        isRunning: ACTIVE_DOCK_STATES.has(lt.state),
      });
    }
  }

  function syncSidebarDockBadges(): void {
    const rows = root.querySelectorAll<HTMLElement>('.wb-sidebar-item[data-session-key]');
    for (const row of Array.from(rows)) {
      const key = row.dataset.sessionKey;
      if (!key) continue;
      const meta = dockByCompositeKey.get(key);
      const mainBtn = row.querySelector<HTMLElement>('.wb-sidebar-item-btn');
      const actions = row.querySelector<HTMLElement>('.wb-sidebar-item-actions');

      const existingBadge = mainBtn?.querySelector<HTMLElement>('[data-testid="wb-dock-caller-badge"]');
      if (!meta) {
        existingBadge?.remove();
        actions?.querySelector('[data-testid="wb-sidebar-dock-stop"]')?.remove();
        actions?.querySelector('[data-testid="wb-sidebar-dock-takeover"]')?.remove();
        continue;
      }

      if (mainBtn) {
        const tip = meta.workspaceRoot
          ? `由 ${meta.callerAgent} 派发 · ${meta.workspaceRoot}`
          : `由 ${meta.callerAgent} 派发`;
        if (existingBadge) {
          existingBadge.textContent = meta.callerAgent;
          existingBadge.title = tip;
        } else {
          const badge = el('span', 'wb-dock-caller-badge', meta.callerAgent);
          badge.dataset.testid = 'wb-dock-caller-badge';
          badge.title = tip;
          const titleEl = mainBtn.querySelector('.wb-sidebar-item-title');
          if (titleEl) {
            mainBtn.insertBefore(badge, titleEl);
          } else {
            mainBtn.appendChild(badge);
          }
        }
      }

      if (actions) {
        const existingTakeover = actions.querySelector<HTMLButtonElement>(
          '[data-testid="wb-sidebar-dock-takeover"]',
        );
        if (meta.taskId && controller.takeOverDockTask) {
          if (!existingTakeover) {
            const taskId = meta.taskId;
            const takeBtn = el('button', 'wb-sidebar-row-icon-btn') as HTMLButtonElement;
            takeBtn.type = 'button';
            takeBtn.dataset.testid = 'wb-sidebar-dock-takeover';
            takeBtn.title = '切至后台标签页人工接管';
            takeBtn.setAttribute('aria-label', '切至后台标签页人工接管');
            takeBtn.appendChild(createWorkbenchIcon('external-link', 'wb-svg-icon'));
            takeBtn.addEventListener('click', (e) => {
              e.stopPropagation();
              void controller.takeOverDockTask!(taskId);
            });
            actions.insertBefore(takeBtn, actions.firstChild);
          }
        } else {
          existingTakeover?.remove();
        }

        const existingStop = actions.querySelector<HTMLButtonElement>(
          '[data-testid="wb-sidebar-dock-stop"]',
        );
        if (meta.taskId && meta.isRunning && controller.stopDockTask) {
          if (!existingStop) {
            const taskId = meta.taskId;
            const stopBtn = el('button', 'wb-sidebar-row-icon-btn') as HTMLButtonElement;
            stopBtn.type = 'button';
            stopBtn.dataset.testid = 'wb-sidebar-dock-stop';
            stopBtn.title = '中止外部派发任务';
            stopBtn.setAttribute('aria-label', '中止外部派发任务');
            stopBtn.appendChild(createWorkbenchIcon('x', 'wb-svg-icon'));
            stopBtn.addEventListener('click', (e) => {
              e.stopPropagation();
              void controller.stopDockTask!(taskId);
            });
            actions.insertBefore(stopBtn, actions.firstChild);
          }
        } else {
          existingStop?.remove();
        }
      }
    }
  }

  function buildDockSettingsCard(): HTMLElement {
    const prefs = latestState?.preferences;
    const dockEnabledVal = prefs?.dockEnabled !== false;
    const dockAutoApproveVal = prefs?.dockAutoApproveSafeEdits !== false;
    const dockDefPlatformVal: WebModelPlatform = normalizePlatformId(
      prefs?.dockDefaultPlatform ?? DEFAULT_WEB_MODEL_PLATFORM,
    );
    const dockSlotsVal = prefs?.dockMaxConcurrentSlots ?? 3;

    const card = el('div', 'wb-fleet-card');
    card.dataset.testid = 'wb-dock-settings-card';
    card.dataset.dockSig = `${dockEnabledVal ? 1 : 0}:${dockAutoApproveVal ? 1 : 0}:${dockDefPlatformVal}:${dockSlotsVal}`;
    card.appendChild(el('strong', undefined, '外部 Agent 反向调度 (V8 Dock)'));

    const dockEnableLabel = el('label', 'wb-subagent-row-title-wrap');
    dockEnableLabel.style.cursor = 'pointer';
    const dockEnableChk = document.createElement('input');
    dockEnableChk.type = 'checkbox';
    dockEnableChk.dataset.testid = 'wb-toggle-dock-enabled';
    dockEnableChk.checked = dockEnabledVal;
    dockEnableChk.addEventListener('change', () => {
      void controller.updatePreferences({ dockEnabled: dockEnableChk.checked });
    });
    dockEnableLabel.append(
      dockEnableChk,
      el('span', undefined, '允许外部 Agent (Antigravity / Cursor / Codex / Claude) 后台派发任务'),
    );
    card.appendChild(dockEnableLabel);

    const dockSafeLabel = el('label', 'wb-subagent-row-title-wrap');
    dockSafeLabel.style.cursor = 'pointer';
    const dockSafeChk = document.createElement('input');
    dockSafeChk.type = 'checkbox';
    dockSafeChk.dataset.testid = 'wb-toggle-dock-auto-approve';
    dockSafeChk.checked = dockAutoApproveVal;
    dockSafeChk.addEventListener('change', () => {
      void controller.updatePreferences({ dockAutoApproveSafeEdits: dockSafeChk.checked });
    });
    dockSafeLabel.append(
      dockSafeChk,
      el('span', undefined, '授权目录内自动批准常规文件编辑与无风险测试命令'),
    );
    card.appendChild(dockSafeLabel);

    const dockPlatRow = el('div', 'wb-pref-row');
    const dockPlatInfo = el('div', 'wb-pref-info');
    dockPlatInfo.append(
      el('div', 'wb-pref-title', '默认后台执行通道'),
      el('div', 'wb-muted', '外部调用未显式指定 target 时默认分配的后台 Worker 平台。'),
    );
    const dockPlatSeg = el('div', 'wb-mode-seg');
    for (const opt of listPlatformDescriptors().map((d) => ({ id: d.id, label: d.shortLabel }))) {
      const pb = el(
        'button',
        `wb-mode-btn ${dockDefPlatformVal === opt.id ? 'active' : ''}`.trim(),
        opt.label,
      ) as HTMLButtonElement;
      pb.type = 'button';
      pb.dataset.testid = `wb-pref-dock-platform-${opt.id}`;
      pb.addEventListener('click', () => {
        void controller.updatePreferences({ dockDefaultPlatform: opt.id });
      });
      dockPlatSeg.appendChild(pb);
    }
    dockPlatRow.append(dockPlatInfo, dockPlatSeg);
    card.appendChild(dockPlatRow);

    const dockSlotsRow = el('div', 'wb-pref-row');
    const dockSlotsInfo = el('div', 'wb-pref-info');
    dockSlotsInfo.append(
      el('div', 'wb-pref-title', '后台并发槽位上限'),
      el('div', 'wb-muted', '独立后台标签页池最大并发数（绝不抢占前台用户对话页签）。'),
    );
    const dockSlotsSeg = el('div', 'wb-mode-seg');
    for (const n of [1, 2, 3, 4] as const) {
      const sb = el(
        'button',
        `wb-mode-btn ${dockSlotsVal === n ? 'active' : ''}`.trim(),
        String(n),
      ) as HTMLButtonElement;
      sb.type = 'button';
      sb.dataset.testid = `wb-pref-dock-slots-${n}`;
      sb.addEventListener('click', () => {
        void controller.updatePreferences({ dockMaxConcurrentSlots: n });
      });
      dockSlotsSeg.appendChild(sb);
    }
    dockSlotsRow.append(dockSlotsInfo, dockSlotsSeg);
    card.appendChild(dockSlotsRow);

    return card;
  }

  function syncDockSettingsCard(): void {
    const rBody = root.querySelector<HTMLElement>('.wb-right-body');
    if (!rBody || rBody.dataset.rightTab !== 'progress') return;
    if (rBody.childElementCount === 0) return;

    const prefs = latestState?.preferences;
    const sig = `${prefs?.dockEnabled !== false ? 1 : 0}:${prefs?.dockAutoApproveSafeEdits !== false ? 1 : 0}:${prefs?.dockDefaultPlatform ?? 'gemini'}:${prefs?.dockMaxConcurrentSlots ?? 3}`;
    const existing = rBody.querySelector<HTMLElement>('[data-testid="wb-dock-settings-card"]');
    if (existing && existing.dataset.dockSig === sig) {
      return;
    }

    const prevScrollTop = rBody.scrollTop;
    const prevScrollLeft = rBody.scrollLeft;
    const nextCard = buildDockSettingsCard();
    if (existing) {
      existing.replaceWith(nextCard);
    } else {
      const filterCard = rBody.querySelector('[data-testid="wb-output-filter-card"]');
      if (filterCard && filterCard.parentElement === rBody) {
        rBody.insertBefore(nextCard, filterCard);
      } else {
        rBody.appendChild(nextCard);
      }
    }
    if (rBody.scrollTop !== prevScrollTop) {
      rBody.scrollTop = prevScrollTop;
    }
    if (rBody.scrollLeft !== prevScrollLeft) {
      rBody.scrollLeft = prevScrollLeft;
    }
  }

  function syncNeedsHumanBanner(): void {
    const centerPane = root.querySelector<HTMLElement>('.wb-center-pane') ?? root;
    const pausedTasks = (latestState?.activeTasks ?? []).filter(
      (t) => t.dockPausedNeedsHuman && t.dockTaskId,
    );
    const existing = root.querySelector<HTMLElement>('[data-testid="wb-dock-needs-human-banner"]');
    if (pausedTasks.length === 0) {
      existing?.remove();
      return;
    }

    const first = pausedTasks[0]!;
    const kindLabel =
      first.dockNeedsHumanKind === 'captcha'
        ? '人机验证 (Captcha)'
        : first.dockNeedsHumanKind === 'auth_expired'
          ? '登录已过期'
          : first.dockNeedsHumanKind === 'rate_limit'
            ? '平台限流/配额提示'
            : '需人工处理';
    const sig = `${first.dockTaskId}:${first.dockNeedsHumanKind ?? ''}:${first.dockNeedsHumanReason ?? ''}:${pausedTasks.length}`;
    if (existing && existing.dataset.sig === sig) {
      return;
    }

    const banner = el('div', 'wb-health-banner wb-health-banner-warn');
    banner.dataset.testid = 'wb-dock-needs-human-banner';
    banner.dataset.sig = sig;
    banner.setAttribute('role', 'alert');

    const textWrap = el('div', 'wb-health-banner-text');
    const caller = first.dockCallerAgent ?? 'Dock';
    const extraCount = pausedTasks.length > 1 ? `（另有 ${pausedTasks.length - 1} 个任务等待人工处理）` : '';
    textWrap.append(
      el('strong', undefined, `⚠ [${caller}] 后台任务已暂停（${kindLabel}）${extraCount}`),
      el(
        'span',
        'wb-muted',
        first.dockNeedsHumanReason ?? '请切至对应浏览器标签页完成验证/登录后继续执行。',
      ),
    );

    const actions = el('div', 'wb-health-banner-actions');
    const taskId = first.dockTaskId!;
    if (controller.takeOverDockTask) {
      const takeBtn = el('button', 'wb-btn wb-btn-attention', '切至标签页处理 →') as HTMLButtonElement;
      takeBtn.type = 'button';
      takeBtn.dataset.testid = 'wb-btn-dock-needs-human-takeover';
      takeBtn.addEventListener('click', () => {
        void controller.takeOverDockTask!(taskId);
      });
      actions.appendChild(takeBtn);
    }
    if (controller.resumeDockTask) {
      const resumeBtn = el('button', 'wb-btn wb-btn-primary', '已处理，继续执行') as HTMLButtonElement;
      resumeBtn.type = 'button';
      resumeBtn.dataset.testid = 'wb-btn-dock-needs-human-resume';
      resumeBtn.addEventListener('click', () => {
        void controller.resumeDockTask!(taskId);
      });
      actions.appendChild(resumeBtn);
    }
    if (controller.stopDockTask) {
      const stopBtn = el('button', 'wb-btn wb-btn-danger', '中止') as HTMLButtonElement;
      stopBtn.type = 'button';
      stopBtn.dataset.testid = 'wb-btn-dock-needs-human-stop';
      stopBtn.addEventListener('click', () => {
        void controller.stopDockTask!(taskId);
      });
      actions.appendChild(stopBtn);
    }

    banner.append(textWrap, actions);
    if (existing) {
      existing.replaceWith(banner);
    } else if (centerPane.firstChild) {
      centerPane.insertBefore(banner, centerPane.firstChild);
    } else {
      centerPane.appendChild(banner);
    }
  }

  function syncDomHealthBanner(): void {
    const centerPane = root.querySelector<HTMLElement>('.wb-center-pane') ?? root;
    const health = latestState?.activeTabGemini?.domHealth ?? null;
    const existing = root.querySelector<HTMLElement>('[data-testid="wb-dom-health-banner"]');
    if (!health || health.status === 'healthy') {
      existing?.remove();
      return;
    }

    const sig = `${health.platform}:${health.status}:${health.failedAnchors.join(',')}:${health.degradedAnchors.join(',')}:${health.overridesApplied ? 1 : 0}`;
    if (dismissedDomHealthSig === sig) {
      existing?.remove();
      return;
    }
    if (existing && existing.dataset.sig === sig) {
      return;
    }

    const isBroken = health.status === 'broken';
    const banner = el(
      'div',
      `wb-health-banner ${isBroken ? 'wb-health-banner-err' : 'wb-health-banner-warn'}`,
    );
    banner.dataset.testid = 'wb-dom-health-banner';
    banner.dataset.sig = sig;
    banner.setAttribute('role', 'status');

    const textWrap = el('div', 'wb-health-banner-text');
    const detailParts: string[] = [];
    if (health.failedAnchors.length > 0) {
      detailParts.push(`失效锚点：${health.failedAnchors.join(', ')}`);
    }
    if (health.degradedAnchors.length > 0) {
      detailParts.push(`已降级锚点：${health.degradedAnchors.join(', ')}`);
    }
    textWrap.append(
      el(
        'strong',
        undefined,
        isBroken
          ? `⚠ 页面 DOM 锚点失效 (${health.platform}) · 上游网页可能已改版`
          : `⚠ 页面选择器已触发降级匹配 (${health.platform})`,
      ),
      el(
        'span',
        'wb-muted',
        `${detailParts.join(' · ')}（支持通过 ~/.gcb/selector-overrides.json 30 秒本地热覆写）`,
      ),
    );

    const actions = el('div', 'wb-health-banner-actions');
    const copyBtn = el('button', 'wb-btn wb-btn-primary', '复制脱敏 DOM 诊断摘要') as HTMLButtonElement;
    copyBtn.type = 'button';
    copyBtn.dataset.testid = 'wb-btn-copy-dom-diagnostic';
    copyBtn.addEventListener('click', () => {
      void Promise.resolve(navigator.clipboard?.writeText(health.sanitizedSummary))
        .then(() => {
          copyBtn.textContent = '已复制脱敏摘要 ✓';
        })
        .catch(() => {
          copyBtn.textContent = '复制失败，请手动重试';
        });
    });
    actions.appendChild(copyBtn);

    if (controller.reloadSelectorOverrides) {
      const reloadBtn = el('button', 'wb-btn', '重载本地热覆写') as HTMLButtonElement;
      reloadBtn.type = 'button';
      reloadBtn.dataset.testid = 'wb-btn-reload-selector-overrides';
      reloadBtn.addEventListener('click', () => {
        void controller.reloadSelectorOverrides!();
      });
      actions.appendChild(reloadBtn);
    }

    const dismissBtn = el('button', 'wb-btn', '×') as HTMLButtonElement;
    dismissBtn.type = 'button';
    dismissBtn.dataset.testid = 'wb-btn-dismiss-dom-health';
    dismissBtn.setAttribute('aria-label', '暂时忽略 DOM 健康提示');
    dismissBtn.addEventListener('click', () => {
      dismissedDomHealthSig = sig;
      banner.remove();
    });
    actions.appendChild(dismissBtn);

    banner.append(textWrap, actions);
    if (existing) {
      existing.replaceWith(banner);
    } else if (centerPane.firstChild) {
      centerPane.insertBefore(banner, centerPane.firstChild);
    } else {
      centerPane.appendChild(banner);
    }
  }

  function syncAllDockDecorations(): void {
    syncSidebarDockBadges();
    syncDockSettingsCard();
    syncNeedsHumanBanner();
    syncDomHealthBanner();
  }

  root.addEventListener('click', () => {
    // Re-apply after synchronous tab switches (e.g. clicking `配置项` or sidebar filter/collapse)
    syncAllDockDecorations();
  });

  const origUpdateState = app.updateState.bind(app);
  app.updateState = (next: BridgeDashboardState) => {
    latestState = next;
    rebuildDockIndex(next);
    const rBodyBefore = root.querySelector<HTMLElement>('.wb-right-body');
    const prevRightViewKey = rBodyBefore?.dataset.rightViewKey ?? null;
    const prevRightScrollTop = rBodyBefore ? rBodyBefore.scrollTop : 0;
    const prevRightScrollLeft = rBodyBefore ? rBodyBefore.scrollLeft : 0;
    const prevRightHadDockCard = Boolean(
      rBodyBefore?.querySelector('[data-testid="wb-dock-settings-card"]'),
    );
    origUpdateState(next);
    syncAllDockDecorations();
    const rBodyAfter = root.querySelector<HTMLElement>('.wb-right-body');
    if (
      rBodyAfter &&
      prevRightHadDockCard &&
      prevRightViewKey !== null &&
      rBodyAfter.dataset.rightViewKey === prevRightViewKey &&
      rBodyAfter.dataset.rightTab === 'progress'
    ) {
      if (rBodyAfter.scrollTop !== prevRightScrollTop) {
        rBodyAfter.scrollTop = prevRightScrollTop;
      }
      if (rBodyAfter.scrollLeft !== prevRightScrollLeft) {
        rBodyAfter.scrollLeft = prevRightScrollLeft;
      }
    }
  };

  return app;
}
