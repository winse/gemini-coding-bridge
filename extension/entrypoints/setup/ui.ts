import { PermissionMode } from '../../src/native/client';
import { BridgeDashboardState } from '../../src/runtime-messages';
import {
  isValidChromeExtensionId,
  parseAllowedCommandSignatures,
} from '../../src/setup/generator';
import { COMPILE_ENABLE_FLOW } from '../../src/platform/build-config';
import {
  DEFAULT_WEB_MODEL_PLATFORM,
  listPlatformDescriptors,
  listPlatformHostnames,
  normalizePlatformId,
} from '../../src/platform/registry';
import {
  ApprovalPolicy,
  BridgePreferences,
  clampConcurrency,
  normalizeWorkbenchModeScope,
  WebModelPlatform,
  WorkbenchModeScope,
} from '../../src/storage/preferences';

export interface SetupPreferencesPatch {
  mode?: PermissionMode;
  approvalPolicy?: ApprovalPolicy;
  workbenchModeScope?: WorkbenchModeScope;
  showInPageMinimizeButton?: boolean;
  showSidebarAccountEmail?: boolean;
  autoSend?: boolean;
  agentAllowedCommands?: string[];
  selectedWorkspaceId?: string | null;
  compactNativePageHistory?: boolean;
  largePayloadAsAttachment?: boolean;
  bootstrapIncludeTree?: boolean;
  bootstrapIncludeGitStatus?: boolean;
  bootstrapIncludeProjectInstructions?: boolean;
  bootstrapIncludeGlobalLessons?: boolean;
  bootstrapIncludeLessonDisciplineRule?: boolean;
  bootstrapIncludeMcpTools?: boolean;
  browserControlEnabled?: boolean;
  dockEnabled?: boolean;
  dockDefaultPlatform?: WebModelPlatform;
  dockMaxConcurrentSlots?: number;
  dockAutoApproveSafeEdits?: boolean;
}

export interface SetupPageController {
  detectedExtensionId: string;
  checkConnection(reconnect?: boolean): Promise<BridgeDashboardState>;
  pickHostDir?(): Promise<{
    directory: string;
    hasHostExe: boolean;
    hostExePath: string;
    state: BridgeDashboardState;
  }>;
  setHostDir?(hostDir: string | null): Promise<BridgeDashboardState>;
  pickWorkspace(allowSubdirectoryDispatch?: boolean): Promise<BridgeDashboardState>;
  selectWorkspace?(workspaceId: string): Promise<BridgeDashboardState>;
  updateWorkspaceOptions?(
    workspaceId: string,
    allowSubdirectoryDispatch: boolean,
  ): Promise<BridgeDashboardState>;
  revokeWorkspace?(workspaceId: string): Promise<BridgeDashboardState>;
  installDockAgent?(params: {
    target: string;
    chromeUserDataDir?: string;
    chromeProfileDirectory?: string;
  }): Promise<BridgeDashboardState>;
  savePreferences(patch: SetupPreferencesPatch): Promise<BridgeDashboardState>;
  openGeminiWeb(): Promise<void>;
  openCompactGeminiWindow?(url?: string): Promise<void>;
}

/**
 * Organized 4-Section Setup & Control Center Page (`textContent` only):
 * 1. Native Host 桌面绑定与实时握手 (32-char Extension ID + gcb-host.exe binding)
 * 2. 第一次会话（Round 1）启动注入内容与默认安全策略 (Bootstrap anatomy + PermissionMode/Approval/AutoSend)
 * 3. 已授权本地项目目录管理 (Add / Select Default / Toggle Subdirectory Narrowing / Revoke + On-Demand Popup info)
 * 4. GCB Dock 外部 Agent 协同与多账号 Chrome 配置 (Dock runtime prefs + Multi-Account Chrome Data Dir + 1-click Agent install)
 */
export function mountSetupPageApp(root: HTMLElement, controller: SetupPageController) {
  let dashboard: BridgeDashboardState | null = null;
  let activeToast: { text: string; kind: 'info' | 'success' | 'error' } | null = null;
  let toastEl: HTMLElement | null = null;
  let toastTimer: ReturnType<typeof setTimeout> | null = null;
  let prefAutoSaveSeq = 0;
  let pendingPrefSaves = 0;
  let prefsInitializedFromState = false;
  let dockEnvInitializedFromState = false;
  let hostDirInitializedFromState = false;
  let hostDirBusy = false;
  const dirtyPrefKeys = new Set<keyof typeof form>();
  let cmdSaveDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  let slotsSaveDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  let lastQueuedAgentCommandsText: string | null = null;
  let autoPollTimer: ReturnType<typeof setInterval> | null = null;
  let autoPollingActive = false;
  let autoPollAttempts = 0;

  const form = {
    extensionId: controller.detectedExtensionId.trim(),
    hostDir: '',
    // Round-1 First Session Bootstrap & Safety Policies
    mode: 'agent' as PermissionMode,
    approvalPolicy: 'smart' as ApprovalPolicy,
    workbenchModeScope: 'per_conversation' as WorkbenchModeScope,
    showInPageMinimizeButton: false,
    showSidebarAccountEmail: false,
    autoSend: true,
    agentAllowedCommandsText: '',
    compactNativePageHistory: true,
    largePayloadAsAttachment: true,
    bootstrapIncludeTree: true,
    bootstrapIncludeGitStatus: true,
    bootstrapIncludeProjectInstructions: true,
    bootstrapIncludeGlobalLessons: true,
    bootstrapIncludeLessonDisciplineRule: true,
    bootstrapIncludeMcpTools: true,
    browserControlEnabled: false,
    // Workspace authorization default
    newWsAllowSubdirs: true,
    // GCB Dock External Agent & Multi-Account Chrome
    dockEnabled: true,
    dockDefaultPlatform: 'gemini' as WebModelPlatform,
    dockMaxConcurrentSlots: 3,
    dockAutoApproveSafeEdits: false,
    dockTargets: {
      antigravity: true,
      cursor: true,
      codex: true,
      claude: true,
    },
    chromeUserDataDir: '',
    chromeProfileDirectory: '',
  };

  function buildFullPrefsPatch(includeSelectedWorkspace = false): SetupPreferencesPatch {
    return {
      mode: form.mode,
      approvalPolicy: form.approvalPolicy,
      workbenchModeScope: form.workbenchModeScope,
      showInPageMinimizeButton: form.showInPageMinimizeButton,
      showSidebarAccountEmail: form.showSidebarAccountEmail,
      autoSend: form.autoSend,
      agentAllowedCommands: parseAllowedCommandSignatures(form.agentAllowedCommandsText),
      compactNativePageHistory: form.compactNativePageHistory,
      largePayloadAsAttachment: form.largePayloadAsAttachment,
      bootstrapIncludeTree: form.bootstrapIncludeTree,
      bootstrapIncludeGitStatus: form.bootstrapIncludeGitStatus,
      bootstrapIncludeProjectInstructions: form.bootstrapIncludeProjectInstructions,
      bootstrapIncludeGlobalLessons: form.bootstrapIncludeGlobalLessons,
      bootstrapIncludeLessonDisciplineRule: form.bootstrapIncludeLessonDisciplineRule,
      bootstrapIncludeMcpTools: form.bootstrapIncludeMcpTools,
      browserControlEnabled: form.browserControlEnabled,
      dockEnabled: form.dockEnabled,
      dockDefaultPlatform: form.dockDefaultPlatform,
      dockMaxConcurrentSlots: clampConcurrency(form.dockMaxConcurrentSlots),
      dockAutoApproveSafeEdits: form.dockAutoApproveSafeEdits,
      ...(includeSelectedWorkspace
        ? {
            selectedWorkspaceId:
              dashboard?.preferences.selectedWorkspaceId ??
              dashboard?.workspaces[0]?.workspaceId ??
              null,
          }
        : {}),
    };
  }

  function stopAutoPoll(): void {
    if (autoPollTimer !== null) {
      clearInterval(autoPollTimer);
      autoPollTimer = null;
    }
    autoPollingActive = false;
    autoPollAttempts = 0;
  }

  function startAutoPoll(): void {
    if (dashboard?.hostConnected) {
      stopAutoPoll();
      return;
    }
    stopAutoPoll();
    autoPollingActive = true;
    autoPollAttempts = 0;
    autoPollTimer = setInterval(() => {
      if (!root.isConnected || dashboard?.hostConnected || autoPollAttempts >= 30) {
        stopAutoPoll();
        if (root.isConnected) render();
        return;
      }
      autoPollAttempts += 1;
      void controller
        .checkConnection()
        .then((next) => {
          const formChanged = applyDashboardState(next);
          if (next.hostConnected) {
            stopAutoPoll();
            showToast('已自动检测到本地助手连接成功！', { kind: 'success' });
            render();
          } else if (formChanged) {
            render();
          }
        })
        .catch(() => undefined);
    }, 2500);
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

  function makeCardHeader(num: string, titleText: string, badgeNode?: HTMLElement): HTMLElement {
    const head = el('div', 'card-head');
    const grp = el('div', 'card-title-group');
    grp.append(el('span', 'section-num', num), el('h2', 'card-title', titleText));
    head.appendChild(grp);
    if (badgeNode) head.appendChild(badgeNode);
    return head;
  }

  function syncToastDom(): void {
    if (!activeToast) {
      if (toastEl) {
        toastEl.remove();
        toastEl = null;
      }
      return;
    }
    if (!toastEl) {
      toastEl = el('div', 'toast-banner');
      toastEl.dataset.testid = 'setup-toast';
      toastEl.setAttribute('role', 'status');
      toastEl.setAttribute('aria-live', 'polite');
    }
    toastEl.className = `toast-banner ${activeToast.kind === 'error' ? 'error' : activeToast.kind === 'success' ? 'success' : ''}`.trim();
    toastEl.textContent = activeToast.text;
    if (toastEl.parentElement !== root) {
      root.appendChild(toastEl);
    }
  }

  function showToast(
    text: string,
    opts: { kind?: 'info' | 'success' | 'error'; durationMs?: number } = {},
  ): void {
    const kind = opts.kind ?? 'info';
    const durationMs = opts.durationMs ?? (kind === 'error' ? 5000 : 2800);
    activeToast = { text, kind };
    syncToastDom();
    if (toastTimer !== null) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
    if (durationMs > 0) {
      toastTimer = setTimeout(() => {
        toastTimer = null;
        activeToast = null;
        syncToastDom();
      }, durationMs);
    }
  }

  function setFeedback(text: string, isError = false): void {
    render();
    showToast(text, { kind: isError ? 'error' : 'info' });
  }

  function autoSavePreferences(
    summaryText: string,
    changedPatch: SetupPreferencesPatch,
    dirtyKeys: ReadonlyArray<keyof typeof form> = [],
  ): void {
    for (const key of dirtyKeys) {
      dirtyPrefKeys.add(key);
    }
    const patch: SetupPreferencesPatch = prefsInitializedFromState
      ? buildFullPrefsPatch(false)
      : { ...changedPatch };
    const seq = ++prefAutoSaveSeq;
    pendingPrefSaves += 1;
    void (async () => {
      try {
        const next = await controller.savePreferences(patch);
        if (seq === prefAutoSaveSeq) {
          const formChanged = applyDashboardState(next);
          if (formChanged) {
            render();
          }
          showToast(`✓ ${summaryText}`, { kind: 'success' });
        }
      } catch (err) {
        if (dirtyKeys.includes('agentAllowedCommandsText')) {
          lastQueuedAgentCommandsText = null;
        }
        if (seq === prefAutoSaveSeq) {
          showToast(
            `自动保存失败：${err instanceof Error ? err.message : String(err)}`,
            { kind: 'error' },
          );
        }
      } finally {
        pendingPrefSaves = Math.max(0, pendingPrefSaves - 1);
      }
    })();
  }

  function flushAgentCommandsSave(force = false): void {
    if (cmdSaveDebounceTimer !== null) {
      clearTimeout(cmdSaveDebounceTimer);
      cmdSaveDebounceTimer = null;
    }
    if (!force && lastQueuedAgentCommandsText === form.agentAllowedCommandsText) {
      return;
    }
    lastQueuedAgentCommandsText = form.agentAllowedCommandsText;
    autoSavePreferences(
      '已自动保存免确认命令列表',
      { agentAllowedCommands: parseAllowedCommandSignatures(form.agentAllowedCommandsText) },
      ['agentAllowedCommandsText'],
    );
  }

  function flushDockMaxSlotsSave(): void {
    if (slotsSaveDebounceTimer !== null) {
      clearTimeout(slotsSaveDebounceTimer);
      slotsSaveDebounceTimer = null;
    }
    autoSavePreferences(
      `已自动保存最多同时运行 ${form.dockMaxConcurrentSlots} 个后台标签页`,
      { dockMaxConcurrentSlots: clampConcurrency(form.dockMaxConcurrentSlots) },
      ['dockMaxConcurrentSlots'],
    );
  }

  if (typeof window !== 'undefined') {
    const onPageHide = () => {
      if (!root.isConnected) {
        window.removeEventListener('pagehide', onPageHide);
        return;
      }
      if (cmdSaveDebounceTimer !== null) {
        flushAgentCommandsSave(true);
      }
      if (slotsSaveDebounceTimer !== null) {
        flushDockMaxSlotsSave();
      }
    };
    window.addEventListener('pagehide', onPageHide);
  }

  function render(): void {
    root.replaceChildren();
    const idValid = isValidChromeExtensionId(form.extensionId);
    const hostConnected = Boolean(dashboard?.hostConnected);
    const workspaces = dashboard?.workspaces ?? [];
    const hasWorkspace = workspaces.length > 0;
    const hostReady = idValid && hostConnected;
    const workspaceReady = hostReady && hasWorkspace;
    const dockSt = dashboard?.dockAgentStatus ?? null;
    const dockConfiguredAny = Boolean(
      dockSt && (dockSt.antigravity || dockSt.cursor || dockSt.codex || dockSt.claude),
    );

    const shell = el('div', 'setup-shell');

    // =========================================================================
    // Header & Step Readiness Bar
    // =========================================================================
    const header = el('header', 'setup-header');
    const titleWrap = el('div', 'setup-title-wrap');
    titleWrap.append(
      el('h1', 'setup-title', 'Gemini Coding Bridge · 设置'),
      el(
        'p',
        'setup-subtitle',
        '连接本地助手、授权代码文件夹，按习惯调整 AI 的工作方式',
      ),
    );

    const stepsBar = el('div', 'setup-steps');
    const steps = [
      { label: '1. 复制扩展 ID', done: idValid },
      { label: '2. 连接本地助手', done: hostReady },
      { label: '3. 授权代码目录', done: workspaceReady },
      {
        label: dockConfiguredAny ? '4. 已接入其他 AI 工具' : '4. 接入其他 AI 工具 (可选)',
        done: dockConfiguredAny || (hostReady && form.dockEnabled),
      },
    ];
    for (const s of steps) {
      stepsBar.appendChild(
        el('span', `step-chip ${s.done ? 'done' : 'pending'}`, `${s.done ? '✓' : '○'} ${s.label}`),
      );
    }

    const launchGeminiBtn = el(
      'button',
      workspaceReady ? 'btn btn-primary' : 'btn',
      workspaceReady ? '打开 Gemini →' : '完成连接并授权目录后即可打开 Gemini',
    );
    launchGeminiBtn.dataset.testid = 'btn-save-and-open-gemini';
    launchGeminiBtn.disabled = !workspaceReady;
    launchGeminiBtn.addEventListener('click', () => {
      void (async () => {
        try {
          const next = await controller.savePreferences(buildFullPrefsPatch(true));
          applyDashboardState(next);
          await controller.openGeminiWeb();
          setFeedback('设置已保存，正在打开 Gemini 网页端。');
        } catch (err) {
          setFeedback(err instanceof Error ? err.message : String(err), true);
        }
      })();
    });

    header.append(titleWrap, stepsBar, launchGeminiBtn);
    shell.appendChild(header);

    const grid = el('div', 'setup-grid');
    const leftCol = el('div', 'setup-col');
    const rightCol = el('div', 'setup-col');

    // =========================================================================
    // Section 1 (Left Top): 连接本地助手
    // =========================================================================
    const bindCard = el('section', 'panel-card');
    bindCard.dataset.testid = 'card-desktop-bind';
    bindCard.appendChild(
      makeCardHeader(
        '1',
        '连接本地助手',
        el('span', idValid ? 'badge-ok' : 'badge-err', idValid ? '✓ 扩展 ID 正常' : '扩展 ID 异常'),
      ),
    );

    const prepList = el('div', 'prep-list');
    const p1 = el('div', 'prep-item');
    p1.append(el('span', 'prep-label', '配置工具'), el('span', 'prep-val', '双击运行 gcb-host.exe 一键安装与绑定'));
    const p2 = el('div', 'prep-item');
    p2.append(el('span', 'prep-label', '本机通信'), el('span', 'prep-val', '仅限本机直连，不对外开放 ✓'));
    const p3 = el('div', 'prep-item');
    p3.append(el('span', 'prep-label', '自动唤醒'), el('span', 'prep-val', '没开浏览器也能按需自动打开 ✓'));
    prepList.append(p1, p2, p3);
    bindCard.appendChild(prepList);

    const extGroup = el('div', 'field-group');
    extGroup.appendChild(
      el('label', 'field-label', '当前浏览器的扩展 ID（官方扩展已内置固定 ID 自动绑定；仅自编译开发版需要复制）'),
    );
    const extInputRow = el('div', 'input-row');
    const extInput = el('input', 'text-input mono') as HTMLInputElement;
    extInput.type = 'text';
    extInput.readOnly = true;
    extInput.value = form.extensionId;
    extInput.dataset.testid = 'input-extension-id';

    const copyIdBtn = el('button', 'btn btn-primary', '复制 ID');
    copyIdBtn.type = 'button';
    copyIdBtn.dataset.testid = 'btn-copy-extension-id';
    copyIdBtn.disabled = !idValid;
    copyIdBtn.addEventListener('click', () => {
      void navigator.clipboard?.writeText(form.extensionId);
      if (!hostConnected) startAutoPoll();
      setFeedback(
        hostConnected
          ? `已复制扩展 ID：${form.extensionId}`
          : `已复制扩展 ID：${form.extensionId}。官方扩展已自动绑定；若使用自编译开发版，可运行 gcb-host.exe register --extension-id ${form.extensionId}，本页会自动检测连接状态。`,
      );
    });
    extInputRow.append(extInput, copyIdBtn);
    extGroup.appendChild(extInputRow);
    bindCard.appendChild(extGroup);

    const verifyBox = el('div', `verify-box ${hostReady ? 'connected' : ''}`.trim());
    verifyBox.dataset.testid = 'verify-status-box';
    const extVersion =
      typeof chrome !== 'undefined' && typeof chrome.runtime?.getManifest === 'function'
        ? chrome.runtime.getManifest()?.version
        : undefined;
    if (hostReady && dashboard?.hostInfo) {
      const info = dashboard.hostInfo;
      const versionMismatch = Boolean(
        extVersion && info.hostVersion && extVersion !== info.hostVersion,
      );
      verifyBox.append(
        el(
          'div',
          'badge-ok',
          `● 本地助手已连接 · v${info.hostVersion} (${info.os}/${info.arch})`,
        ),
        el(
          'div',
          'field-hint',
          versionMismatch
            ? `版本不一致：当前扩展为 v${extVersion}，本地助手为 v${info.hostVersion}；请同步更新本地助手后点击「重连 Host」`
            : '状态正常 · 文件读写与终端命令将使用当前电脑登录用户的权限运行',
        ),
      );
      if (info.hostExePath) {
        const pathLine = el(
          'div',
          'host-path-line',
          `当前程序（${info.usingDefaultHostDir === false ? '自定义目录' : '默认 AppData'}）：${info.hostExePath}`,
        );
        pathLine.dataset.testid = 'host-exe-path';
        verifyBox.appendChild(pathLine);
      }
    } else {
      verifyBox.append(
        el('div', 'badge-err', '○ 尚未连接到本地助手'),
        el(
          'div',
          'field-hint',
          dashboard?.hostError
            ? `连接提示：${dashboard.hostError}`
            : '操作步骤：① 双击运行电脑上的 gcb-host.exe 点击「一键下载扩展并绑定 Host」或「仅绑定 Host」（官方扩展免填 ID） → ② 点击下方「检测连接」。',
        ),
      );
      if (autoPollingActive) {
        verifyBox.appendChild(el('span', 'poll-pill', '● 正在自动检测本地助手连接…'));
      }
    }
    bindCard.appendChild(verifyBox);

    const defaultHostDirDisplay =
      dashboard?.hostInfo?.defaultHostDir || '%LOCALAPPDATA%\\GeminiCodingBridge';
    const hostDirGroup = el('div', 'field-group');
    const hostDirLabelRow = el('div', 'field-label-row');
    hostDirLabelRow.append(
      el('label', 'field-label', '本地助手程序目录（默认 AppData，也可指定自定义路径）'),
      el(
        'span',
        'field-hint',
        dashboard?.hostInfo?.usingDefaultHostDir === false ? '当前：自定义路径' : '当前：默认 AppData',
      ),
    );
    hostDirGroup.appendChild(hostDirLabelRow);

    const hostDirInputRow = el('div', 'input-row');
    const hostDirInput = el('input', 'text-input mono') as HTMLInputElement;
    hostDirInput.type = 'text';
    hostDirInput.value = form.hostDir;
    hostDirInput.placeholder = `留空默认：${defaultHostDirDisplay}`;
    hostDirInput.dataset.testid = 'input-host-dir';
    hostDirInput.disabled = hostDirBusy;
    hostDirInput.addEventListener('input', () => {
      form.hostDir = hostDirInput.value;
      dirtyPrefKeys.add('hostDir');
    });

    const pickHostDirBtn = el('button', 'btn', '浏览…');
    pickHostDirBtn.type = 'button';
    pickHostDirBtn.dataset.testid = 'btn-pick-host-dir';
    // Keep this recovery control available while the Host is disconnected.  The
    // selected directory is what lets users repair a stale/missing native-host
    // installation, so gating the picker on `hostReady` made that recovery path
    // impossible.  The RPC still reports a clear error when the native host is
    // unavailable, while a connected Host can open the native folder picker.
    pickHostDirBtn.disabled = !idValid || !controller.pickHostDir || hostDirBusy;
    if (!hostReady) {
      pickHostDirBtn.title =
        '当前未连接本地助手。请先运行 gcb-host.exe；连接恢复后可在此浏览目录。';
    }
    pickHostDirBtn.addEventListener('click', () => {
      if (!controller.pickHostDir || hostDirBusy) return;
      hostDirBusy = true;
      render();
      void (async () => {
        try {
          const picked = await controller.pickHostDir!();
          form.hostDir = picked.directory;
          dirtyPrefKeys.add('hostDir');
          applyDashboardState(picked.state);
          hostDirBusy = false;
          render();
          if (picked.hasHostExe) {
            showToast('已选择目录，点击「应用目录并重连」即可生效。', { kind: 'info' });
          } else {
            showToast(
              '所选目录中暂未找到 gcb-host.exe，请先编译或确认目录正确后再应用。',
              { kind: 'error', durationMs: 5500 },
            );
          }
        } catch (err) {
          hostDirBusy = false;
          render();
          const msg = err instanceof Error ? err.message : String(err);
          if (!/cancel/i.test(msg)) {
            showToast(
              /native messaging host|native host|host not found|host disconnected/i.test(msg)
                ? `${msg} 请先运行 gcb-host.exe 完成绑定并初始化 Host。`
                : msg,
              { kind: 'error' },
            );
          }
        }
      })();
    });
    hostDirInputRow.append(hostDirInput, pickHostDirBtn);
    hostDirGroup.appendChild(hostDirInputRow);
    hostDirGroup.appendChild(
      el(
        'div',
        'field-hint',
        `默认路径：${defaultHostDirDisplay}。留空或点「恢复默认」会切回 AppData；也可填写开发构建目录（如 host\\target\\release），切换后自动重连。请先保存草稿，确认 Flow、Dock 和后台任务均已空闲。`,
      ),
    );
    bindCard.appendChild(hostDirGroup);

    const bindBtnRow = el('div', 'btn-row');
    const pingBtn = el(
      'button',
      'btn btn-primary',
      hostReady ? '✓ 重新检测连接' : '检测连接',
    );
    pingBtn.type = 'button';
    pingBtn.dataset.testid = 'btn-verify-handshake';
    pingBtn.disabled = !idValid || hostDirBusy;
    const reconnectBtn = el('button', 'btn', '重连 Host');
    reconnectBtn.type = 'button';
    reconnectBtn.dataset.testid = 'btn-reconnect-host';
    reconnectBtn.disabled = !hostReady || hostDirBusy;
    const check = async (reconnect: boolean) => {
      try {
        const next = await controller.checkConnection(reconnect);
        applyDashboardState(next);
        if (next.hostConnected) {
          stopAutoPoll();
          setFeedback('连接成功！本地助手已准备就绪。');
        } else {
          setFeedback(
            `暂未连接成功：${next.hostError ?? '请先双击运行 gcb-host.exe 点击「一键下载扩展并绑定 Host」或「仅绑定 Host」'}`,
            true,
          );
        }
      } catch (err) {
        setFeedback(err instanceof Error ? err.message : String(err), true);
      }
    };
    pingBtn.addEventListener('click', () => void check(false));
    reconnectBtn.addEventListener('click', () => {
      if (!window.confirm('重连会断开当前 Host。请先保存草稿，确认 Flow、Dock 和后台任务均已空闲。现在重连吗？')) return;
      reconnectBtn.disabled = true;
      void check(true).finally(() => { reconnectBtn.disabled = false; });
    });

    const applyHostDirBtn = el(
      'button',
      'btn',
      hostDirBusy ? '正在切换并重连…' : '应用目录并重连',
    );
    applyHostDirBtn.type = 'button';
    applyHostDirBtn.dataset.testid = 'btn-apply-host-dir';
    applyHostDirBtn.disabled = !hostReady || !controller.setHostDir || hostDirBusy;
    applyHostDirBtn.addEventListener('click', () => {
      if (!controller.setHostDir || hostDirBusy) return;
      const requestedDir = form.hostDir.trim() || null;
      hostDirBusy = true;
      render();
      void (async () => {
        try {
          const next = await controller.setHostDir!(requestedDir);
          dirtyPrefKeys.delete('hostDir');
          hostDirInitializedFromState = false;
          applyDashboardState(next);
          hostDirBusy = false;
          render();
          if (next.hostConnected && next.hostInfo) {
            showToast(
              `已切换并重连到本地助手 v${next.hostInfo.hostVersion}（${next.hostInfo.usingDefaultHostDir === false ? '自定义路径' : '默认 AppData'}）`,
              { kind: 'success', durationMs: 4000 },
            );
          } else {
            showToast(
              `目录已写入清单，但重连失败：${next.hostError ?? '请检查路径后重试'}`,
              { kind: 'error', durationMs: 5500 },
            );
          }
        } catch (err) {
          hostDirBusy = false;
          render();
          showToast(err instanceof Error ? err.message : String(err), { kind: 'error' });
        }
      })();
    });

    const resetHostDirBtn = el('button', 'btn', '恢复默认 (AppData)');
    resetHostDirBtn.type = 'button';
    resetHostDirBtn.dataset.testid = 'btn-reset-host-dir';
    resetHostDirBtn.disabled =
      !hostReady ||
      !controller.setHostDir ||
      hostDirBusy ||
      (dashboard?.hostInfo?.usingDefaultHostDir === true && form.hostDir.trim() === '');
    resetHostDirBtn.addEventListener('click', () => {
      if (!controller.setHostDir || hostDirBusy) return;
      hostDirBusy = true;
      render();
      void (async () => {
        try {
          const next = await controller.setHostDir!(null);
          form.hostDir = '';
          dirtyPrefKeys.delete('hostDir');
          hostDirInitializedFromState = false;
          applyDashboardState(next);
          hostDirBusy = false;
          render();
          if (next.hostConnected && next.hostInfo) {
            showToast(
              `已恢复默认 AppData 目录并重连（v${next.hostInfo.hostVersion}）`,
              { kind: 'success', durationMs: 3600 },
            );
          } else {
            showToast(
              `已写回默认目录，但重连失败：${next.hostError ?? '请确认默认目录中存在 gcb-host.exe'}`,
              { kind: 'error', durationMs: 5500 },
            );
          }
        } catch (err) {
          hostDirBusy = false;
          render();
          showToast(err instanceof Error ? err.message : String(err), { kind: 'error' });
        }
      })();
    });

    bindBtnRow.append(pingBtn, reconnectBtn, applyHostDirBtn, resetHostDirBtn);
    bindCard.appendChild(bindBtnRow);
    leftCol.appendChild(bindCard);

    // =========================================================================
    // Section 2 (Left Bottom): 新对话默认带上的信息与使用习惯
    // =========================================================================
    const prefCard = el('section', 'panel-card');
    prefCard.dataset.testid = 'card-preferences';
    prefCard.appendChild(
      makeCardHeader('2', '新对话默认带上的信息与使用习惯'),
    );
    prefCard.appendChild(
      el(
        'p',
        'card-desc',
        '每次开启新对话时，扩展会自动帮 AI 准备好以下项目信息，省去你反复介绍背景的时间。你可以按需开启或关闭：',
      ),
    );

    const anatomyGrid = el('div', 'bootstrap-anatomy');
    anatomyGrid.dataset.testid = 'first-session-anatomy';

    // Fixed Core Item 1: Built-in local capabilities
    const coreProto = el('div', 'bootstrap-item locked');
    const coreProtoBody = el('div', 'bootstrap-item-body');
    coreProtoBody.append(
      el('span', 'bootstrap-item-title', '✓ 基础操作能力（默认开启）'),
      el(
        'span',
        'bootstrap-item-sub',
        '告诉 AI 它可以在授权范围内帮你搜索代码、读取文件、修改代码和运行命令。',
      ),
    );
    coreProto.appendChild(coreProtoBody);
    anatomyGrid.appendChild(coreProto);

    // Fixed Core Item 2: Privacy & secret protection
    const coreGuard = el('div', 'bootstrap-item guard');
    const coreGuardBody = el('div', 'bootstrap-item-body');
    coreGuardBody.append(
      el('span', 'bootstrap-item-title', '🛡️ 隐私与敏感文件保护（始终开启）'),
      el(
        'span',
        'bootstrap-item-sub',
        '自动屏蔽 .env 环境变量、私钥等敏感文件，隐藏输出里的密钥和 Token，也不会把你电脑的完整本地路径发给云端。',
      ),
    );
    coreGuard.appendChild(coreGuardBody);
    anatomyGrid.appendChild(coreGuard);

    // Configurable Bootstrap Toggle Helpers
    const addBootstrapToggle = (opts: {
      testId: string;
      formKey: keyof typeof form;
      patchKey: keyof SetupPreferencesPatch;
      checked: boolean;
      title: string;
      desc: string;
      onChange: (v: boolean) => void;
    }) => {
      const box = el('label', 'bootstrap-item');
      box.style.cursor = 'pointer';
      const chk = document.createElement('input');
      chk.type = 'checkbox';
      chk.checked = opts.checked;
      chk.dataset.testid = opts.testId;
      chk.addEventListener('change', () => {
        opts.onChange(chk.checked);
        autoSavePreferences(
          `已自动保存：${opts.title}（${chk.checked ? '开启' : '关闭'}）`,
          { [opts.patchKey]: chk.checked },
          [opts.formKey],
        );
      });
      const body = el('div', 'bootstrap-item-body');
      body.append(
        el('span', 'bootstrap-item-title', opts.title),
        el('span', 'bootstrap-item-sub', opts.desc),
      );
      box.append(chk, body);
      anatomyGrid.appendChild(box);
    };

    addBootstrapToggle({
      testId: 'check-bootstrap-tree',
      formKey: 'bootstrapIncludeTree',
      patchKey: 'bootstrapIncludeTree',
      checked: form.bootstrapIncludeTree,
      title: '项目结构与常用脚本',
      desc: '自动整理项目使用的编程语言、前两层目录结构和常用启动/测试脚本，AI 一上来就能快速找到相关文件。',
      onChange: (v) => {
        form.bootstrapIncludeTree = v;
      },
    });

    addBootstrapToggle({
      testId: 'check-bootstrap-git',
      formKey: 'bootstrapIncludeGitStatus',
      patchKey: 'bootstrapIncludeGitStatus',
      checked: form.bootstrapIncludeGitStatus,
      title: 'Git 当前分支与改动列表',
      desc: '自动附上当前分支名和未提交的改动文件，方便 AI 接着你正在写的内容继续处理。',
      onChange: (v) => {
        form.bootstrapIncludeGitStatus = v;
      },
    });

    addBootstrapToggle({
      testId: 'check-bootstrap-instructions',
      formKey: 'bootstrapIncludeProjectInstructions',
      patchKey: 'bootstrapIncludeProjectInstructions',
      checked: form.bootstrapIncludeProjectInstructions,
      title: '项目规范文档（AGENTS / GEMINI / CLAUDE.md）',
      desc: '如果项目根目录有这类说明文档，自动读取主要内容发给 AI，让它按你的代码风格和规范干活。',
      onChange: (v) => {
        form.bootstrapIncludeProjectInstructions = v;
      },
    });

    addBootstrapToggle({
      testId: 'check-bootstrap-global-lessons',
      formKey: 'bootstrapIncludeGlobalLessons',
      patchKey: 'bootstrapIncludeGlobalLessons',
      checked: form.bootstrapIncludeGlobalLessons,
      title: '跨项目个人经验库',
      desc: '自动读取你积累的通用排错笔记（~/.gcb/lessons/AGENTS.md），遇到老问题时少走弯路。',
      onChange: (v) => {
        form.bootstrapIncludeGlobalLessons = v;
      },
    });

    addBootstrapToggle({
      testId: 'check-bootstrap-lesson-discipline',
      formKey: 'bootstrapIncludeLessonDisciplineRule',
      patchKey: 'bootstrapIncludeLessonDisciplineRule',
      checked: form.bootstrapIncludeLessonDisciplineRule,
      title: '排错后提醒 AI 记录经验',
      desc: '每当 AI 帮你修好一个棘手报错或踩坑问题后，提醒它主动把解决办法记下来，下次自动避坑。',
      onChange: (v) => {
        form.bootstrapIncludeLessonDisciplineRule = v;
      },
    });

    addBootstrapToggle({
      testId: 'check-bootstrap-mcp',
      formKey: 'bootstrapIncludeMcpTools',
      patchKey: 'bootstrapIncludeMcpTools',
      checked: form.bootstrapIncludeMcpTools,
      title: '已启用的本地扩展工具（MCP）',
      desc: '告诉 AI 当前项目有哪些额外的本地工具可以调用（相关账号密钥只会留在你电脑本地，不会上传）。',
      onChange: (v) => {
        form.bootstrapIncludeMcpTools = v;
      },
    });

    prefCard.appendChild(anatomyGrid);

    const modeGroup = el('div', 'field-group');
    modeGroup.appendChild(el('span', 'field-label', '新对话默认操作权限'));
    const modeCards = el('div', 'mode-cards');
    for (const m of [
      { id: 'ask', title: '仅查看（Ask）', shortName: '仅查看', desc: '只搜索和阅读代码，不会修改文件或运行命令' },
      { id: 'edit', title: '修改前确认（Edit）', shortName: '修改前确认', desc: '改代码或跑命令前先展示改动，等你点同意再执行' },
      { id: 'agent', title: '自动执行（Agent · 推荐）', shortName: '自动执行', desc: '授权目录内自动改代码，允许的常用命令也会自动运行' },
    ] as const) {
      const card = el(
        'button',
        `mode-card ${form.mode === m.id ? 'active' : ''}`.trim(),
      );
      card.type = 'button';
      card.dataset.testid = `mode-option-${m.id}`;
      card.append(el('span', 'mode-name', m.title), el('span', 'mode-desc', m.desc));
      card.addEventListener('click', () => {
        form.mode = m.id;
        render();
        autoSavePreferences(`已自动保存默认操作权限：${m.shortName}`, { mode: m.id }, ['mode']);
      });
      modeCards.appendChild(card);
    }
    modeGroup.appendChild(modeCards);
    prefCard.appendChild(modeGroup);

    const wbScopeGroup = el('div', 'field-group');
    wbScopeGroup.appendChild(el('span', 'field-label', '工作台界面布局记忆方式（全屏 / 分屏 / 收起）'));
    const wbScopeCards = el('div', 'mode-cards');
    for (const s of [
      {
        id: 'per_conversation',
        title: '每个对话单独记住 (推荐)',
        desc: '不同对话各自记住展开、分屏或收起状态，互不影响',
      },
      {
        id: 'shared',
        title: '所有对话保持一致',
        desc: '改一次布局后，切换到其他对话也会跟着同步变化',
      },
    ] as const) {
      const card = el(
        'button',
        `mode-card ${form.workbenchModeScope === s.id ? 'active' : ''}`.trim(),
      );
      card.type = 'button';
      card.dataset.testid = `workbench-scope-option-${s.id}`;
      card.append(el('span', 'mode-name', s.title), el('span', 'mode-desc', s.desc));
      card.addEventListener('click', () => {
        form.workbenchModeScope = s.id;
        render();
        autoSavePreferences(
          `已自动保存布局记忆方式：${s.id === 'shared' ? '所有对话保持一致' : '每个对话单独记住'}`,
          { workbenchModeScope: s.id },
          ['workbenchModeScope'],
        );
      });
      wbScopeCards.appendChild(card);
    }
    wbScopeGroup.appendChild(wbScopeCards);
    prefCard.appendChild(wbScopeGroup);

    const minimizeButtonRow = el('label', 'check-row');
    const minimizeButtonBox = document.createElement('input');
    minimizeButtonBox.type = 'checkbox';
    minimizeButtonBox.checked = form.showInPageMinimizeButton;
    minimizeButtonBox.dataset.testid = 'check-inpage-minimize-button';
    minimizeButtonBox.addEventListener('change', () => {
      form.showInPageMinimizeButton = minimizeButtonBox.checked;
      autoSavePreferences(
        form.showInPageMinimizeButton
          ? '已自动保存：显示页内工作台最小化按钮'
          : '已自动保存：隐藏页内工作台最小化按钮（Alt+Shift+F 快捷键仍可用）',
        { showInPageMinimizeButton: form.showInPageMinimizeButton },
        ['showInPageMinimizeButton'],
      );
    });
    minimizeButtonRow.append(
      minimizeButtonBox,
      el('span', undefined, '显示页内工作台最小化按钮（隐藏按钮不会关闭最小化功能，仍可按 Alt+Shift+F）'),
    );
    prefCard.appendChild(minimizeButtonRow);

    const sidebarEmailRow = el('label', 'check-row');
    const sidebarEmailBox = document.createElement('input');
    sidebarEmailBox.type = 'checkbox';
    sidebarEmailBox.checked = form.showSidebarAccountEmail;
    sidebarEmailBox.dataset.testid = 'check-sidebar-account-email';
    sidebarEmailBox.addEventListener('change', () => {
      form.showSidebarAccountEmail = sidebarEmailBox.checked;
      autoSavePreferences(
        form.showSidebarAccountEmail
          ? '已自动保存：显示工作台左侧栏底部用户邮箱'
          : '已自动保存：隐藏工作台左侧栏底部用户邮箱（保护隐私）',
        { showSidebarAccountEmail: form.showSidebarAccountEmail },
        ['showSidebarAccountEmail'],
      );
    });
    sidebarEmailRow.append(
      sidebarEmailBox,
      el('span', undefined, '显示工作台左侧栏底部用户邮箱（默认隐藏，避免截屏或录屏泄露账号隐私）'),
    );
    prefCard.appendChild(sidebarEmailRow);

    if (COMPILE_ENABLE_FLOW) {
      const browserCtrlRow = el('label', 'check-row');
      const browserCtrlBox = document.createElement('input');
      browserCtrlBox.type = 'checkbox';
      browserCtrlBox.checked = form.browserControlEnabled;
      browserCtrlBox.dataset.testid = 'check-browser-control-enabled';
      browserCtrlBox.addEventListener('change', () => {
        form.browserControlEnabled = browserCtrlBox.checked;
        autoSavePreferences(
          form.browserControlEnabled
            ? '已自动保存：开启浏览器网页调试与操控（CDP，新对话生效）'
            : '已自动保存：关闭浏览器网页调试与操控（CDP，不影响 Google Flow）',
          { browserControlEnabled: form.browserControlEnabled },
          ['browserControlEnabled'],
        );
      });
      browserCtrlRow.append(
        browserCtrlBox,
        el(
          'span',
          undefined,
          '允许 AI 调试与操控其他网页标签页（CDP 截图/读取 DOM/点击输入；默认关闭以保护跨标签页隐私，不影响 Google Flow）',
        ),
      );
      prefCard.appendChild(browserCtrlRow);
    }

    if (form.mode === 'agent') {
      const cmdGroup = el('div', 'field-group');
      cmdGroup.append(
        el('label', 'field-label', '「自动执行」模式下免确认的常用命令（每行一条，删除、联网等高风险命令仍会弹窗确认）'),
      );
      const cmdInput = el('textarea', 'text-input mono') as HTMLTextAreaElement;
      cmdInput.rows = 2;
      cmdInput.value = form.agentAllowedCommandsText;
      cmdInput.placeholder = 'git status --short\nmvn.cmd test';
      cmdInput.dataset.testid = 'input-agent-commands';
      cmdInput.addEventListener('input', () => {
        form.agentAllowedCommandsText = cmdInput.value;
        dirtyPrefKeys.add('agentAllowedCommandsText');
        if (cmdSaveDebounceTimer !== null) {
          clearTimeout(cmdSaveDebounceTimer);
        }
        cmdSaveDebounceTimer = setTimeout(() => {
          flushAgentCommandsSave();
        }, 400);
      });
      cmdInput.addEventListener('change', () => {
        form.agentAllowedCommandsText = cmdInput.value;
        flushAgentCommandsSave();
      });
      cmdGroup.appendChild(cmdInput);
      prefCard.appendChild(cmdGroup);
    }

    const autoSendRow = el('label', 'check-row');
    const autoSendBox = document.createElement('input');
    autoSendBox.type = 'checkbox';
    autoSendBox.checked = form.autoSend;
    autoSendBox.dataset.testid = 'check-autosend';
    autoSendBox.addEventListener('change', () => {
      form.autoSend = autoSendBox.checked;
      autoSavePreferences(
        `已自动保存：${form.autoSend ? '开启' : '关闭'}自动发回执行结果`,
        { autoSend: form.autoSend },
        ['autoSend'],
      );
    });
    autoSendRow.append(
      autoSendBox,
      el('span', undefined, '自动把执行结果发回给 AI（开启后，AI 可以连续查文件、改代码、跑测试，无需每一步都手动点发送）'),
    );
    prefCard.appendChild(autoSendRow);

    const compactDomRow = el('label', 'check-row');
    const compactDomBox = document.createElement('input');
    compactDomBox.type = 'checkbox';
    compactDomBox.checked = form.compactNativePageHistory;
    compactDomBox.dataset.testid = 'check-compact-dom';
    compactDomBox.addEventListener('change', () => {
      form.compactNativePageHistory = compactDomBox.checked;
      autoSavePreferences(
        form.compactNativePageHistory
          ? '已自动保存：开启 Gemini 页面精简折叠'
          : '已自动保存：关闭折叠，保持 Gemini 原始显示',
        { compactNativePageHistory: form.compactNativePageHistory },
        ['compactNativePageHistory'],
      );
    });
    compactDomRow.append(
      compactDomBox,
      el(
        'span',
        undefined,
        '精简 Gemini 原生页面显示：自动把中间繁琐的工具记录折叠成小标签，页面更清爽（关闭则保持原样）',
      ),
    );
    prefCard.appendChild(compactDomRow);

    const largeAttachRow = el('label', 'check-row');
    const largeAttachBox = document.createElement('input');
    largeAttachBox.type = 'checkbox';
    largeAttachBox.checked = form.largePayloadAsAttachment;
    largeAttachBox.dataset.testid = 'check-large-payload-attachment';
    largeAttachBox.addEventListener('change', () => {
      form.largePayloadAsAttachment = largeAttachBox.checked;
      autoSavePreferences(
        `已自动保存：${form.largePayloadAsAttachment ? '开启' : '关闭'}超长结果改用 .txt 附件发送`,
        { largePayloadAsAttachment: form.largePayloadAsAttachment },
        ['largePayloadAsAttachment'],
      );
    });
    largeAttachRow.append(
      largeAttachBox,
      el(
        'span',
        undefined,
        '超长结果改用 .txt 文件发送：当读取的内容或日志特别长时，自动打包成文本附件上传，避免网页卡顿',
      ),
    );
    prefCard.appendChild(largeAttachRow);
    leftCol.appendChild(prefCard);

    // =========================================================================
    // Section 3 (Right Top): 授权代码文件夹
    // =========================================================================
    const verifyCard = el('section', 'panel-card');
    verifyCard.dataset.testid = 'card-live-verify';
    verifyCard.appendChild(
      makeCardHeader(
        '3',
        `授权代码文件夹 (${workspaces.length})`,
        el(
          'span',
          hasWorkspace ? 'badge-ok' : 'badge-warn',
          hasWorkspace ? `✓ 已授权 ${workspaces.length} 个文件夹` : '也可以用到时再弹窗授权',
        ),
      ),
    );
    verifyCard.appendChild(
      el(
        'p',
        'card-desc',
        '只有你授权过的文件夹，AI 才能读取或修改里面的代码。推荐直接授权存放多个项目的总目录（如 E:\\projects），之后 AI 处理里面的单个子项目时会自动限定范围；没提前添加也没关系，用到新目录时会弹窗请你确认。',
      ),
    );

    const selectedWsId =
      dashboard?.preferences.selectedWorkspaceId ?? workspaces[0]?.workspaceId ?? null;

    if (hasWorkspace) {
      const wsList = el('div', 'ws-card-list');
      for (const w of workspaces) {
        const isCurrent = w.workspaceId === selectedWsId;
        const allowSub = w.allowSubdirectoryDispatch !== false;
        const row = el('div', `ws-row ${isCurrent ? 'selected' : ''}`.trim());
        row.dataset.testid = 'setup-workspace-row';

        const main = el('div', 'ws-row-main');
        const titleLine = el('div', 'ws-row-title');
        titleLine.appendChild(el('span', undefined, w.name));
        if (isCurrent) {
          titleLine.appendChild(el('span', 'pill-tag ok', '当前默认'));
        }
        titleLine.appendChild(
          el(
            'span',
            `pill-tag ${allowSub ? 'ok' : ''}`.trim(),
            allowSub ? '子项目自动隔离 ✓' : '仅限该目录本身',
          ),
        );
        main.append(titleLine, el('span', 'ws-row-hint', w.displayHint));

        const actions = el('div', 'ws-row-actions');
        if (!isCurrent && controller.selectWorkspace) {
          const selBtn = el('button', 'btn btn-xs', '设为默认');
          selBtn.type = 'button';
          selBtn.addEventListener('click', () => {
            void controller
              .selectWorkspace!(w.workspaceId)
              .then((st) => {
                applyDashboardState(st);
                setFeedback(`已将「${w.name}」设为默认项目。`);
              })
              .catch((err) => setFeedback(err instanceof Error ? err.message : String(err), true));
          });
          actions.appendChild(selBtn);
        }

        if (controller.updateWorkspaceOptions) {
          const subBtn = el(
            'button',
            'btn btn-xs',
            allowSub ? '改为不隔离' : '开启子项目隔离',
          );
          subBtn.type = 'button';
          subBtn.dataset.testid = `btn-toggle-subdir-${w.workspaceId}`;
          subBtn.title =
            '开启后，处理该文件夹下的某个子项目时，AI 只能读写这个子项目里的文件，不会误改同级其他项目';
          subBtn.addEventListener('click', () => {
            void controller
              .updateWorkspaceOptions!(w.workspaceId, !allowSub)
              .then((st) => {
                applyDashboardState(st);
                setFeedback(
                  `已将「${w.name}」的子项目隔离设为：${!allowSub ? '开启' : '关闭'}。`,
                );
              })
              .catch((err) => setFeedback(err instanceof Error ? err.message : String(err), true));
          });
          actions.appendChild(subBtn);
        }

        if (controller.revokeWorkspace) {
          const revBtn = el('button', 'btn btn-xs btn-danger-ghost', '移除授权');
          revBtn.type = 'button';
          revBtn.dataset.testid = `btn-revoke-ws-${w.workspaceId}`;
          revBtn.addEventListener('click', () => {
            void controller
              .revokeWorkspace!(w.workspaceId)
              .then((st) => {
                applyDashboardState(st);
                setFeedback(`已移除「${w.name}」的访问授权。`);
              })
              .catch((err) => setFeedback(err instanceof Error ? err.message : String(err), true));
          });
          actions.appendChild(revBtn);
        }

        row.append(main, actions);
        wsList.appendChild(row);
      }
      verifyCard.appendChild(wsList);
    } else {
      verifyCard.appendChild(
        el(
          'div',
          'verify-box',
          hostReady
            ? '还没有授权任何文件夹：点击下方「选择代码文件夹」即可添加（推荐直接选择存放多个项目的总目录，子项目之间会自动隔离）。'
            : '请先在左侧卡片 1 完成本地助手连接，连接成功后即可在这里添加和管理代码文件夹。',
        ),
      );
    }

    const newWsSubRow = el('label', 'check-row');
    const newWsSubChk = document.createElement('input');
    newWsSubChk.type = 'checkbox';
    newWsSubChk.checked = form.newWsAllowSubdirs;
    newWsSubChk.dataset.testid = 'check-new-ws-allow-subdirs';
    newWsSubChk.addEventListener('change', () => {
      form.newWsAllowSubdirs = newWsSubChk.checked;
    });
    newWsSubRow.append(
      newWsSubChk,
      el('span', undefined, '新添加的文件夹默认开启「子项目自动隔离」（授权总目录后，AI 处理单个子项目时不会误碰其他项目）'),
    );
    verifyCard.appendChild(newWsSubRow);

    const wsBtns = el('div', 'btn-row');
    const pickWsBtn = el(
      'button',
      workspaceReady ? 'btn' : 'btn btn-primary',
      workspaceReady ? '+ 添加更多代码文件夹' : '选择代码文件夹',
    );
    pickWsBtn.type = 'button';
    pickWsBtn.dataset.testid = 'btn-setup-pick-workspace';
    pickWsBtn.disabled = !hostReady;
    pickWsBtn.addEventListener('click', () => {
      void (async () => {
        try {
          applyDashboardState(await controller.pickWorkspace(form.newWsAllowSubdirs));
          setFeedback('已成功授权该文件夹！');
        } catch (err) {
          setFeedback(err instanceof Error ? err.message : String(err), true);
        }
      })();
    });
    wsBtns.appendChild(pickWsBtn);
    verifyCard.appendChild(wsBtns);

    const gateHint = el(
      'div',
      `step-gate-hint ${workspaceReady ? 'done' : ''}`.trim(),
      workspaceReady
        ? '✓ 全部准备就绪！现在可以点击右上角打开 Gemini 开始写代码了，如需让 Cursor、Claude Code 等工具调用它，可继续看下方卡片 4。'
        : !idValid
          ? '① 扩展 ID 异常，请先在 chrome://extensions 中确认扩展已正常加载。'
          : !hostConnected
            ? '② 请双击运行电脑上的 gcb-host.exe 完成安装与绑定（官方扩展免填 ID），再点击「检测连接」。'
            : '③ 请点击上方「选择代码文件夹」，至少授权一个项目目录即可开始使用。',
    );
    gateHint.dataset.testid = 'step-gate-hint';
    verifyCard.appendChild(gateHint);
    rightCol.appendChild(verifyCard);

    // =========================================================================
    // Section 4 (Right Bottom): 让其他 AI 编程工具调用 Gemini（GCB Dock）
    // =========================================================================
    const dockCard = el('section', 'panel-card');
    dockCard.dataset.testid = 'card-dock-setup';
    dockCard.appendChild(
      makeCardHeader(
        '4',
        '让其他 AI 编程工具调用 Gemini（GCB Dock · 可选）',
        el(
          'span',
          dockConfiguredAny ? 'badge-ok' : 'badge-warn',
          dockConfiguredAny
            ? `✓ 已接入 · 使用规则${dockSt?.skillInstalled ? '已同步' : '待更新'}`
            : '可选 · 供 Antigravity / Cursor / Claude 等派发任务',
        ),
      ),
    );
    dockCard.appendChild(
      el(
        'p',
        'card-desc',
        '如果你平时还在用 Antigravity、Cursor、Codex 或 Claude Code，可以把它们连到本扩展：让它们把长代码分析、调研等任务交给后台的 Gemini 处理。任务都在后台标签页悄悄完成，不会打扰你当前正在看的网页。',
      ),
    );

    const dockEnableRow = el('label', 'check-row');
    const dockEnableChk = document.createElement('input');
    dockEnableChk.type = 'checkbox';
    dockEnableChk.checked = form.dockEnabled;
    dockEnableChk.dataset.testid = 'check-dock-enabled';
    dockEnableChk.addEventListener('change', () => {
      form.dockEnabled = dockEnableChk.checked;
      autoSavePreferences(
        `已自动保存：${form.dockEnabled ? '允许' : '禁止'}其他 AI 工具派发后台任务`,
        { dockEnabled: form.dockEnabled },
        ['dockEnabled'],
      );
    });
    dockEnableRow.append(
      dockEnableChk,
      el('span', undefined, '允许其他 AI 编程工具向本扩展派发后台任务（仅限本机安全通信）'),
    );
    dockCard.appendChild(dockEnableRow);

    const dockSafeRow = el('label', 'check-row');
    const dockSafeChk = document.createElement('input');
    dockSafeChk.type = 'checkbox';
    dockSafeChk.checked = form.dockAutoApproveSafeEdits;
    dockSafeChk.dataset.testid = 'check-dock-safe-edits';
    dockSafeChk.addEventListener('change', () => {
      form.dockAutoApproveSafeEdits = dockSafeChk.checked;
      autoSavePreferences(
        `已自动保存：${form.dockAutoApproveSafeEdits ? '开启' : '关闭'}后台任务自动同意安全修改`,
        { dockAutoApproveSafeEdits: form.dockAutoApproveSafeEdits },
        ['dockAutoApproveSafeEdits'],
      );
    });
    dockSafeRow.append(
      dockSafeChk,
      el('span', undefined, '后台派发的任务自动同意常规代码修改和常规测试（高风险命令仍会拦截）'),
    );
    dockCard.appendChild(dockSafeRow);

    const dockRuntimeRow = el('div', 'inline-kv-row');
    const platGroup = el('div', 'input-row');
    platGroup.appendChild(el('span', 'field-label', '后台默认使用:'));
    const platSeg = el('div', 'seg-bar');
    for (const p of listPlatformDescriptors().map((d) => ({
      id: d.id,
      label: d.id === 'gemini' ? d.displayName : d.shortLabel,
    }))) {
      const b = el('button', `seg-btn ${form.dockDefaultPlatform === p.id ? 'active' : ''}`.trim(), p.label);
      b.type = 'button';
      b.dataset.testid = `dock-platform-${p.id}`;
      b.addEventListener('click', () => {
        form.dockDefaultPlatform = p.id;
        render();
        autoSavePreferences(
          `已自动保存后台默认平台：${p.label}`,
          { dockDefaultPlatform: p.id },
          ['dockDefaultPlatform'],
        );
      });
      platSeg.appendChild(b);
    }
    platGroup.appendChild(platSeg);

    const slotsGroup = el('div', 'input-row');
    slotsGroup.appendChild(el('span', 'field-label', '最多同时运行几个后台标签页:'));
    const slotsInput = el('input', 'text-input mono') as HTMLInputElement;
    slotsInput.type = 'number';
    slotsInput.min = '1';
    slotsInput.max = '16';
    slotsInput.style.width = '68px';
    slotsInput.value = String(form.dockMaxConcurrentSlots);
    slotsInput.dataset.testid = 'input-dock-max-slots';
    slotsInput.addEventListener('input', () => {
      const raw = slotsInput.value.trim();
      if (!raw) return;
      const parsed = Number(raw);
      if (!Number.isFinite(parsed)) return;
      form.dockMaxConcurrentSlots = clampConcurrency(parsed);
      dirtyPrefKeys.add('dockMaxConcurrentSlots');
      if (slotsSaveDebounceTimer !== null) {
        clearTimeout(slotsSaveDebounceTimer);
      }
      slotsSaveDebounceTimer = setTimeout(() => {
        flushDockMaxSlotsSave();
      }, 400);
    });
    slotsInput.addEventListener('change', () => {
      form.dockMaxConcurrentSlots = clampConcurrency(Number(slotsInput.value));
      slotsInput.value = String(form.dockMaxConcurrentSlots);
      flushDockMaxSlotsSave();
    });
    slotsGroup.appendChild(slotsInput);

    dockRuntimeRow.append(platGroup, slotsGroup);
    dockCard.appendChild(dockRuntimeRow);

    // Target External Host Checkboxes
    const targetsGroup = el('div', 'field-group');
    targetsGroup.appendChild(
      el('span', 'field-label', '勾选你想接入的 AI 编程工具（点击下方按钮即可一键配置好，无需手动修改配置文件）'),
    );
    const targetsGrid = el('div', 'agent-targets-grid');
    for (const ag of [
      { key: 'antigravity', label: 'Antigravity', installed: dockSt?.antigravity },
      { key: 'cursor', label: 'Cursor', installed: dockSt?.cursor },
      { key: 'codex', label: 'Codex CLI', installed: dockSt?.codex },
      { key: 'claude', label: 'Claude Code', installed: dockSt?.claude },
    ] as const) {
      const chip = el('label', 'agent-target-chip');
      const left = el('span', undefined, ag.label);
      const rightWrap = el('span', 'input-row');
      if (ag.installed) {
        rightWrap.appendChild(el('span', 'pill-tag ok', '已接入'));
      }
      const chk = document.createElement('input');
      chk.type = 'checkbox';
      chk.checked = form.dockTargets[ag.key];
      chk.dataset.testid = `check-dock-target-${ag.key}`;
      chk.addEventListener('change', () => {
        form.dockTargets[ag.key] = chk.checked;
      });
      rightWrap.appendChild(chk);
      chip.append(left, rightWrap);
      targetsGrid.appendChild(chip);
    }
    targetsGroup.appendChild(targetsGrid);
    dockCard.appendChild(targetsGroup);

    // Multi-Account Chrome User Data Dir & Profile Inputs
    const chromeGroup = el('div', 'field-group');
    chromeGroup.appendChild(
      el(
        'span',
        'field-label',
        '指定专用 Chrome 账号（选填 · 仅在需要用特定浏览器账号跑后台任务时填写，留空则用默认浏览器）',
      ),
    );
    const chromeInputs = el('div', 'two-col-inputs');
    const cDirInput = el('input', 'text-input mono') as HTMLInputElement;
    cDirInput.type = 'text';
    cDirInput.placeholder = '浏览器数据目录（选填，例如 D:\\chrome-gemini-acct2，留空使用默认）';
    cDirInput.value = form.chromeUserDataDir;
    cDirInput.dataset.testid = 'input-dock-chrome-data-dir';
    cDirInput.addEventListener('input', () => {
      form.chromeUserDataDir = cDirInput.value;
    });

    const cProfInput = el('input', 'text-input mono') as HTMLInputElement;
    cProfInput.type = 'text';
    cProfInput.placeholder = '账号配置名（选填，例如 Default 或 Profile 1）';
    cProfInput.value = form.chromeProfileDirectory;
    cProfInput.dataset.testid = 'input-dock-chrome-profile';
    cProfInput.addEventListener('input', () => {
      form.chromeProfileDirectory = cProfInput.value;
    });
    chromeInputs.append(cDirInput, cProfInput);
    chromeGroup.appendChild(chromeInputs);
    dockCard.appendChild(chromeGroup);

    const dockBtnRow = el('div', 'btn-row');
    const installDockBtn = el(
      'button',
      'btn btn-primary',
      '一键配置选中的 AI 工具',
    );
    installDockBtn.type = 'button';
    installDockBtn.dataset.testid = 'btn-install-dock-agents';
    installDockBtn.disabled = !hostReady || !controller.installDockAgent;
    installDockBtn.addEventListener('click', () => {
      const selected = (['antigravity', 'cursor', 'codex', 'claude'] as const).filter(
        (k) => form.dockTargets[k],
      );
      if (selected.length === 0) {
        setFeedback('请至少勾选一个想要接入的工具（Antigravity / Cursor / Codex CLI / Claude Code）。', true);
        return;
      }
      void (async () => {
        try {
          await controller.savePreferences(buildFullPrefsPatch(false));
          applyDashboardState(
            await controller.installDockAgent!({
              target: selected.join(','),
              chromeUserDataDir: form.chromeUserDataDir.trim() || undefined,
              chromeProfileDirectory: form.chromeProfileDirectory.trim() || undefined,
            }),
          );
          setFeedback(
            `已成功为 ${selected.join('、')} 写入连接配置！`,
          );
        } catch (err) {
          setFeedback(err instanceof Error ? err.message : String(err), true);
        }
      })();
    });

    dockBtnRow.append(installDockBtn);
    dockCard.appendChild(dockBtnRow);
    rightCol.appendChild(dockCard);

    grid.append(leftCol, rightCol);
    shell.appendChild(grid);

    // =========================================================================
    // Section 5 (Full-Width Bottom): 防止浏览器后台休眠（Chrome / Edge / 独立小窗）
    // =========================================================================
    const keepAliveCard = el('section', 'panel-card keepalive-banner-card');
    keepAliveCard.dataset.testid = 'card-browser-keepalive';
    keepAliveCard.appendChild(
      makeCardHeader(
        '5',
        '防止浏览器后台休眠（避免长任务中途卡住）',
        el('span', 'badge-ok', '✓ 扩展已自动开启基础防休眠保护'),
      ),
    );
    keepAliveCard.appendChild(
      el(
        'p',
        'card-desc',
        '当你切去别的标签页、把浏览器最小化，或被其他全屏软件挡住时，浏览器为了省电可能会暂停后台网页运行，导致 AI 生成长回答时卡住、切回来才继续。花 1 分钟把下面这些网站加入浏览器白名单就能解决：',
      ),
    );

    const kaCols = el('div', 'keepalive-cols');

    // Column 1: Google Chrome
    const chromeBox = el('div', 'keepalive-box');
    const chromeHead = el('div', 'keepalive-box-head');
    chromeHead.appendChild(el('strong', 'field-label', 'Chrome 浏览器设置（约 1 分钟）'));
    const copyChromeUrlBtn = el('button', 'btn btn-xs', '复制 chrome://settings/performance');
    copyChromeUrlBtn.type = 'button';
    copyChromeUrlBtn.dataset.testid = 'btn-copy-chrome-perf-url';
    copyChromeUrlBtn.addEventListener('click', () => {
      void navigator.clipboard?.writeText('chrome://settings/performance');
      setFeedback('已复制地址，请粘贴到 Chrome 地址栏并按回车打开。');
    });
    chromeHead.appendChild(copyChromeUrlBtn);
    chromeBox.append(
      chromeHead,
      el(
        'div',
        'keepalive-step',
        '1. 打开性能设置：点击浏览器右上角「⋮ → 设置 → 性能」，或把上面复制的地址粘贴到地址栏按回车。',
      ),
      el(
        'div',
        'keepalive-step',
        `2. 添加防休眠网站：在「始终让这些网站保持活跃状态」里点「添加」，填入 ${listPlatformHostnames().join('、')}，这样切到后台也不会被暂停。`,
      ),
      el(
        'div',
        'keepalive-step',
        '3. 关闭节能模式：往下找到「节能模式」并关闭（笔记本拔掉电源时它会自动限制后台网页速度）。',
      ),
      el(
        'div',
        'keepalive-verify',
        '小测试：让 Gemini 写一段长内容，切去别的标签页等几秒再切回来，如果一直在顺畅输出就说明生效了。',
      ),
    );

    // Column 2: Microsoft Edge
    const edgeBox = el('div', 'keepalive-box');
    const edgeHead = el('div', 'keepalive-box-head');
    edgeHead.appendChild(el('strong', 'field-label', 'Edge 浏览器设置（约 1 分钟）'));
    const copyEdgeUrlBtn = el('button', 'btn btn-xs', '复制 edge://settings/system');
    copyEdgeUrlBtn.type = 'button';
    copyEdgeUrlBtn.dataset.testid = 'btn-copy-edge-perf-url';
    copyEdgeUrlBtn.addEventListener('click', () => {
      void navigator.clipboard?.writeText('edge://settings/system');
      setFeedback('已复制地址，请粘贴到 Edge 地址栏并按回车打开。');
    });
    edgeHead.appendChild(copyEdgeUrlBtn);
    edgeBox.append(
      edgeHead,
      el(
        'div',
        'keepalive-step',
        '1. 打开性能设置：点击右上角「⋯ → 设置 → 系统和性能」，或把上面复制的地址粘贴到地址栏按回车。',
      ),
      el(
        'div',
        'keepalive-step',
        `2. 取消标签页休眠：在「从不将这些网站置于睡眠状态」里点「添加」，填入 ${listPlatformHostnames().join('、')}。`,
      ),
      el(
        'div',
        'keepalive-step',
        '3. 关闭效率模式：把页面上方的「效率模式」关掉，避免后台网页被降速。',
      ),
      el(
        'div',
        'keepalive-verify',
        '点下方按钮可直接复制网址，方便粘贴进白名单：',
      ),
    );

    const domainBtnRow = el('div', 'btn-row');
    for (const desc of listPlatformDescriptors()) {
      const copyDomainBtn = el('button', 'btn btn-xs', `复制 ${desc.hostname}`);
      copyDomainBtn.type = 'button';
      copyDomainBtn.dataset.testid = `btn-copy-domain-${desc.id}`;
      copyDomainBtn.addEventListener('click', () => {
        void navigator.clipboard?.writeText(desc.hostname);
        setFeedback(`已复制网址：${desc.hostname}`);
      });
      domainBtnRow.appendChild(copyDomainBtn);
    }
    edgeBox.appendChild(domainBtnRow);

    // Column 3: Independent Non-Minimized Window Trick
    const occBox = el('div', 'keepalive-box tip');
    occBox.append(
      el('strong', 'field-label', '小技巧：用独立小窗口挂在角落防暂停'),
      el(
        'div',
        'keepalive-step',
        'Windows 和 macOS 都有省电机制：只要浏览器窗口被最小化，或者被其他全屏软件完全盖住，系统就可能暂停网页刷新。',
      ),
      el(
        'div',
        'keepalive-step',
        '跑长任务（如深度调研、大段代码修改或后台派发任务）时，建议把 Gemini 单独拉成一个小窗口，不要点最小化，留一小角露在屏幕边缘或放到副屏上。',
      ),
    );
    const popWinRow = el('div', 'btn-row');
    const popGeminiWinBtn = el('button', 'btn btn-xs btn-primary', '打开 Gemini 独立小窗口 ↗');
    popGeminiWinBtn.type = 'button';
    popGeminiWinBtn.dataset.testid = 'btn-open-compact-gemini-window';
    popGeminiWinBtn.addEventListener('click', () => {
      void (async () => {
        if (controller.openCompactGeminiWindow) {
          await controller.openCompactGeminiWindow('https://gemini.google.com/app');
        } else {
          await controller.openGeminiWeb();
        }
        setFeedback('已打开 Gemini 独立小窗口（不要点最小化，留在副屏或屏幕角落即可保持运行）。');
      })();
    });
    popWinRow.appendChild(popGeminiWinBtn);
    occBox.appendChild(popWinRow);

    kaCols.append(chromeBox, edgeBox, occBox);
    keepAliveCard.appendChild(kaCols);

    shell.appendChild(keepAliveCard);
    root.appendChild(shell);
    syncToastDom();
  }

  function applyPreferencesToForm(p: Partial<BridgePreferences>, isInitial = false): boolean {
    let changed = false;
    const setField = <K extends keyof typeof form>(key: K, val: (typeof form)[K]) => {
      if (isInitial && dirtyPrefKeys.has(key)) return;
      if (form[key] !== val) {
        form[key] = val;
        changed = true;
      }
    };
    if (p.mode) setField('mode', p.mode);
    if (p.approvalPolicy !== undefined || isInitial) {
      setField('approvalPolicy', p.approvalPolicy ?? 'smart');
    }
    if (p.workbenchModeScope !== undefined || isInitial) {
      setField('workbenchModeScope', normalizeWorkbenchModeScope(p.workbenchModeScope));
    }
    if (p.showInPageMinimizeButton !== undefined || isInitial) {
      setField('showInPageMinimizeButton', p.showInPageMinimizeButton === true);
    }
    if (p.showSidebarAccountEmail !== undefined || isInitial) {
      setField('showSidebarAccountEmail', p.showSidebarAccountEmail === true);
    }
    if (typeof p.autoSend === 'boolean') {
      setField('autoSend', p.autoSend);
    }
    if (Array.isArray(p.agentAllowedCommands)) {
      const activeEl = document.activeElement as HTMLElement | null;
      const isEditingCommands = activeEl?.dataset?.testid === 'input-agent-commands';
      if (!isEditingCommands) {
        const nextCmdText = p.agentAllowedCommands.join('\n');
        setField('agentAllowedCommandsText', nextCmdText);
        if (!isInitial || !dirtyPrefKeys.has('agentAllowedCommandsText')) {
          lastQueuedAgentCommandsText = nextCmdText;
        }
      }
    }
    if (p.compactNativePageHistory !== undefined || isInitial) {
      setField('compactNativePageHistory', p.compactNativePageHistory !== false);
    }
    if (p.largePayloadAsAttachment !== undefined || isInitial) {
      setField('largePayloadAsAttachment', p.largePayloadAsAttachment !== false);
    }
    if (p.bootstrapIncludeTree !== undefined || isInitial) {
      setField('bootstrapIncludeTree', p.bootstrapIncludeTree !== false);
    }
    if (p.bootstrapIncludeGitStatus !== undefined || isInitial) {
      setField('bootstrapIncludeGitStatus', p.bootstrapIncludeGitStatus !== false);
    }
    if (p.bootstrapIncludeProjectInstructions !== undefined || isInitial) {
      setField('bootstrapIncludeProjectInstructions', p.bootstrapIncludeProjectInstructions !== false);
    }
    if (p.bootstrapIncludeGlobalLessons !== undefined || isInitial) {
      setField('bootstrapIncludeGlobalLessons', p.bootstrapIncludeGlobalLessons !== false);
    }
    if (p.bootstrapIncludeLessonDisciplineRule !== undefined || isInitial) {
      setField('bootstrapIncludeLessonDisciplineRule', p.bootstrapIncludeLessonDisciplineRule !== false);
    }
    if (p.bootstrapIncludeMcpTools !== undefined || isInitial) {
      setField('bootstrapIncludeMcpTools', p.bootstrapIncludeMcpTools !== false);
    }
    if (p.browserControlEnabled !== undefined || isInitial) {
      setField('browserControlEnabled', p.browserControlEnabled === true);
    }
    if (p.dockEnabled !== undefined || isInitial) {
      setField('dockEnabled', p.dockEnabled !== false);
    }
    if (p.dockDefaultPlatform !== undefined || isInitial) {
      setField(
        'dockDefaultPlatform',
        normalizePlatformId(p.dockDefaultPlatform ?? DEFAULT_WEB_MODEL_PLATFORM),
      );
    }
    if (p.dockMaxConcurrentSlots !== undefined || isInitial) {
      setField('dockMaxConcurrentSlots', clampConcurrency(p.dockMaxConcurrentSlots ?? 3));
    }
    if (p.dockAutoApproveSafeEdits !== undefined || isInitial) {
      setField('dockAutoApproveSafeEdits', p.dockAutoApproveSafeEdits === true);
    }
    return changed;
  }

  function applyDashboardState(next: BridgeDashboardState): boolean {
    let formChanged = false;
    dashboard = next;
    if (next.hostConnected) {
      stopAutoPoll();
    }
    if (!prefsInitializedFromState) {
      prefsInitializedFromState = true;
      if (applyPreferencesToForm(next.preferences, true)) {
        formChanged = true;
      }
    }
    if (next.hostInfo && !dirtyPrefKeys.has('hostDir')) {
      const activeEl = document.activeElement as HTMLElement | null;
      const isEditingHostDir = activeEl?.dataset?.testid === 'input-host-dir';
      if (!isEditingHostDir) {
        const nextHostDir =
          next.hostInfo.usingDefaultHostDir === false && next.hostInfo.hostDir
            ? next.hostInfo.hostDir
            : '';
        if (!hostDirInitializedFromState || form.hostDir !== nextHostDir) {
          hostDirInitializedFromState = true;
          if (form.hostDir !== nextHostDir) {
            form.hostDir = nextHostDir;
            formChanged = true;
          }
        }
      }
    }
    if (!dockEnvInitializedFromState && next.dockAgentStatus) {
      dockEnvInitializedFromState = true;
      if (
        next.dockAgentStatus.chromeUserDataDir &&
        next.dockAgentStatus.chromeUserDataDir !== form.chromeUserDataDir
      ) {
        form.chromeUserDataDir = next.dockAgentStatus.chromeUserDataDir;
        formChanged = true;
      }
      if (
        next.dockAgentStatus.chromeProfileDirectory &&
        next.dockAgentStatus.chromeProfileDirectory !== form.chromeProfileDirectory
      ) {
        form.chromeProfileDirectory = next.dockAgentStatus.chromeProfileDirectory;
        formChanged = true;
      }
    }
    return formChanged;
  }

  render();

  return {
    hydrateInitialPreferences(initialPrefs: Partial<BridgePreferences>) {
      if (prefsInitializedFromState) return;
      prefsInitializedFromState = true;
      if (applyPreferencesToForm(initialPrefs, true)) {
        render();
      }
    },
    updateDashboard(next: BridgeDashboardState) {
      applyDashboardState(next);
      render();
    },
    syncExternalPreferences(nextPrefs: Partial<BridgePreferences>) {
      if (pendingPrefSaves > 0) return;
      prefsInitializedFromState = true;
      let workspaceSelectionChanged = false;
      if (dashboard) {
        workspaceSelectionChanged =
          nextPrefs.selectedWorkspaceId !== undefined &&
          nextPrefs.selectedWorkspaceId !== dashboard.preferences.selectedWorkspaceId;
        dashboard = {
          ...dashboard,
          preferences: {
            ...dashboard.preferences,
            ...nextPrefs,
          },
        };
      }
      if (applyPreferencesToForm(nextPrefs, false) || workspaceSelectionChanged) {
        render();
      }
    },
  };
}
