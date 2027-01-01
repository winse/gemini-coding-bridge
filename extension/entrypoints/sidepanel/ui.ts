import { formatDurationMs } from '../../src/activity/model';
import {
  FileLockDecisionAction,
  formatLockDisplayPath,
  groupFileLocksByOwner,
  ResolveFileLockResult,
} from '../../src/agent/file-lock';
import { buildApprovalCardModel } from '../../src/approval/policy-view';
import {
  deriveTurnFeedback,
  formatElapsedDuration,
  isAutoSendingCheckpoint,
  resolveCheckpointStatusVisual,
  resolveTaskStatusVisual,
} from '../../src/sidepanel/feedback-model';
import { renderUsageCard } from '../../src/sidepanel/usage-card';
import { getPlatformDescriptor } from '../../src/platform/registry';
import { PermissionMode } from '../../src/native/client';
import { COMPILE_ENABLE_FLOW } from '../../src/platform/build-config';
import { BridgeDashboardState, LiveTaskSummary } from '../../src/runtime-messages';
import { TaskCheckpoint } from '../../src/storage/indexeddb';
import {
  ApprovalPolicy,
  FollowUpBehavior,
  normalizeWorkbenchModeScope,
  WebModelPlatform,
  WorkbenchModeScope,
} from '../../src/storage/preferences';

export interface SidePanelActions {
  extensionId?: string;
  openSetupPage?(): Promise<void>;
  openActivityPage?(): Promise<void>;
  openWorkbenchPage?(): Promise<void>;
  openTaskTab?(tabId: number, platform?: WebModelPlatform): Promise<void>;
  switchTask?(task: LiveTaskSummary): Promise<void>;
  checkConnection(): Promise<void>;
  openUsagePage?(): Promise<void>;
  pickWorkspace(): Promise<void>;
  selectWorkspace(workspaceId: string): Promise<void>;
  revokeWorkspace(workspaceId: string): Promise<void>;
  updatePreferences(patch: {
    mode?: PermissionMode;
    approvalPolicy?: ApprovalPolicy;
    followUpBehavior?: FollowUpBehavior;
    workbenchModeScope?: WorkbenchModeScope;
    showInPageMinimizeButton?: boolean;
    showSidebarAccountEmail?: boolean;
    browserControlEnabled?: boolean;
    compactNativePageHistory?: boolean;
    autoSend?: boolean;
    agentAllowedCommands?: string[];
  }): Promise<void>;
  startTask(userTask: string): Promise<void>;
  confirmSend(opts?: { enableAutoSend?: boolean }): Promise<void>;
  sendProtocolReminder(): Promise<void>;
  decideApproval(decision: 'allow_once' | 'allow_session' | 'reject'): Promise<void>;
  resolveFileLock?(decision: FileLockDecisionAction): Promise<ResolveFileLockResult | void>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  stop(): Promise<void>;
  exportLogs(): Promise<string>;
  clearLogs(): Promise<void>;
}

const TEST_LABELS: Record<TaskCheckpoint['testStatus'], { label: string; cls: string }> = {
  not_run: { label: '未运行', cls: '' },
  pending_retest: { label: '修改后待重测', cls: 'warn' },
  passed: { label: '已通过', cls: 'passed' },
  failed: { label: '尚未通过', cls: 'failed' },
  unknown: { label: '状态未知', cls: 'warn' },
};

export function mountSidePanelApp(root: HTMLElement, actions: SidePanelActions) {
  let state: BridgeDashboardState | null = null;
  let showSettings = false;
  let showWorkspacePicker = false;
  let showApprovalDetail = false;
  let showDetailsDrawer = false;
  let showChangesOnly = false;
  let taskDraft = '';
  let uiError: string | null = null;
  let copyFeedback: string | null = null;
  let exportedJsonText: string | null = null;
  let elapsedTimerHandle: ReturnType<typeof setInterval> | null = null;

  function resolveExtensionId(): string {
    if (actions.extensionId && actions.extensionId.trim()) {
      return actions.extensionId.trim();
    }
    if (typeof chrome !== 'undefined' && chrome.runtime?.id) {
      return chrome.runtime.id;
    }
    return '';
  }

  function clearElapsedTimer(): void {
    if (elapsedTimerHandle !== null) {
      clearInterval(elapsedTimerHandle);
      elapsedTimerHandle = null;
    }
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

  async function runAction(fn: () => Promise<void>): Promise<void> {
    uiError = null;
    try {
      await fn();
    } catch (err) {
      uiError = err instanceof Error ? err.message : String(err);
      render();
    }
  }

  function render(): void {
    clearElapsedTimer();
    const scrollEl = document.scrollingElement as HTMLElement | null;
    const prevScrollTop = scrollEl ? scrollEl.scrollTop : window.scrollY;
    const shell = el('div', 'gcb-shell');

    const topbar = el('header', 'gcb-topbar');
    topbar.appendChild(el('h1', 'gcb-brand', 'Gemini Coding Bridge'));
    const topActions = el('div', 'gcb-topbar-actions');

    if (actions.openWorkbenchPage) {
      const wbBtn = el('button', 'gcb-btn gcb-btn-primary', '主工作台');
      wbBtn.dataset.testid = 'btn-open-workbench';
      wbBtn.title = '在当前 Gemini / AI Studio 页面内直接打开主工作台（Alt+Shift+F）';
      wbBtn.addEventListener('click', () => {
        void runAction(() => actions.openWorkbenchPage!());
      });
      topActions.appendChild(wbBtn);
    }

    const switchWsBtn = el(
      'button',
      showWorkspacePicker ? 'gcb-btn gcb-btn-primary' : 'gcb-btn gcb-btn-ghost',
      '切换项目',
    );
    switchWsBtn.type = 'button';
    switchWsBtn.dataset.testid = 'btn-switch-project';
    switchWsBtn.setAttribute('aria-pressed', String(showWorkspacePicker));
    switchWsBtn.title = '展开或收起授权本地项目列表';
    switchWsBtn.addEventListener('click', () => {
      showWorkspacePicker = !showWorkspacePicker;
      render();
    });

    const settingsBtn = el(
      'button',
      showSettings ? 'gcb-btn gcb-btn-primary' : 'gcb-btn gcb-btn-ghost',
      '设置',
    );
    settingsBtn.type = 'button';
    settingsBtn.dataset.testid = 'btn-settings';
    settingsBtn.setAttribute('aria-pressed', String(showSettings));
    settingsBtn.title = '查看扩展 ID、本地助手连接、代码文件夹授权与使用习惯';
    settingsBtn.addEventListener('click', () => {
      showSettings = !showSettings;
      render();
    });

    topActions.append(switchWsBtn, settingsBtn);
    topbar.appendChild(topActions);
    shell.appendChild(topbar);

    if (!state) {
      shell.appendChild(el('div', 'gcb-card', '正在连接扩展后台...'));
      root.replaceChildren(shell);
      return;
    }

    const cp = state.checkpoint;
    const selectedWs =
      state.workspaces.find((w) => w.workspaceId === state?.preferences.selectedWorkspaceId) ??
      state.workspaces[0] ??
      null;

    if (uiError || state.hostError) {
      const banner = el('div', 'gcb-error-banner');
      banner.appendChild(
        el('div', undefined, uiError ?? `本地连接异常：${state.hostError}`),
      );
      if (!state.hostConnected) {
        const hintActions = el('div', 'gcb-actions');
        hintActions.style.marginTop = '6px';
        const openSettingsBtn = el('button', 'gcb-btn gcb-btn-primary', '打开设置并绑定本地助手');
        openSettingsBtn.dataset.testid = 'btn-banner-open-settings';
        openSettingsBtn.addEventListener('click', () => {
          showSettings = true;
          render();
        });
        hintActions.appendChild(openSettingsBtn);
        if (actions.openSetupPage) {
          const openWizBtn = el('button', 'gcb-btn', '打开完整设置页 ↗');
          openWizBtn.dataset.testid = 'btn-banner-open-setup';
          openWizBtn.addEventListener('click', () => {
            void runAction(() => actions.openSetupPage!());
          });
          hintActions.appendChild(openWizBtn);
        }
        banner.appendChild(hintActions);
      }
      shell.appendChild(banner);
    }

    if (showWorkspacePicker) {
      const wsCard = el('section', 'gcb-card');
      wsCard.dataset.testid = 'panel-workspaces';
      const head = el('div', 'gcb-row');
      head.appendChild(el('strong', undefined, '授权本地项目'));
      const pickBtn = el('button', 'gcb-btn gcb-btn-primary', '选择新目录...');
      pickBtn.type = 'button';
      pickBtn.dataset.testid = 'btn-pick-workspace';
      pickBtn.addEventListener('click', () => {
        void runAction(async () => {
          await actions.pickWorkspace();
          render();
        });
      });
      head.appendChild(pickBtn);
      wsCard.appendChild(head);

      if (state.workspaces.length === 0) {
        wsCard.appendChild(el('div', 'gcb-muted', '尚未授权任何本地项目目录。'));
      } else {
        for (const ws of state.workspaces) {
          const row = el('div', 'gcb-row');
          const selBtn = el(
            'button',
            ws.workspaceId === selectedWs?.workspaceId ? 'gcb-btn gcb-btn-primary' : 'gcb-btn',
            `${ws.name} (${ws.displayHint})`,
          );
          selBtn.type = 'button';
          selBtn.dataset.workspaceId = ws.workspaceId;
          selBtn.addEventListener('click', () => {
            void runAction(async () => {
              await actions.selectWorkspace(ws.workspaceId);
              render();
            });
          });
          const revBtn = el('button', 'gcb-btn gcb-btn-danger', '撤销');
          revBtn.type = 'button';
          revBtn.addEventListener('click', () => {
            void runAction(() => actions.revokeWorkspace(ws.workspaceId));
          });
          row.append(selBtn, revBtn);
          wsCard.appendChild(row);
        }
      }
      shell.appendChild(wsCard);
    }

    if (showSettings) {
      const settingsCard = el('section', 'gcb-card');
      settingsCard.dataset.testid = 'panel-settings';

      const idSection = el('div', 'gcb-settings-section');
      const idHead = el('div', 'gcb-row');
      idHead.appendChild(el('strong', undefined, '浏览器扩展 ID'));
      const extId = resolveExtensionId();
      idHead.appendChild(
        el('span', extId ? 'gcb-pill passed' : 'gcb-pill warn', extId ? '已自动识别' : '未获取'),
      );
      idSection.appendChild(idHead);

      const idRow = el('div', 'gcb-id-row');
      const idCode = el('code', 'gcb-id-code', extId || '未检测到扩展 ID');
      idCode.dataset.testid = 'settings-extension-id';
      idCode.title = extId || '';
      const copyIdBtn = el('button', 'gcb-btn', '复制 ID');
      copyIdBtn.type = 'button';
      copyIdBtn.dataset.testid = 'btn-copy-extension-id';
      copyIdBtn.disabled = !extId;
      copyIdBtn.addEventListener('click', () => {
        if (!extId) return;
        void navigator.clipboard?.writeText(extId);
        copyFeedback = '已复制扩展 ID（官方扩展双击 gcb-host.exe 即可自动绑定，自编译版可用 gcb-host register --extension-id 绑定）';
        render();
      });
      idRow.append(idCode, copyIdBtn);
      idSection.appendChild(idRow);
      if (copyFeedback) {
        const toast = el('div', 'gcb-copy-toast', copyFeedback);
        toast.dataset.testid = 'settings-copy-toast';
        idSection.appendChild(toast);
      } else {
        idSection.appendChild(
          el(
            'div',
            'gcb-muted',
            '官方扩展已内置固定 ID，直接双击电脑上的 gcb-host.exe 即可自动绑定；自编译开发版可复制此 ID 注册。',
          ),
        );
      }
      settingsCard.appendChild(idSection);

      const hostSection = el('div', 'gcb-settings-section');
      const hostHead = el('div', 'gcb-row');
      hostHead.appendChild(el('strong', undefined, '本地助手连接'));
      const hostActions = el('div', 'gcb-actions');
      const hostPingBtn = el('button', 'gcb-btn', '检测连接');
      hostPingBtn.type = 'button';
      hostPingBtn.dataset.testid = 'btn-settings-check-host';
      hostPingBtn.addEventListener('click', () => {
        void runAction(() => actions.checkConnection());
      });
      hostActions.appendChild(hostPingBtn);
      if (actions.openSetupPage) {
        const setupLinkBtn = el('button', 'gcb-btn gcb-btn-highlight', '完整设置页 ↗');
        setupLinkBtn.type = 'button';
        setupLinkBtn.dataset.testid = 'btn-open-setup';
        setupLinkBtn.addEventListener('click', () => {
          void runAction(() => actions.openSetupPage!());
        });
        hostActions.appendChild(setupLinkBtn);
      }
      hostHead.appendChild(hostActions);
      hostSection.appendChild(hostHead);

      const hostMeta = el(
        'div',
        `gcb-host-meta ${state.hostConnected ? 'connected' : 'disconnected'}`,
      );
      hostMeta.dataset.testid = 'settings-host-meta';
      const extVersion =
        typeof chrome !== 'undefined' && typeof chrome.runtime?.getManifest === 'function'
          ? chrome.runtime.getManifest()?.version
          : undefined;
      if (state.hostConnected && state.hostInfo) {
        const versionMismatch = Boolean(
          extVersion && state.hostInfo.hostVersion && extVersion !== state.hostInfo.hostVersion,
        );
        hostMeta.append(
          el(
            'div',
            undefined,
            `● 已连接 · v${state.hostInfo.hostVersion} (${state.hostInfo.os}/${state.hostInfo.arch})`,
          ),
          el(
            'div',
            'gcb-muted',
            versionMismatch
              ? `版本不一致（扩展 v${extVersion} / 本地助手 v${state.hostInfo.hostVersion}）· 请同步新版 gcb-host 后点击「检测连接」`
              : '状态正常 · 仅限本机直连，不对外开放端口',
          ),
        );
      } else {
        hostMeta.append(
          el('div', undefined, '○ 本地助手未连接'),
          el(
            'div',
            'gcb-muted',
            state.hostError ??
              '请双击运行电脑上的 gcb-host.exe 完成安装与绑定（官方扩展免填 ID），再点「检测连接」。',
          ),
        );
      }
      hostSection.appendChild(hostMeta);
      settingsCard.appendChild(hostSection);

      const wsSection = el('div', 'gcb-settings-section');
      const wsHead = el('div', 'gcb-row');
      wsHead.appendChild(
        el('strong', undefined, `已授权文件夹 (${state.workspaces.length})`),
      );
      const addWsBtn = el('button', 'gcb-btn gcb-btn-primary', '+ 添加文件夹');
      addWsBtn.type = 'button';
      addWsBtn.dataset.testid = 'btn-settings-pick-workspace';
      addWsBtn.disabled = !state.hostConnected;
      addWsBtn.title = state.hostConnected
        ? '选择要授权给 AI 访问的本地代码文件夹'
        : '请先连接本地助手';
      addWsBtn.addEventListener('click', () => {
        void runAction(() => actions.pickWorkspace());
      });
      wsHead.appendChild(addWsBtn);
      wsSection.appendChild(wsHead);

      if (state.workspaces.length === 0) {
        wsSection.appendChild(
          el(
            'div',
            'gcb-muted',
            state.hostConnected
              ? '还没有授权任何代码文件夹，点击「+ 添加文件夹」添加。'
              : '连接本地助手后，可在这里管理已授权的代码文件夹。',
          ),
        );
      } else {
        for (const ws of state.workspaces) {
          const wsRow = el('div', 'gcb-ws-chip-row');
          wsRow.dataset.testid = 'settings-workspace-item';
          const wsInfo = el('div', 'gcb-ws-chip-info');
          const isActive = ws.workspaceId === selectedWs?.workspaceId;
          wsInfo.append(
            el('span', 'gcb-ws-chip-name', `${isActive ? '✓ ' : ''}${ws.name}`),
            el('span', 'gcb-ws-chip-hint', ws.displayHint),
          );
          const wsBtns = el('div', 'gcb-actions');
          if (!isActive) {
            const useBtn = el('button', 'gcb-btn', '切换');
            useBtn.type = 'button';
            useBtn.addEventListener('click', () => {
              void runAction(() => actions.selectWorkspace(ws.workspaceId));
            });
            wsBtns.appendChild(useBtn);
          }
          const revBtn = el('button', 'gcb-btn gcb-btn-danger', '移除');
          revBtn.type = 'button';
          revBtn.addEventListener('click', () => {
            void runAction(() => actions.revokeWorkspace(ws.workspaceId));
          });
          wsBtns.appendChild(revBtn);
          wsRow.append(wsInfo, wsBtns);
          wsSection.appendChild(wsRow);
        }
      }
      settingsCard.appendChild(wsSection);

      const prefSection = el('div', 'gcb-settings-section');
      const titleRow = el('div', 'gcb-row');
      titleRow.appendChild(el('strong', undefined, '权限与使用习惯'));
      titleRow.appendChild(el('span', 'gcb-pill warn', '使用当前电脑用户权限'));
      prefSection.appendChild(titleRow);

      const modeRow = el('div', 'gcb-row');
      modeRow.appendChild(el('span', 'gcb-muted', '默认操作权限'));
      const modeSelect = el('select', 'gcb-select');
      modeSelect.dataset.testid = 'select-mode';
      for (const opt of [
        { value: 'ask', label: '仅查看（Ask：只读不改）' },
        { value: 'edit', label: '修改前确认（Edit · 推荐）' },
        { value: 'agent', label: '自动执行（Agent：自动改码与跑常用命令）' },
      ] as const) {
        const o = el('option', undefined, opt.label);
        o.value = opt.value;
        if (state.preferences.mode === opt.value) o.selected = true;
        modeSelect.appendChild(o);
      }
      modeSelect.addEventListener('change', () => {
        void runAction(() =>
          actions.updatePreferences({ mode: modeSelect.value as PermissionMode }),
        );
      });
      modeRow.appendChild(modeSelect);
      prefSection.appendChild(modeRow);

      if (state.preferences.mode === 'agent') {
        const cmdBoxWrap = el('div');
        cmdBoxWrap.style.display = 'flex';
        cmdBoxWrap.style.flexDirection = 'column';
        cmdBoxWrap.style.gap = '4px';
        cmdBoxWrap.appendChild(
          el('span', 'gcb-muted', '自动执行时免确认的常用命令（每行一条，输入完自动保存）'),
        );
        const cmdArea = el('textarea', 'gcb-textarea') as HTMLTextAreaElement;
        cmdArea.rows = 2;
        cmdArea.style.minHeight = '52px';
        cmdArea.style.fontFamily = 'var(--font-mono)';
        cmdArea.style.fontSize = '12px';
        cmdArea.dataset.testid = 'settings-agent-commands';
        cmdArea.value = (state.preferences.agentAllowedCommands ?? []).join('\r\n');
        cmdArea.placeholder = 'git status --short\r\nmvn.cmd test';
        cmdArea.addEventListener('change', () => {
          const parsed = cmdArea.value
            .split(/[\r\n,]+/)
            .map((s) => s.trim())
            .filter(Boolean);
          void runAction(() => actions.updatePreferences({ agentAllowedCommands: parsed }));
        });
        cmdBoxWrap.appendChild(cmdArea);
        prefSection.appendChild(cmdBoxWrap);
      }

      const policyRow = el('div', 'gcb-row');
      policyRow.appendChild(el('span', 'gcb-muted', '操作前确认方式'));
      const policySelect = el('select', 'gcb-select');
      policySelect.dataset.testid = 'select-approval-policy';
      const activePolicy: ApprovalPolicy = state.preferences.approvalPolicy ?? 'smart';
      for (const opt of [
        { value: 'ask', label: '每次都询问我' },
        { value: 'smart', label: '智能放行（默认，仅高风险操作弹窗确认）' },
        { value: 'full_access', label: '全部自动同意（仅限已授权文件夹内）' },
      ] as const) {
        const o = el('option', undefined, opt.label);
        o.value = opt.value;
        if (activePolicy === opt.value) o.selected = true;
        policySelect.appendChild(o);
      }
      policySelect.addEventListener('change', () => {
        void runAction(() =>
          actions.updatePreferences({ approvalPolicy: policySelect.value as ApprovalPolicy }),
        );
      });
      policyRow.appendChild(policySelect);
      prefSection.appendChild(policyRow);

      const wbScopeRow = el('div', 'gcb-row');
      wbScopeRow.appendChild(el('span', 'gcb-muted', '工作台布局记忆'));
      const wbScopeSelect = el('select', 'gcb-select');
      wbScopeSelect.dataset.testid = 'select-workbench-mode-scope';
      const activeWbScope: WorkbenchModeScope = normalizeWorkbenchModeScope(
        state.preferences.workbenchModeScope,
      );
      for (const opt of [
        { value: 'per_conversation', label: '每个对话单独记住（推荐）' },
        { value: 'shared', label: '所有对话保持一致' },
      ] as const) {
        const o = el('option', undefined, opt.label);
        o.value = opt.value;
        if (activeWbScope === opt.value) o.selected = true;
        wbScopeSelect.appendChild(o);
      }
      wbScopeSelect.addEventListener('change', () => {
        void runAction(() =>
          actions.updatePreferences({
            workbenchModeScope: wbScopeSelect.value as WorkbenchModeScope,
          }),
        );
      });
      wbScopeRow.appendChild(wbScopeSelect);
      prefSection.appendChild(wbScopeRow);

      const minimizeButtonRow = el('label', 'gcb-row');
      minimizeButtonRow.appendChild(el('span', 'gcb-muted', '显示页内工作台最小化按钮（Alt+Shift+F 仍可用）'));
      const minimizeButtonCheck = document.createElement('input');
      minimizeButtonCheck.type = 'checkbox';
      minimizeButtonCheck.checked = state.preferences.showInPageMinimizeButton === true;
      minimizeButtonCheck.dataset.testid = 'toggle-inpage-minimize-button';
      minimizeButtonCheck.addEventListener('change', () => {
        void runAction(() =>
          actions.updatePreferences({ showInPageMinimizeButton: minimizeButtonCheck.checked }),
        );
      });
      minimizeButtonRow.appendChild(minimizeButtonCheck);
      prefSection.appendChild(minimizeButtonRow);

      const sidebarEmailRow = el('label', 'gcb-row');
      sidebarEmailRow.appendChild(
        el('span', 'gcb-muted', '显示工作台左侧栏底部用户邮箱（默认隐藏保护隐私）'),
      );
      const sidebarEmailCheck = document.createElement('input');
      sidebarEmailCheck.type = 'checkbox';
      sidebarEmailCheck.checked = state.preferences.showSidebarAccountEmail === true;
      sidebarEmailCheck.dataset.testid = 'toggle-sidebar-account-email';
      sidebarEmailCheck.addEventListener('change', () => {
        void runAction(() =>
          actions.updatePreferences({ showSidebarAccountEmail: sidebarEmailCheck.checked }),
        );
      });
      sidebarEmailRow.appendChild(sidebarEmailCheck);
      prefSection.appendChild(sidebarEmailRow);

      if (COMPILE_ENABLE_FLOW) {
        const browserCtrlRow = el('label', 'gcb-row');
        browserCtrlRow.appendChild(
          el(
            'span',
            'gcb-muted',
            '允许 AI 调试与操控其他网页标签页（CDP；默认关闭，不影响 Google Flow）',
          ),
        );
        const browserCtrlCheck = document.createElement('input');
        browserCtrlCheck.type = 'checkbox';
        browserCtrlCheck.checked = state.preferences.browserControlEnabled === true;
        browserCtrlCheck.dataset.testid = 'toggle-browser-control-enabled';
        browserCtrlCheck.addEventListener('change', () => {
          void runAction(() =>
            actions.updatePreferences({ browserControlEnabled: browserCtrlCheck.checked }),
          );
        });
        browserCtrlRow.appendChild(browserCtrlCheck);
        prefSection.appendChild(browserCtrlRow);
      }

      const compactNativeRow = el('label', 'gcb-row');
      compactNativeRow.appendChild(
        el('span', 'gcb-muted', '精简 Gemini 原生页面（折叠冗长的工具记录）'),
      );
      const compactNativeCheck = document.createElement('input');
      compactNativeCheck.type = 'checkbox';
      compactNativeCheck.checked = state.preferences.compactNativePageHistory !== false;
      compactNativeCheck.dataset.testid = 'toggle-compact-native-page';
      compactNativeCheck.addEventListener('change', () => {
        void runAction(() =>
          actions.updatePreferences({ compactNativePageHistory: compactNativeCheck.checked }),
        );
      });
      compactNativeRow.appendChild(compactNativeCheck);
      prefSection.appendChild(compactNativeRow);

      const autoRow = el('label', 'gcb-row');
      autoRow.appendChild(el('span', 'gcb-muted', '自动把执行结果发回给 AI（减少手动点发送）'));
      const autoCheck = document.createElement('input');
      autoCheck.type = 'checkbox';
      autoCheck.checked = state.preferences.autoSend;
      autoCheck.dataset.testid = 'toggle-autosend';
      autoCheck.addEventListener('change', () => {
        void runAction(() => actions.updatePreferences({ autoSend: autoCheck.checked }));
      });
      autoRow.appendChild(autoCheck);
      prefSection.appendChild(autoRow);

      prefSection.appendChild(
        el(
          'div',
          'gcb-muted',
          '提示：发给 Gemini 的代码片段和日志会传输到云端；本地操作以当前电脑登录用户的权限运行。',
        ),
      );
      settingsCard.appendChild(prefSection);
      shell.appendChild(settingsCard);
    }

    if (state.activeTasks && state.activeTasks.length > 1 && actions.switchTask) {
      const taskBar = el('section', 'gcb-card');
      taskBar.dataset.testid = 'sp-parallel-tasks';
      const head = el('div', 'gcb-row');
      head.append(
        el('strong', undefined, `并行任务 (${state.activeTasks.length})`),
        el('span', 'gcb-muted', '点击切换监控页签'),
      );
      const taskList = el('div', 'gcb-parallel-list');
      const curTabId = state.activeTabGemini?.tabId ?? cp?.binding.tabId ?? null;
      for (const task of state.activeTasks) {
        const isCurrent =
          (cp && task.sessionId === cp.sessionId) ||
          (curTabId !== null && task.tabId === curTabId);
        const fullTitle = task.title || task.projectName || `页签 ${task.tabId}`;
        const statusVisual = resolveTaskStatusVisual({
          state: task.state,
          hasPendingApproval: task.hasPendingApproval,
          hasPendingFileLock: task.hasPendingFileLock,
          hasPendingOutbound: task.hasPendingOutbound,
          isAutoSending: task.isAutoSending,
          needsAttention:
            task.needsAttention ??
            (task.state === 'FAILED' ||
              (task.state === 'PAUSED' &&
                !task.hasPendingApproval &&
                !task.hasPendingFileLock &&
                !task.hasPendingOutbound)),
        });
        const btn = el(
          'button',
          `gcb-btn gcb-parallel-task-btn tone-${statusVisual.tone}${isCurrent ? ' is-current' : ''}`,
        ) as HTMLButtonElement;
        btn.type = 'button';
        btn.dataset.testid = 'sp-parallel-task-btn';
        btn.dataset.statusTone = statusVisual.tone;
        if (isCurrent) {
          btn.dataset.current = 'true';
        }
        const roundText = task.round > 0 ? `R${task.round}` : '';
        btn.title = [fullTitle, statusVisual.tagLabel, roundText].filter(Boolean).join(' · ');

        const dotEl = el(
          'span',
          `gcb-task-dot tone-${statusVisual.tone}${statusVisual.pulse ? ' pulse' : ''}`,
        );
        dotEl.dataset.testid = 'sp-parallel-task-dot';
        dotEl.dataset.statusTone = statusVisual.tone;
        dotEl.setAttribute('aria-hidden', 'true');

        const titleEl = el('span', 'gcb-parallel-task-name', fullTitle);
        titleEl.dataset.testid = 'sp-parallel-task-name';

        const metaEl = el('span', 'gcb-parallel-task-meta');
        if (roundText) {
          metaEl.appendChild(el('span', 'gcb-parallel-task-round', roundText));
        }
        const tagEl = el('span', `gcb-task-tag tone-${statusVisual.tone}`, statusVisual.tagLabel);
        tagEl.dataset.testid = 'sp-parallel-task-tag';
        tagEl.dataset.statusTone = statusVisual.tone;
        metaEl.appendChild(tagEl);

        btn.append(dotEl, titleEl, metaEl);
        btn.addEventListener('click', () => {
          void runAction(() => actions.switchTask!(task));
        });
        taskList.appendChild(btn);
      }
      taskBar.append(head, taskList);
      shell.appendChild(taskBar);
    }

    const usageCard = renderUsageCard({
      onOpenUsagePage: actions.openUsagePage
        ? () => {
            void runAction(() => actions.openUsagePage!());
          }
        : undefined,
    });
    shell.appendChild(usageCard);

    const statusCard = el('section', 'gcb-card');
    statusCard.dataset.testid = 'card-status';
    const connRow = el('div', 'gcb-row');
    const connBadge = el('div', 'gcb-conn-badge');
    const dot = el('span', `gcb-dot ${state.hostConnected ? 'online' : 'offline'}`);
    connBadge.append(
      dot,
      el('span', undefined, state.hostConnected ? '本地已连接' : '本地未连接'),
    );
    connRow.appendChild(connBadge);

    const rightBadges = el('div', 'gcb-actions');
    rightBadges.appendChild(
      el('span', 'gcb-pill', `模式: ${state.preferences.mode.toUpperCase()}`),
    );
    const checkBtn = el('button', 'gcb-btn gcb-btn-ghost', '检测连接');
    checkBtn.dataset.testid = 'btn-check-connection';
    checkBtn.addEventListener('click', () => {
      void runAction(() => actions.checkConnection());
    });
    rightBadges.appendChild(checkBtn);
    connRow.appendChild(rightBadges);
    statusCard.appendChild(connRow);

    const metaGrid = el('div', 'gcb-meta-grid');
    const projLine = el('div');
    projLine.append(
      el('span', undefined, '项目：'),
      el('span', 'gcb-meta-val', cp?.projectName ?? selectedWs?.name ?? '未选择'),
    );
    const sessLine = el('div', 'gcb-meta-session');
    const isBoundMatch =
      cp &&
      state.activeTabGemini &&
      cp.binding.conversationKey === state.activeTabGemini.conversationKey;
    const sessionStatusVisual: { label: string; state: 'bound' | 'other-tab' | 'ready' | 'offline' } = cp
      ? isBoundMatch
        ? { label: '已绑定', state: 'bound' }
        : { label: '已绑定 (非当前页)', state: 'other-tab' }
      : state.activeTabGemini?.isExternalConversation
        ? { label: '外部会话 (不同步)', state: 'other-tab' }
        : state.activeTabGemini
          ? { label: '就绪', state: 'ready' }
          : { label: '未打开 Gemini', state: 'offline' };
    const sessVal = el(
      'span',
      `gcb-meta-val gcb-session-status status-${sessionStatusVisual.state}`,
      sessionStatusVisual.label,
    );
    sessVal.dataset.testid = 'meta-session-status';
    sessVal.dataset.sessionStatus = sessionStatusVisual.state;
    sessLine.append(el('span', undefined, '会话：'), sessVal);
    metaGrid.append(projLine, sessLine);
    statusCard.appendChild(metaGrid);

    const feedback = deriveTurnFeedback(state);
    const bannerTone = !state.hostConnected ? 'error' : resolveCheckpointStatusVisual(cp).tone;
    const turnBanner = el(
      'div',
      `gcb-turn-banner actor-${feedback.actor}${feedback.actor === 'need_user' && bannerTone === 'error' ? ' tone-error' : ''}`,
    );
    turnBanner.dataset.testid = 'turn-feedback-banner';
    turnBanner.dataset.actor = feedback.actor;
    turnBanner.dataset.statusTone = bannerTone;

    const turnTop = el('div', 'gcb-turn-top');
    const actorPill = el('span', 'gcb-actor-pill');
    actorPill.dataset.testid = 'turn-actor-pill';
    actorPill.append(
      el('span', `gcb-pulse-dot ${feedback.isAnimating ? 'animating' : ''}`.trim()),
      el('span', undefined, feedback.actorLabel),
    );
    turnTop.appendChild(actorPill);

    if (feedback.showElapsedTimer && feedback.phaseStartedAtMs !== null) {
      const startMs = feedback.phaseStartedAtMs;
      const elapsedEl = el(
        'span',
        'gcb-elapsed',
        `${feedback.elapsedPrefix} ${formatElapsedDuration(Date.now() - startMs)}`,
      );
      elapsedEl.dataset.testid = 'turn-elapsed-timer';
      turnTop.appendChild(elapsedEl);
      elapsedTimerHandle = setInterval(() => {
        if (!elapsedEl.isConnected) {
          clearElapsedTimer();
          return;
        }
        elapsedEl.textContent = `${feedback.elapsedPrefix} ${formatElapsedDuration(Date.now() - startMs)}`;
      }, 1000);
    }

    const statusText = el('div', 'gcb-status-text', feedback.headline);
    statusText.dataset.testid = 'status-headline';

    const activityText = el('div', 'gcb-activity-text', feedback.activityLine);
    activityText.dataset.testid = 'turn-activity-line';

    const nextHint = el('div', 'gcb-next-hint', feedback.nextActionHint);
    nextHint.dataset.testid = 'turn-next-hint';

    turnBanner.append(turnTop, statusText, activityText, nextHint);

    if (cp && cp.state !== 'IDLE') {
      const stepsRow = el('div', 'gcb-round-steps');
      stepsRow.dataset.testid = 'round-progress-steps';
      for (const step of feedback.roundSteps) {
        const icon =
          step.status === 'done'
            ? '✓'
            : step.status === 'waiting_user'
              ? '!'
              : step.status === 'active'
                ? '●'
                : '○';
        const stepEl = el('span', `gcb-rstep ${step.status}`, `${icon} ${step.label}`);
        stepEl.dataset.stepKey = step.key;
        stepEl.dataset.stepStatus = step.status;
        stepsRow.appendChild(stepEl);
      }
      turnBanner.appendChild(stepsRow);
    }

    statusCard.appendChild(turnBanner);

    if (cp?.pauseReason && cp.state !== 'SEND_RESULT' && cp.pauseReason !== feedback.activityLine) {
      const notice = el('div', 'gcb-notice', cp.pauseReason);
      notice.dataset.testid = 'pause-notice';
      statusCard.appendChild(notice);
    }

    if (cp?.finalSummary && cp.state === 'COMPLETED') {
      const doneNote = el('div', 'gcb-notice', `结论：${cp.finalSummary}`);
      doneNote.dataset.testid = 'done-summary';
      statusCard.appendChild(doneNote);
    }

    const controls = el('div', 'gcb-actions');
    const isRunningActive =
      cp &&
      ['BINDING', 'WAIT_AI', 'PARSE', 'APPROVAL', 'EXECUTE', 'CHECKPOINT', 'SEND_RESULT'].includes(
        cp.state,
      );

    if (
      cp &&
      cp.pendingOutboundText &&
      (cp.state === 'PAUSED' || (cp.state === 'SEND_RESULT' && !isAutoSendingCheckpoint(cp)))
    ) {
      const targetPlatformLabel = getPlatformDescriptor(
        cp.platform ?? state.activeTabGemini?.platform ?? 'gemini',
      ).statusLabel;
      const sendNowBtn = el(
        'button',
        'gcb-btn gcb-btn-attention',
        `确认发送到 ${targetPlatformLabel} →`,
      );
      sendNowBtn.dataset.testid = 'btn-confirm-send';
      sendNowBtn.addEventListener('click', () => {
        void runAction(() => actions.confirmSend());
      });
      controls.appendChild(sendNowBtn);
      if (!state.preferences.autoSend) {
        const sendAutoBtn = el('button', 'gcb-btn gcb-btn-primary', '发送并自动续轮');
        sendAutoBtn.dataset.testid = 'btn-confirm-send-auto';
        sendAutoBtn.addEventListener('click', () => {
          void runAction(() => actions.confirmSend({ enableAutoSend: true }));
        });
        controls.appendChild(sendAutoBtn);
      }
    }

    if (cp && ['WAIT_AI', 'EXECUTE', 'APPROVAL'].includes(cp.state)) {
      const pauseBtn = el('button', 'gcb-btn', '暂停');
      pauseBtn.dataset.testid = 'btn-pause';
      pauseBtn.addEventListener('click', () => {
        void runAction(() => actions.pause());
      });
      controls.appendChild(pauseBtn);
    }

    if (cp && cp.state === 'PAUSED' && !cp.pendingOutboundText && !cp.pendingFileLock) {
      const isConvMismatch = Boolean(
        state.activeTabGemini &&
          cp.binding.conversationKey !== 'conv:new' &&
          cp.binding.conversationKey !== state.activeTabGemini.conversationKey,
      );
      const timeoutRetryMax = cp.aiTimeoutMaxRetries ?? 6;
      const resumeBtn = el(
        'button',
        isConvMismatch || cp.timeoutPaused ? 'gcb-btn gcb-btn-attention' : 'gcb-btn gcb-btn-primary',
        isConvMismatch
          ? '切回原会话并继续'
          : cp.timeoutPaused
            ? timeoutRetryMax > 0
              ? `确认继续重试（重置 ${timeoutRetryMax} 次）`
              : '确认继续重试'
            : '继续监听',
      );
      resumeBtn.dataset.testid = 'btn-resume';
      if (!isConvMismatch && !cp.timeoutPaused) {
        resumeBtn.title =
          '不发送新消息，仅恢复监听左侧网页的新回复（适用于你已在左侧手动回复/重新生成，或模型仍在输出时继续接管）';
      }
      resumeBtn.addEventListener('click', () => {
        void runAction(() => actions.resume());
      });
      controls.appendChild(resumeBtn);

      const remindBtn = el('button', 'gcb-btn', '发送协议提醒');
      remindBtn.dataset.testid = 'btn-remind-protocol';
      remindBtn.addEventListener('click', () => {
        void runAction(() => actions.sendProtocolReminder());
      });
      controls.appendChild(remindBtn);
    }

    if (cp && cp.state !== 'COMPLETED' && cp.state !== 'IDLE') {
      const stopBtn = el('button', 'gcb-btn gcb-btn-danger', '停止');
      stopBtn.dataset.testid = 'btn-stop';
      stopBtn.addEventListener('click', () => {
        void runAction(() => actions.stop());
      });
      controls.appendChild(stopBtn);
    }

    const detailBtn = el(
      'button',
      'gcb-btn gcb-btn-ghost',
      showDetailsDrawer && !showChangesOnly ? '收起详情' : '查看详情',
    );
    detailBtn.dataset.testid = 'btn-toggle-details';
    detailBtn.addEventListener('click', () => {
      if (showDetailsDrawer && !showChangesOnly) {
        showDetailsDrawer = false;
      } else {
        showDetailsDrawer = true;
        showChangesOnly = false;
      }
      render();
    });
    controls.appendChild(detailBtn);

    const matchingLiveTask = cp
      ? (state.activeTasks ?? []).find((t) => t.sessionId === cp.sessionId)
      : undefined;
    const taskTabId =
      (matchingLiveTask && matchingLiveTask.tabId > 0 ? matchingLiveTask.tabId : null) ??
      (cp && typeof cp.binding.tabId === 'number' && cp.binding.tabId > 0
        ? cp.binding.tabId
        : null) ??
      state.activeTabGemini?.tabId ??
      null;
    const taskPlatform =
      matchingLiveTask?.platform ??
      cp?.platform ??
      state.activeTabGemini?.platform ??
      state.preferences.preferredPlatform;
    const isViewingOtherBrowserTab =
      typeof taskTabId === 'number' &&
      state.browserActiveTabId !== undefined &&
      state.browserActiveTabId !== taskTabId;
    if (cp && cp.state !== 'IDLE' && isViewingOtherBrowserTab && actions.openTaskTab) {
      const openTabBtn = el('button', 'gcb-btn', '打开 ↗');
      openTabBtn.type = 'button';
      openTabBtn.dataset.testid = 'btn-open-task-tab';
      openTabBtn.title = '跳转到当前任务对应的模型页签';
      openTabBtn.addEventListener('click', () => {
        void runAction(() => actions.openTaskTab!(taskTabId, taskPlatform));
      });
      controls.appendChild(openTabBtn);
    }
    statusCard.appendChild(controls);

    if (!isRunningActive || cp?.state === 'COMPLETED') {
      const taskInput = el('textarea', 'gcb-textarea') as HTMLTextAreaElement;
      taskInput.placeholder = '输入本地编程需求（例如：定位失败单测，修复代码并运行测试验证）...';
      taskInput.value = taskDraft;
      taskInput.dataset.testid = 'input-task';
      taskInput.addEventListener('input', () => {
        taskDraft = taskInput.value;
      });

      const startBtn = el('button', 'gcb-btn gcb-btn-primary', '开始任务');
      startBtn.dataset.testid = 'btn-start-task';
      startBtn.addEventListener('click', () => {
        if (!taskDraft.trim()) {
          uiError = '请输入任务需求后再点击开始';
          render();
          return;
        }
        const submitted = taskDraft.trim();
        void runAction(async () => {
          await actions.startTask(submitted);
          taskDraft = '';
        });
      });

      statusCard.append(taskInput, startBtn);
    }

    shell.appendChild(statusCard);

    if (cp?.pendingApproval) {
      const model = buildApprovalCardModel(cp.pendingApproval.preview);
      const appCard = el('section', 'gcb-card gcb-card-approval');
      appCard.dataset.testid = 'card-approval';

      appCard.appendChild(el('strong', undefined, model.headline));
      appCard.appendChild(el('div', 'gcb-muted', model.subline));

      if (model.risks.length > 0) {
        const riskList = el('div', 'gcb-risk-list');
        for (const r of model.risks) {
          riskList.appendChild(el('div', undefined, `⚠ ${r}`));
        }
        appCard.appendChild(riskList);
      }

      const appActions = el('div', 'gcb-actions');
      const previewBtn = el(
        'button',
        'gcb-btn',
        showApprovalDetail ? '收起预览' : model.expandableDetailTitle,
      );
      previewBtn.dataset.testid = 'btn-approval-preview';
      previewBtn.addEventListener('click', () => {
        showApprovalDetail = !showApprovalDetail;
        render();
      });

      const allowBtn = el('button', 'gcb-btn gcb-btn-primary', '允许一次');
      allowBtn.dataset.testid = 'btn-approve-once';
      allowBtn.addEventListener('click', () => {
        showApprovalDetail = false;
        void runAction(() => actions.decideApproval('allow_once'));
      });

      const rejectBtn = el('button', 'gcb-btn gcb-btn-danger', '拒绝');
      rejectBtn.dataset.testid = 'btn-reject-once';
      rejectBtn.addEventListener('click', () => {
        showApprovalDetail = false;
        void runAction(() => actions.decideApproval('reject'));
      });

      appActions.append(previewBtn, allowBtn, rejectBtn);
      appCard.appendChild(appActions);

      if (showApprovalDetail) {
        const code = el('pre', 'gcb-code-preview', model.expandableDetailBody);
        code.dataset.testid = 'approval-detail-preview';
        appCard.appendChild(code);
      }

      shell.appendChild(appCard);
    }

    if (cp?.pendingFileLock) {
      const lock = cp.pendingFileLock;
      const lockCard = el('section', 'gcb-card gcb-card-approval gcb-card-file-lock');
      lockCard.dataset.testid = 'card-file-lock';
      lockCard.appendChild(el('strong', undefined, '🔒 文件被并行会话锁定 · 已暂停等待确认'));
      lockCard.appendChild(
        el(
          'div',
          'gcb-muted',
          '已暂停本轮写入与自动回传，避免并行覆盖冲突或空转重试，请确认接下来操作：',
        ),
      );

      const groups = groupFileLocksByOwner(lock.locks, {
        activeTasks: state.activeTasks,
        recentSessions: state.recentSessions,
        currentSubagents: cp.subagents,
      });
      for (const group of groups) {
        const row = el('div', 'gcb-lock-owner-block');
        const ownerLine = el(
          'div',
          'gcb-muted',
          `占用会话：${group.owner.displayName}（${group.owner.statusLabel}）`,
        );
        row.appendChild(ownerLine);
        const pathsEl = el(
          'div',
          'gcb-lock-paths',
          group.entries.map(formatLockDisplayPath).join('，'),
        );
        row.appendChild(pathsEl);
        if (group.owner.switchTarget && actions.switchTask) {
          const target = group.owner.switchTarget;
          const liveTask = (state.activeTasks ?? []).find(
            (t) =>
              t.sessionId === group.owner.baseSessionId ||
              (target.sessionTabId !== undefined && t.tabId === target.sessionTabId),
          );
          if (liveTask) {
            const inspectBtn = el('button', 'gcb-btn', '查看占用会话 ↗');
            inspectBtn.dataset.testid = 'btn-lock-inspect-owner';
            inspectBtn.addEventListener('click', () => {
              void runAction(() => actions.switchTask!(liveTask));
            });
            row.appendChild(inspectBtn);
          }
        }
        lockCard.appendChild(row);
      }

      if (lock.lastRetryMessage) {
        lockCard.appendChild(el('div', 'gcb-notice', lock.lastRetryMessage));
      }

      const lockActions = el('div', 'gcb-actions');
      lockActions.style.flexWrap = 'wrap';

      const retryBtn = el('button', 'gcb-btn gcb-btn-attention', '重试写入并继续');
      retryBtn.dataset.testid = 'btn-lock-retry';
      retryBtn.addEventListener('click', () => {
        void runAction(async () => {
          if (actions.resolveFileLock) {
            await actions.resolveFileLock('retry');
          } else {
            await actions.resume();
          }
        });
      });
      lockActions.appendChild(retryBtn);

      if (actions.resolveFileLock) {
        const forceBtn = el('button', 'gcb-btn', '强制解锁并重试');
        forceBtn.dataset.testid = 'btn-lock-force-unlock';
        forceBtn.addEventListener('click', () => {
          void runAction(async () => {
            await actions.resolveFileLock!('force_unlock');
          });
        });
        lockActions.appendChild(forceBtn);

        const skipBtn = el('button', 'gcb-btn', '跳过并告知 AI');
        skipBtn.dataset.testid = 'btn-lock-skip';
        skipBtn.addEventListener('click', () => {
          void runAction(async () => {
            await actions.resolveFileLock!('skip_to_ai');
          });
        });
        lockActions.appendChild(skipBtn);
      }

      const stopLockBtn = el('button', 'gcb-btn gcb-btn-danger', '停止');
      stopLockBtn.dataset.testid = 'btn-lock-stop';
      stopLockBtn.addEventListener('click', () => {
        void runAction(() => actions.stop());
      });
      lockActions.appendChild(stopLockBtn);

      lockCard.appendChild(lockActions);
      shell.appendChild(lockCard);
    }

    const summaryCard = el('section', 'gcb-card');
    summaryCard.dataset.testid = 'card-summary';
    const recentLine = el(
      'div',
      undefined,
      `最近：${cp?.recentSummary ?? '暂无工具执行记录'}`,
    );
    recentLine.dataset.testid = 'recent-summary';
    summaryCard.appendChild(recentLine);

    const testRow = el('div', 'gcb-row');
    const testMeta = TEST_LABELS[cp?.testStatus ?? 'not_run'];
    const testLeft = el('div', 'gcb-actions');
    testLeft.append(
      el('span', 'gcb-muted', '测试：'),
      el('span', `gcb-pill ${testMeta.cls}`.trim(), testMeta.label),
    );
    testLeft.dataset.testid = 'test-status';

    const changesBtn = el(
      'button',
      'gcb-btn gcb-btn-ghost',
      `查看变更 (${cp?.modifiedFiles.length ?? 0})`,
    );
    changesBtn.dataset.testid = 'btn-view-changes';
    changesBtn.addEventListener('click', () => {
      showDetailsDrawer = !(showDetailsDrawer && showChangesOnly);
      showChangesOnly = true;
      render();
    });

    const summaryRight = el('div', 'gcb-actions');
    if (actions.openActivityPage) {
      const actBtn = el('button', 'gcb-btn gcb-btn-ghost', '活动审计 ↗');
      actBtn.dataset.testid = 'btn-open-activity';
      actBtn.addEventListener('click', () => {
        void runAction(() => actions.openActivityPage!());
      });
      summaryRight.appendChild(actBtn);
    }
    summaryRight.appendChild(changesBtn);
    testRow.append(testLeft, summaryRight);
    summaryCard.appendChild(testRow);
    shell.appendChild(summaryCard);

    if (showDetailsDrawer) {
      const drawer = el('section', 'gcb-card');
      drawer.dataset.testid = 'drawer-details';

      const head = el('div', 'gcb-row');
      head.appendChild(
        el('strong', undefined, showChangesOnly ? 'Host 记录的变更文件清单' : '执行日志与原始协议详情'),
      );
      const drawerBtns = el('div', 'gcb-actions');
      const expBtn = el('button', 'gcb-btn gcb-btn-ghost', '导出本地日志');
      expBtn.addEventListener('click', () => {
        void runAction(async () => {
          exportedJsonText = await actions.exportLogs();
          render();
        });
      });
      const clrBtn = el('button', 'gcb-btn gcb-btn-ghost', '清除历史');
      clrBtn.addEventListener('click', () => {
        void runAction(async () => {
          await actions.clearLogs();
          exportedJsonText = null;
          render();
        });
      });
      drawerBtns.append(expBtn, clrBtn);
      head.appendChild(drawerBtns);
      drawer.appendChild(head);

      if (cp && cp.modifiedFiles.length > 0) {
        const filesBox = el(
          'pre',
          'gcb-code-preview',
          cp.modifiedFiles.map((p) => `M  ${p}`).join('\r\n'),
        );
        filesBox.dataset.testid = 'modified-files-list';
        drawer.appendChild(filesBox);
      } else if (showChangesOnly) {
        drawer.appendChild(el('div', 'gcb-muted', '当前会话暂无已落盘的文件修改。'));
      }

      if (!showChangesOnly) {
        if (cp?.pendingOutboundText) {
          drawer.appendChild(el('div', 'gcb-muted', '待发送消息信封预览：'));
          drawer.appendChild(el('pre', 'gcb-code-preview', cp.pendingOutboundText));
        }

        const logList = el('div', 'gcb-log-list');
        const logs = cp?.logs ?? [];
        if (logs.length === 0) {
          logList.appendChild(el('div', 'gcb-muted', '暂无日志条目。'));
        } else {
          for (const entry of [...logs].reverse()) {
            const item = el('div', 'gcb-log-item');
            const h = el('div', 'gcb-log-head');
            const tagText = entry.toolName ? `R${entry.round} · ${entry.toolName}` : `R${entry.round} · ${entry.kind.toUpperCase()}`;
            const metaRight = [
              typeof entry.exitCode === 'number' ? `exit ${entry.exitCode}` : '',
              entry.durationMs !== undefined ? formatDurationMs(entry.durationMs) : '',
              new Date(entry.timestampMs).toLocaleTimeString(),
            ]
              .filter(Boolean)
              .join(' · ');
            h.append(el('span', undefined, tagText), el('span', undefined, metaRight));
            item.appendChild(h);
            item.appendChild(el('div', undefined, entry.summary));
            if (entry.commandLine) {
              item.appendChild(el('div', 'gcb-muted', `$ ${entry.commandLine}`));
            } else if (entry.targetPaths && entry.targetPaths.length > 0) {
              item.appendChild(el('div', 'gcb-muted', entry.targetPaths.join(', ')));
            }
            if (entry.diff || entry.stdout || entry.stderr) {
              item.appendChild(
                el(
                  'pre',
                  'gcb-code-preview',
                  (entry.diff ?? entry.stderr ?? entry.stdout ?? '').slice(0, 600),
                ),
              );
            } else if (entry.detail) {
              item.appendChild(el('pre', 'gcb-code-preview', entry.detail.slice(0, 600)));
            }
            logList.appendChild(item);
          }
        }
        drawer.appendChild(logList);
      }

      if (exportedJsonText) {
        drawer.appendChild(el('div', 'gcb-muted', 'Host 权威审计日志导出：'));
        drawer.appendChild(el('pre', 'gcb-code-preview', exportedJsonText));
      }

      shell.appendChild(drawer);
    }

    root.replaceChildren(shell);
    if (prevScrollTop > 0) {
      if (scrollEl) {
        scrollEl.scrollTop = prevScrollTop;
      } else if (typeof window.scrollTo === 'function') {
        window.scrollTo(0, prevScrollTop);
      }
    }
  }

  render();

  return {
    updateState(next: BridgeDashboardState) {
      state = next;
      render();
    },
  };
}
