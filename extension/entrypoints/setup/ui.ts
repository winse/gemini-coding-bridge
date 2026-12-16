import { PermissionMode } from '../../src/native/client';
import { BridgeDashboardState } from '../../src/runtime-messages';
import {
  isValidChromeExtensionId,
  parseAllowedCommandSignatures,
} from '../../src/setup/generator';
import { listPlatformDescriptors, listPlatformHostnames, subscribePlatformRegistry } from '../../src/platform/registry';
import { renderSetupPluginCard, SetupPluginActions } from '../../src/setup/plugin-card-ui';
import {
  ApprovalPolicy,
  clampConcurrency,
  normalizeWorkbenchModeScope,
  WebModelPlatform,
  WorkbenchModeScope,
} from '../../src/storage/preferences';

export interface SetupPreferencesPatch {
  mode: PermissionMode;
  approvalPolicy?: ApprovalPolicy;
  workbenchModeScope?: WorkbenchModeScope;
  autoSend: boolean;
  agentAllowedCommands: string[];
  selectedWorkspaceId?: string | null;
  compactNativePageHistory?: boolean;
  largePayloadAsAttachment?: boolean;
  bootstrapIncludeTree?: boolean;
  bootstrapIncludeGitStatus?: boolean;
  bootstrapIncludeProjectInstructions?: boolean;
  bootstrapIncludeGlobalLessons?: boolean;
  bootstrapIncludeLessonDisciplineRule?: boolean;
  bootstrapIncludeMcpTools?: boolean;
  dockEnabled?: boolean;
  dockDefaultPlatform?: WebModelPlatform;
  dockMaxConcurrentSlots?: number;
  dockAutoApproveSafeEdits?: boolean;
}

export interface SetupPageController extends SetupPluginActions {
  detectedExtensionId: string;
  checkConnection(): Promise<BridgeDashboardState>;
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
 * 1. Native Host 桌面绑定与实时握手 (32-char Extension ID + gcb-setup.exe binding)
 * 2. 第一次会话（Round 1）启动注入内容与默认安全策略 (Bootstrap anatomy + PermissionMode/Approval/AutoSend)
 * 3. 已授权本地项目目录管理 (Add / Select Default / Toggle Subdirectory Narrowing / Revoke + On-Demand Popup info)
 * 4. GCB Dock 外部 Agent 协同与多账号 Chrome 配置 (Dock runtime prefs + Multi-Account Chrome Data Dir + 1-click Agent install)
 */
export function mountSetupPageApp(root: HTMLElement, controller: SetupPageController) {
  let dashboard: BridgeDashboardState | null = null;
  let feedbackMsg: { text: string; isError?: boolean } | null = null;
  let prefsInitializedFromState = false;
  let dockEnvInitializedFromState = false;
  let autoPollTimer: ReturnType<typeof setInterval> | null = null;
  let autoPollingActive = false;
  let autoPollAttempts = 0;

  const form = {
    extensionId: controller.detectedExtensionId.trim(),
    // Round-1 First Session Bootstrap & Safety Policies
    mode: 'edit' as PermissionMode,
    approvalPolicy: 'ask' as ApprovalPolicy,
    workbenchModeScope: 'per_conversation' as WorkbenchModeScope,
    autoSend: false,
    agentAllowedCommandsText: 'git status --short\nmvn.cmd test',
    compactNativePageHistory: true,
    largePayloadAsAttachment: true,
    bootstrapIncludeTree: true,
    bootstrapIncludeGitStatus: true,
    bootstrapIncludeProjectInstructions: true,
    bootstrapIncludeGlobalLessons: true,
    bootstrapIncludeLessonDisciplineRule: true,
    bootstrapIncludeMcpTools: true,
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
          dashboard = next;
          if (next.hostConnected) {
            stopAutoPoll();
            feedbackMsg = { text: '已自动检测到本地 gcb-host 握手成功！' };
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

  function setFeedback(text: string, isError = false): void {
    feedbackMsg = { text, isError };
    render();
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
      el('h1', 'setup-title', 'Gemini Coding Bridge · 初始化、首轮会话与 Dock 协同配置台'),
      el(
        'p',
        'setup-subtitle',
        '一站式管理本地 gcb-setup.exe 绑定、授权目录作用域、第一次会话（Round 1）注入内容及外部 Agent 反向调度',
      ),
    );

    const stepsBar = el('div', 'setup-steps');
    const steps = [
      { label: '1. 复制扩展 ID', done: idValid },
      { label: '2. gcb-setup.exe 绑定握手', done: hostReady },
      { label: '3. 项目已授权', done: workspaceReady },
      {
        label: dockConfiguredAny ? '4. Dock 协同已接入' : '4. Dock 协同 (按需)',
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
      workspaceReady ? '保存全部配置并打开 Gemini →' : '完成绑定与项目授权后打开 Gemini',
    );
    launchGeminiBtn.dataset.testid = 'btn-save-and-open-gemini';
    launchGeminiBtn.disabled = !workspaceReady;
    launchGeminiBtn.addEventListener('click', () => {
      void (async () => {
        try {
          const next = await controller.savePreferences(buildFullPrefsPatch(true));
          dashboard = next;
          await controller.openGeminiWeb();
          setFeedback('全部配置已保存，正在打开 Gemini 网页端。');
        } catch (err) {
          setFeedback(err instanceof Error ? err.message : String(err), true);
        }
      })();
    });

    header.append(titleWrap, stepsBar, launchGeminiBtn);
    shell.appendChild(header);

    if (feedbackMsg) {
      const toast = el(
        'div',
        `toast-banner ${feedbackMsg.isError ? 'error' : ''}`.trim(),
        feedbackMsg.text,
      );
      toast.dataset.testid = 'setup-toast';
      shell.appendChild(toast);
    }

    const grid = el('div', 'setup-grid');
    const leftCol = el('div', 'setup-col');
    const rightCol = el('div', 'setup-col');

    // =========================================================================
    // Section 1 (Left Top): Native Host 桌面绑定与实时握手
    // =========================================================================
    const bindCard = el('section', 'panel-card');
    bindCard.dataset.testid = 'card-desktop-bind';
    bindCard.appendChild(
      makeCardHeader(
        '1',
        'Native Host 桌面绑定（gcb-setup.exe）',
        el('span', idValid ? 'badge-ok' : 'badge-err', idValid ? '✓ 32 位合法 ID' : '扩展 ID 无效'),
      ),
    );

    const prepList = el('div', 'prep-list');
    const p1 = el('div', 'prep-item');
    p1.append(el('span', 'prep-label', '桌面控制中心'), el('span', 'prep-val', 'gcb-setup.exe 图形化绑定'));
    const p2 = el('div', 'prep-item');
    p2.append(el('span', 'prep-label', '安全通道'), el('span', 'prep-val', 'stdio + 127.0.0.1 鉴权 ✓'));
    const p3 = el('div', 'prep-item');
    p3.append(el('span', 'prep-label', '离线自启动'), el('span', 'prep-val', '调用按需唤醒 Chrome ✓'));
    prepList.append(p1, p2, p3);
    bindCard.appendChild(prepList);

    const extGroup = el('div', 'field-group');
    extGroup.appendChild(
      el('label', 'field-label', '当前浏览器实例的 Chrome 扩展固定 ID（多账号不同 Data Dir 请分别绑定对应 ID）'),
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
          : `已复制扩展 ID：${form.extensionId}。打开 gcb-setup.exe 点击「一键绑定并初始化 Host」后本页会自动感知握手。`,
      );
    });
    extInputRow.append(extInput, copyIdBtn);
    extGroup.appendChild(extInputRow);
    bindCard.appendChild(extGroup);

    const verifyBox = el('div', `verify-box ${hostReady ? 'connected' : ''}`.trim());
    verifyBox.dataset.testid = 'verify-status-box';
    if (hostReady && dashboard?.hostInfo) {
      verifyBox.append(
        el(
          'div',
          'badge-ok',
          `● 本地 Host 握手成功 · v${dashboard.hostInfo.hostVersion} (${dashboard.hostInfo.os}/${dashboard.hostInfo.arch})`,
        ),
        el(
          'div',
          'field-hint',
          `协议: GCB/${dashboard.hostInfo.protocolVersion} · 单帧上限: ${Math.round(dashboard.hostInfo.maxFrameBytes / 1024)} KiB · ${dashboard.hostInfo.privilegeNotice}`,
        ),
      );
    } else {
      verifyBox.append(
        el('div', 'badge-err', '○ 尚未检测到本地 Host 响应'),
        el(
          'div',
          'field-hint',
          dashboard?.hostError
            ? `诊断信息：${dashboard.hostError}`
            : '① 复制上方 32 位 ID → ② 双击运行 gcb-setup.exe 点击「一键绑定并初始化 Host」 → ③ 点击下方「1. 检测 Host 握手」。',
        ),
      );
      if (autoPollingActive) {
        verifyBox.appendChild(el('span', 'poll-pill', '● 正在自动监听本地 Host 握手…'));
      }
    }
    bindCard.appendChild(verifyBox);

    const bindBtnRow = el('div', 'btn-row');
    const pingBtn = el(
      'button',
      'btn btn-primary',
      hostReady ? '✓ 重新检测 Host 握手' : '1. 检测 Host 握手',
    );
    pingBtn.type = 'button';
    pingBtn.dataset.testid = 'btn-verify-handshake';
    pingBtn.disabled = !idValid;
    pingBtn.addEventListener('click', () => {
      void (async () => {
        try {
          dashboard = await controller.checkConnection();
          if (dashboard.hostConnected) {
            stopAutoPoll();
            setFeedback('握手成功！本地 gcb-host 已就绪。');
          } else {
            setFeedback(
              `尚未连接：${dashboard.hostError ?? '请确认已在 gcb-setup.exe 中点击「一键绑定」'}`,
              true,
            );
          }
        } catch (err) {
          setFeedback(err instanceof Error ? err.message : String(err), true);
        }
      })();
    });
    bindBtnRow.appendChild(pingBtn);
    bindCard.appendChild(bindBtnRow);
    leftCol.appendChild(bindCard);

    // =========================================================================
    // Section 2 (Left Bottom): 第一次会话（Round 1）启动内容与默认安全策略
    // =========================================================================
    const prefCard = el('section', 'panel-card');
    prefCard.dataset.testid = 'card-preferences';
    prefCard.appendChild(
      makeCardHeader('2', '第一次会话（Round 1）启动内容与默认策略'),
    );
    prefCard.appendChild(
      el(
        'p',
        'card-desc',
        '新会话第 1 轮发给 Gemini / AI Studio 时由扩展自动组装以下上下文，省去模型盲猜目录与空转探测轮次；你可按需开关各预加载板块：',
      ),
    );

    const anatomyGrid = el('div', 'bootstrap-anatomy');
    anatomyGrid.dataset.testid = 'first-session-anatomy';

    // Fixed Core Item 1: Protocol & Tool Signatures
    const coreProto = el('div', 'bootstrap-item locked');
    const coreProtoBody = el('div', 'bootstrap-item-body');
    coreProtoBody.append(
      el('span', 'bootstrap-item-title', '✓ GCB/1 协议契约与本地工具签名（必选）'),
      el(
        'span',
        'bootstrap-item-sub',
        '注入会话 session/request/round 标识、当前模式可用工具（search / read_files / edit_files / run_command 等）及用户原始需求。',
      ),
    );
    coreProto.appendChild(coreProtoBody);
    anatomyGrid.appendChild(coreProto);

    // Fixed Core Item 2: Hard Security & Secret Redaction Boundary
    const coreGuard = el('div', 'bootstrap-item guard');
    const coreGuardBody = el('div', 'bootstrap-item-body');
    coreGuardBody.append(
      el('span', 'bootstrap-item-title', '🛡️ 敏感凭据硬隔离与防越界边界（必选）'),
      el(
        'span',
        'bootstrap-item-sub',
        '强制屏蔽 .env*、私钥 (.pem/.key/id_rsa)、.git/credentials，自动脱敏输出中的 Token/Key，且永不向云端暴露宿主机真实绝对路径前缀。',
      ),
    );
    coreGuard.appendChild(coreGuardBody);
    anatomyGrid.appendChild(coreGuard);

    // Configurable Bootstrap Toggle Helpers
    const addBootstrapToggle = (opts: {
      testId: string;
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
      checked: form.bootstrapIncludeTree,
      title: '技术栈、构建脚本与 2 层目录树快照',
      desc: '自动识别语言栈、package.json scripts / Cargo 成员与 depth≤2 目录结构，首轮即可直接精准定位源码。',
      onChange: (v) => {
        form.bootstrapIncludeTree = v;
      },
    });

    addBootstrapToggle({
      testId: 'check-bootstrap-git',
      checked: form.bootstrapIncludeGitStatus,
      title: 'Git 当前分支与未提交变更摘要',
      desc: '预加载当前分支名与 git status 变更文件列表（300ms 快速采样），方便模型衔接正在修改的上下文。',
      onChange: (v) => {
        form.bootstrapIncludeGitStatus = v;
      },
    });

    addBootstrapToggle({
      testId: 'check-bootstrap-instructions',
      checked: form.bootstrapIncludeProjectInstructions,
      title: '项目规范文档（AGENTS / GEMINI / CLAUDE.md）',
      desc: '若根目录存在规范文件且不含密钥，自动预载前 6 KiB 与章节大纲，让首轮代码风格一步到位。',
      onChange: (v) => {
        form.bootstrapIncludeProjectInstructions = v;
      },
    });

    addBootstrapToggle({
      testId: 'check-bootstrap-global-lessons',
      checked: form.bootstrapIncludeGlobalLessons,
      title: '全局经验库与熔断基线（~/.gcb/lessons/AGENTS.md）',
      desc: '独立预载跨项目通用经验库索引（≤ 4 KiB，自动脱敏），遇到同类问题直接复用已验证解法。',
      onChange: (v) => {
        form.bootstrapIncludeGlobalLessons = v;
      },
    });

    addBootstrapToggle({
      testId: 'check-bootstrap-lesson-discipline',
      checked: form.bootstrapIncludeLessonDisciplineRule,
      title: '协议提示词常驻经验沉淀规则（lesson_record / AGENTS.md）',
      desc: '在首轮 [执行纪律] 中常驻排错沉淀指引，即使 ~/.gcb/lessons/ 尚未初始化也会提醒模型在排错恢复后主动沉淀经验。',
      onChange: (v) => {
        form.bootstrapIncludeLessonDisciplineRule = v;
      },
    });

    addBootstrapToggle({
      testId: 'check-bootstrap-mcp',
      checked: form.bootstrapIncludeMcpTools,
      title: '本地 MCP Hub 已启用工具目录摘要',
      desc: '注入当前项目已信任的 local_mcp__* 工具列表与按需 Schema 查询指引（密钥仅留在本地 Host）。',
      onChange: (v) => {
        form.bootstrapIncludeMcpTools = v;
      },
    });

    prefCard.appendChild(anatomyGrid);

    const modeGroup = el('div', 'field-group');
    modeGroup.appendChild(el('span', 'field-label', '新会话默认执行权限档位'));
    const modeCards = el('div', 'mode-cards');
    for (const m of [
      { id: 'ask', title: 'Ask 只读分析', desc: '仅检索与阅读代码，禁改文件与跑命令' },
      { id: 'edit', title: 'Edit 预览审批 (推荐)', desc: '预览 Diff 并确认修改与命令' },
      { id: 'agent', title: 'Agent 自动编辑', desc: '授权目录内自动改码 + 白名单命令' },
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
      });
      modeCards.appendChild(card);
    }
    modeGroup.appendChild(modeCards);
    prefCard.appendChild(modeGroup);

    const wbScopeGroup = el('div', 'field-group');
    wbScopeGroup.appendChild(el('span', 'field-label', '页内工作台状态保存方式（全屏 / 拆分 / 最小化）'));
    const wbScopeCards = el('div', 'mode-cards');
    for (const s of [
      {
        id: 'per_conversation',
        title: '每个会话单独保存 (推荐)',
        desc: '每个会话独立记住全屏/拆分/最小化状态；全局状态仅作为新会话默认值',
      },
      {
        id: 'shared',
        title: '所有会话共用一个',
        desc: '全部会话共享同一个全局工作台状态，在一处切换后其余会话同步生效',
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
      });
      wbScopeCards.appendChild(card);
    }
    wbScopeGroup.appendChild(wbScopeCards);
    prefCard.appendChild(wbScopeGroup);

    if (form.mode === 'agent') {
      const cmdGroup = el('div', 'field-group');
      cmdGroup.append(
        el('label', 'field-label', 'Agent 模式预批准精确命令签名（每行一条，脚本及高危命令仍强制审批）'),
      );
      const cmdInput = el('textarea', 'text-input mono') as HTMLTextAreaElement;
      cmdInput.rows = 2;
      cmdInput.value = form.agentAllowedCommandsText;
      cmdInput.dataset.testid = 'input-agent-commands';
      cmdInput.addEventListener('input', () => {
        form.agentAllowedCommandsText = cmdInput.value;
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
    });
    autoSendRow.append(
      autoSendBox,
      el('span', undefined, '启用自动回传工具结果至网页模型（开启后多轮工具调用全自动闭环推进）'),
    );
    prefCard.appendChild(autoSendRow);

    const compactDomRow = el('label', 'check-row');
    const compactDomBox = document.createElement('input');
    compactDomBox.type = 'checkbox';
    compactDomBox.checked = form.compactNativePageHistory;
    compactDomBox.dataset.testid = 'check-compact-dom';
    compactDomBox.addEventListener('change', () => {
      form.compactNativePageHistory = compactDomBox.checked;
    });
    compactDomRow.append(
      compactDomBox,
      el('span', undefined, '长会话轻量化：自动折叠原生网页历史 GCB 协议块，超 16 KiB 工具输出优先走 .txt 附件传输'),
    );
    compactDomBox.addEventListener('change', () => {
      form.largePayloadAsAttachment = compactDomBox.checked;
    });
    prefCard.appendChild(compactDomRow);

    const prefBtnRow = el('div', 'btn-row');
    const savePrefsBtn = el('button', 'btn btn-success', '保存首轮会话与偏好配置');
    savePrefsBtn.type = 'button';
    savePrefsBtn.dataset.testid = 'btn-save-preferences';
    savePrefsBtn.disabled = !workspaceReady;
    savePrefsBtn.addEventListener('click', () => {
      void (async () => {
        try {
          dashboard = await controller.savePreferences(buildFullPrefsPatch(false));
          setFeedback(
            `已保存首轮注入与默认策略（模式：${form.mode.toUpperCase()}，自动回传：${form.autoSend ? '开启' : '关闭'}）。`,
          );
        } catch (err) {
          setFeedback(err instanceof Error ? err.message : String(err), true);
        }
      })();
    });
    prefBtnRow.appendChild(savePrefsBtn);
    prefCard.appendChild(prefBtnRow);
    leftCol.appendChild(prefCard);

    // =========================================================================
    // Section 3 (Right Top): 授权项目目录管理
    // =========================================================================
    const verifyCard = el('section', 'panel-card');
    verifyCard.dataset.testid = 'card-live-verify';
    verifyCard.appendChild(
      makeCardHeader(
        '3',
        `本地 Host 连接与项目授权目录管理 (${workspaces.length})`,
        el(
          'span',
          hasWorkspace ? 'badge-ok' : 'badge-warn',
          hasWorkspace ? `✓ 已授权 ${workspaces.length} 个目录` : '支持使用时按需弹窗授权',
        ),
      ),
    );
    verifyCard.appendChild(
      el(
        'p',
        'card-desc',
        '你可在此预先授权常用工程目录或顶层父目录（如 E:\\winsegit）；即使未提前添加，外部 Agent 首次访问新目录时也会自动弹出系统原生确认框一键加入。',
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
          titleLine.appendChild(el('span', 'pill-tag ok', '默认工作区'));
        }
        titleLine.appendChild(
          el(
            'span',
            `pill-tag ${allowSub ? 'ok' : ''}`.trim(),
            allowSub ? '子目录自动收窄 ✓' : '仅精确根目录',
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
                dashboard = st;
                setFeedback(`已将「${w.name}」设为默认工作区。`);
              })
              .catch((err) => setFeedback(err instanceof Error ? err.message : String(err), true));
          });
          actions.appendChild(selBtn);
        }

        if (controller.updateWorkspaceOptions) {
          const subBtn = el(
            'button',
            'btn btn-xs',
            allowSub ? '改为仅根目录' : '开启子目录收窄',
          );
          subBtn.type = 'button';
          subBtn.dataset.testid = `btn-toggle-subdir-${w.workspaceId}`;
          subBtn.title =
            '开启后，外部 Agent 向该目录下的子项目派活时会自动将读写范围严格收窄锁定到对应子文件夹';
          subBtn.addEventListener('click', () => {
            void controller
              .updateWorkspaceOptions!(w.workspaceId, !allowSub)
              .then((st) => {
                dashboard = st;
                setFeedback(
                  `已更新「${w.name}」子目录收窄派发策略为：${!allowSub ? '开启' : '关闭'}。`,
                );
              })
              .catch((err) => setFeedback(err instanceof Error ? err.message : String(err), true));
          });
          actions.appendChild(subBtn);
        }

        if (controller.revokeWorkspace) {
          const revBtn = el('button', 'btn btn-xs btn-danger-ghost', '撤销');
          revBtn.type = 'button';
          revBtn.dataset.testid = `btn-revoke-ws-${w.workspaceId}`;
          revBtn.addEventListener('click', () => {
            void controller
              .revokeWorkspace!(w.workspaceId)
              .then((st) => {
                dashboard = st;
                setFeedback(`已撤销目录「${w.name}」的访问授权。`);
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
            ? '当前暂无预授权目录：点击下方「2. 授权本地项目目录」即可弹窗选择文件夹（推荐直接授权顶层代码父目录，子项目将自动隔离）。'
            : '请先在左侧卡片 1 完成 gcb-setup.exe 绑定并检测握手成功，即可在此添加和管理授权目录。',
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
      el('span', undefined, '新添加目录默认开启「子目录自动收窄隔离」（授权父目录后，子仓库任务互不越界）'),
    );
    verifyCard.appendChild(newWsSubRow);

    const wsBtns = el('div', 'btn-row');
    const pickWsBtn = el(
      'button',
      workspaceReady ? 'btn' : 'btn btn-primary',
      workspaceReady ? '+ 添加更多授权项目目录' : '2. 授权本地项目目录',
    );
    pickWsBtn.type = 'button';
    pickWsBtn.dataset.testid = 'btn-setup-pick-workspace';
    pickWsBtn.disabled = !hostReady;
    pickWsBtn.addEventListener('click', () => {
      void (async () => {
        try {
          dashboard = await controller.pickWorkspace(form.newWsAllowSubdirs);
          setFeedback('项目目录授权成功！');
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
        ? '✓ 核心链路已全部就绪：现在可直接打开 Gemini / AI Studio 写代码，或在下方卡片 4 一键接入外部 IDE / CLI Agent。'
        : !idValid
          ? '① 当前扩展 ID 格式无效，请确认已通过 chrome://extensions 正确加载扩展。'
          : !hostConnected
            ? '② 请复制左侧 32 位扩展 ID，打开本地 gcb-setup.exe 粘贴并点击「一键绑定」，再点击「1. 检测 Host 握手」。'
            : '③ 请点击「2. 授权本地项目目录」绑定首个工作区，以解锁偏好保存与网页端跳转。',
    );
    gateHint.dataset.testid = 'step-gate-hint';
    verifyCard.appendChild(gateHint);
    rightCol.appendChild(verifyCard);

    // =========================================================================
    // Section 4 (Right Bottom): GCB Dock 外部 Agent 协同与多账号 Chrome 配置
    // =========================================================================
    const dockCard = el('section', 'panel-card');
    dockCard.dataset.testid = 'card-dock-setup';
    dockCard.appendChild(
      makeCardHeader(
        '4',
        'GCB Dock 外部 Agent 协同与多账号配置',
        el(
          'span',
          dockConfiguredAny ? 'badge-ok' : 'badge-warn',
          dockConfiguredAny
            ? `✓ 防套娃 Skill ${dockSt?.skillInstalled ? '已投放' : '待更新'}`
            : '可选 · 供 Cursor / Codex / Claude 反向派活',
        ),
      ),
    );
    dockCard.appendChild(
      el(
        'p',
        'card-desc',
        '将浏览器后台标签页池封装为标准 MCP 服务（gcb_dispatch / gcb_followup / gcb_status / gcb_cancel），离线自动拉起 Chrome，绝不抢占你正在聊天的前台页面。',
      ),
    );

    const dockEnableRow = el('label', 'check-row');
    const dockEnableChk = document.createElement('input');
    dockEnableChk.type = 'checkbox';
    dockEnableChk.checked = form.dockEnabled;
    dockEnableChk.dataset.testid = 'check-dock-enabled';
    dockEnableChk.addEventListener('change', () => {
      form.dockEnabled = dockEnableChk.checked;
    });
    dockEnableRow.append(
      dockEnableChk,
      el('span', undefined, '启用 GCB Dock 外部 Agent 反向调度监听（本地 127.0.0.1 Bearer Token 鉴权）'),
    );
    dockCard.appendChild(dockEnableRow);

    const dockSafeRow = el('label', 'check-row');
    const dockSafeChk = document.createElement('input');
    dockSafeChk.type = 'checkbox';
    dockSafeChk.checked = form.dockAutoApproveSafeEdits;
    dockSafeChk.dataset.testid = 'check-dock-safe-edits';
    dockSafeChk.addEventListener('change', () => {
      form.dockAutoApproveSafeEdits = dockSafeChk.checked;
    });
    dockSafeRow.append(
      dockSafeChk,
      el('span', undefined, '外部派发会话在隔离工作区内自动放行常规代码编辑与无风险测试命令（高危命令仍拦截）'),
    );
    dockCard.appendChild(dockSafeRow);

    const dockRuntimeRow = el('div', 'inline-kv-row');
    const platGroup = el('div', 'input-row');
    platGroup.appendChild(el('span', 'field-label', '默认后台平台:'));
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
      });
      platSeg.appendChild(b);
    }
    platGroup.appendChild(platSeg);

    const slotsGroup = el('div', 'input-row');
    slotsGroup.appendChild(el('span', 'field-label', '最大并发后台标签页:'));
    const slotsInput = el('input', 'text-input mono') as HTMLInputElement;
    slotsInput.type = 'number';
    slotsInput.min = '1';
    slotsInput.max = '16';
    slotsInput.style.width = '68px';
    slotsInput.value = String(form.dockMaxConcurrentSlots);
    slotsInput.dataset.testid = 'input-dock-max-slots';
    slotsInput.addEventListener('change', () => {
      form.dockMaxConcurrentSlots = clampConcurrency(Number(slotsInput.value));
      slotsInput.value = String(form.dockMaxConcurrentSlots);
    });
    slotsGroup.appendChild(slotsInput);

    dockRuntimeRow.append(platGroup, slotsGroup);
    dockCard.appendChild(dockRuntimeRow);

    // Target External Host Checkboxes
    const targetsGroup = el('div', 'field-group');
    targetsGroup.appendChild(
      el('span', 'field-label', '一键写入 MCP 配置与防套娃 Skill (~/.agents/skills/gcb-dock/SKILL.md) 的目标宿主'),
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
        rightWrap.appendChild(el('span', 'pill-tag ok', '已配'));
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
        '多账号 / 独立 Chrome 实例自动唤醒参数（选填 · 写入宿主 MCP env，离线调用时自动按该目录拉起浏览器）',
      ),
    );
    const chromeInputs = el('div', 'two-col-inputs');
    const cDirInput = el('input', 'text-input mono') as HTMLInputElement;
    cDirInput.type = 'text';
    cDirInput.placeholder = 'Chrome User Data Dir（例 D:\\chrome-gemini-acct2，留空用默认）';
    cDirInput.value = form.chromeUserDataDir;
    cDirInput.dataset.testid = 'input-dock-chrome-data-dir';
    cDirInput.addEventListener('input', () => {
      form.chromeUserDataDir = cDirInput.value;
    });

    const cProfInput = el('input', 'text-input mono') as HTMLInputElement;
    cProfInput.type = 'text';
    cProfInput.placeholder = 'Profile 子目录（例 Default 或 Profile 1）';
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
      '一键写入外部 Agent Dock 配置',
    );
    installDockBtn.type = 'button';
    installDockBtn.dataset.testid = 'btn-install-dock-agents';
    installDockBtn.disabled = !hostReady || !controller.installDockAgent;
    installDockBtn.addEventListener('click', () => {
      const selected = (['antigravity', 'cursor', 'codex', 'claude'] as const).filter(
        (k) => form.dockTargets[k],
      );
      if (selected.length === 0) {
        setFeedback('请至少勾选一个外部宿主 Agent（Antigravity / Cursor / Codex / Claude Code）。', true);
        return;
      }
      void (async () => {
        try {
          await controller.savePreferences(buildFullPrefsPatch(false));
          dashboard = await controller.installDockAgent!({
            target: selected.join(','),
            chromeUserDataDir: form.chromeUserDataDir.trim() || undefined,
            chromeProfileDirectory: form.chromeProfileDirectory.trim() || undefined,
          });
          setFeedback(
            `已成功将 gcb-dock MCP 配置与防套娃 Skill 写入：${selected.join(', ')}！`,
          );
        } catch (err) {
          setFeedback(err instanceof Error ? err.message : String(err), true);
        }
      })();
    });

    const saveDockPrefsBtn = el('button', 'btn', '仅保存 Dock 运行参数');
    saveDockPrefsBtn.type = 'button';
    saveDockPrefsBtn.dataset.testid = 'btn-save-dock-prefs';
    saveDockPrefsBtn.disabled = !hostReady;
    saveDockPrefsBtn.addEventListener('click', () => {
      void (async () => {
        try {
          dashboard = await controller.savePreferences(buildFullPrefsPatch(false));
          setFeedback('已保存 GCB Dock 后台运行策略与并发槽位配置。');
        } catch (err) {
          setFeedback(err instanceof Error ? err.message : String(err), true);
        }
      })();
    });

    dockBtnRow.append(installDockBtn, saveDockPrefsBtn);
    dockCard.appendChild(dockBtnRow);
    rightCol.appendChild(dockCard);
    rightCol.appendChild(
      renderSetupPluginCard({
        hostReady,
        dashboard,
        controller,
        onDashboardUpdated(next) {
          dashboard = next;
          render();
        },
        setFeedback,
      }),
    );

    grid.append(leftCol, rightCol);
    shell.appendChild(grid);

    // =========================================================================
    // Section 5 (Full-Width Bottom): 浏览器后台常驻与防休眠节流优化（Chrome / Edge / 独立小窗）
    // =========================================================================
    const keepAliveCard = el('section', 'panel-card keepalive-banner-card');
    keepAliveCard.dataset.testid = 'card-browser-keepalive';
    keepAliveCard.appendChild(
      makeCardHeader(
        '5',
        '浏览器后台常驻与防休眠节流设置（防止后台长任务断流 / 卡住）',
        el('span', 'badge-ok', '✓ 扩展已自动开启 autoDiscardable=false 与离线防节流启动参数'),
      ),
    );
    keepAliveCard.appendChild(
      el(
        'p',
        'card-desc',
        '当你切换标签页、最小化窗口或被全屏软件遮挡时，浏览器的后台标签页节流（Background Tab Throttling）与系统窗口遮挡检测可能冻结网页 JS 和流式渲染，导致长任务暂停或切回才刷新。按下方 3 分钟完成一次浏览器性能白名单设置即可彻底解除限制：',
      ),
    );

    const kaCols = el('div', 'keepalive-cols');

    // Column 1: Google Chrome
    const chromeBox = el('div', 'keepalive-box');
    const chromeHead = el('div', 'keepalive-box-head');
    chromeHead.appendChild(el('strong', 'field-label', '方法一：Google Chrome 浏览器（约 3 分钟）'));
    const copyChromeUrlBtn = el('button', 'btn btn-xs', '复制 chrome://settings/performance');
    copyChromeUrlBtn.type = 'button';
    copyChromeUrlBtn.dataset.testid = 'btn-copy-chrome-perf-url';
    copyChromeUrlBtn.addEventListener('click', () => {
      void navigator.clipboard?.writeText('chrome://settings/performance');
      setFeedback('已复制 chrome://settings/performance，请粘贴到浏览器地址栏并回车打开。');
    });
    chromeHead.appendChild(copyChromeUrlBtn);
    chromeBox.append(
      chromeHead,
      el(
        'div',
        'keepalive-step',
        '1. 打开性能设置：右上角「⋮ → 设置 → 性能」，或复制上方地址粘贴到地址栏回车（确认看到常规 / 内存 / 电源区块）。',
      ),
      el(
        'div',
        'keepalive-step',
        `2. 加入常驻活跃白名单：在「常规 → 始终让这些网站保持活跃状态」点击添加，手动输入 ${listPlatformHostnames().join('、')}（浏览器不再回收内存）。`,
      ),
      el(
        'div',
        'keepalive-step',
        '3. 关闭节能模式：滚至「电源」区块关闭「节能模式（Energy Saver）」（尤其笔记本未插电时会强行限频后台 CPU）。',
      ),
      el(
        'div',
        'keepalive-verify',
        '验证：让 Gemini 生成长回答并切到其他标签页等待数秒再切回，回答已顺畅生成完毕无中断。',
      ),
    );

    // Column 2: Microsoft Edge
    const edgeBox = el('div', 'keepalive-box');
    const edgeHead = el('div', 'keepalive-box-head');
    edgeHead.appendChild(el('strong', 'field-label', '方法二：Microsoft Edge 浏览器（约 3 分钟）'));
    const copyEdgeUrlBtn = el('button', 'btn btn-xs', '复制 edge://settings/system');
    copyEdgeUrlBtn.type = 'button';
    copyEdgeUrlBtn.dataset.testid = 'btn-copy-edge-perf-url';
    copyEdgeUrlBtn.addEventListener('click', () => {
      void navigator.clipboard?.writeText('edge://settings/system');
      setFeedback('已复制 edge://settings/system，请粘贴到 Edge 地址栏并回车打开。');
    });
    edgeHead.appendChild(copyEdgeUrlBtn);
    edgeBox.append(
      edgeHead,
      el(
        'div',
        'keepalive-step',
        '1. 进入系统与性能：右上角「⋯ → 设置 → 系统和性能 → 优化性能」，或复制上方地址粘贴到地址栏回车。',
      ),
      el(
        'div',
        'keepalive-step',
        `2. 排除睡眠标签页：在「睡眠标签页 → 从不将这些网站置于睡眠状态」点击添加 ${listPlatformHostnames().join('、')}（后台图标不再变灰）。`,
      ),
      el(
        'div',
        'keepalive-step',
        '3. 关闭效率模式：将页面上方「效率模式（Efficiency Mode）」关闭（右上角绿色叶子图标消失，解除后台脚本计时器限制）。',
      ),
      el(
        'div',
        'keepalive-verify',
        '快捷复制白名单域名：点击下方按钮可一键复制域名直接粘贴进白名单输入框。',
      ),
    );

    const domainBtnRow = el('div', 'btn-row');
    for (const desc of listPlatformDescriptors()) {
      const copyDomainBtn = el('button', 'btn btn-xs', `复制 ${desc.hostname}`);
      copyDomainBtn.type = 'button';
      copyDomainBtn.dataset.testid = `btn-copy-domain-${desc.id}`;
      copyDomainBtn.addEventListener('click', () => {
        void navigator.clipboard?.writeText(desc.hostname);
        setFeedback(`已复制域名：${desc.hostname}`);
      });
      domainBtnRow.appendChild(copyDomainBtn);
    }
    edgeBox.appendChild(domainBtnRow);

    // Column 3: Independent Non-Minimized Window Trick (Anti Window-Occlusion)
    const occBox = el('div', 'keepalive-box tip');
    occBox.append(
      el('strong', 'field-label', '实用技巧：独立小窗口防系统遮挡（Window Occlusion）'),
      el(
        'div',
        'keepalive-step',
        'Windows 与 macOS 具有系统级「窗口遮挡检测」：若将浏览器最小化，或用另一个全屏窗口完全盖住它，操作系统仍可能暂停后台网页渲染。',
      ),
      el(
        'div',
        'keepalive-step',
        '执行 Deep Research、长代码生成或 GCB Dock 后台任务时，建议将 Gemini 单独拉成独立小窗口，不要点最小化，在屏幕角落露出一小角或放在副屏上；通过 gcb-host 自动拉起的实例也已默认注入防遮挡参数。',
      ),
    );
    const popWinRow = el('div', 'btn-row');
    const popGeminiWinBtn = el('button', 'btn btn-xs btn-primary', '一键弹出 Gemini 独立常驻小窗 ↗');
    popGeminiWinBtn.type = 'button';
    popGeminiWinBtn.dataset.testid = 'btn-open-compact-gemini-window';
    popGeminiWinBtn.addEventListener('click', () => {
      void (async () => {
        if (controller.openCompactGeminiWindow) {
          await controller.openCompactGeminiWindow('https://gemini.google.com/app');
        } else {
          await controller.openGeminiWeb();
        }
        setFeedback('已打开 Gemini 独立常驻窗口（请勿最小化，留在副屏或桌面角落露出即可防遮挡休眠）。');
      })();
    });
    popWinRow.appendChild(popGeminiWinBtn);
    occBox.appendChild(popWinRow);

    kaCols.append(chromeBox, edgeBox, occBox);
    keepAliveCard.appendChild(kaCols);

    shell.appendChild(keepAliveCard);
    root.appendChild(shell);
  }

  render();

  return {
    updateDashboard(next: BridgeDashboardState) {
      dashboard = next;
      if (next.hostConnected) {
        stopAutoPoll();
      }
      if (!prefsInitializedFromState) {
        prefsInitializedFromState = true;
        const p = next.preferences;
        form.mode = p.mode;
        form.approvalPolicy = p.approvalPolicy ?? 'ask';
        form.workbenchModeScope = normalizeWorkbenchModeScope(p.workbenchModeScope);
        form.autoSend = p.autoSend;
        if (p.agentAllowedCommands.length > 0) {
          form.agentAllowedCommandsText = p.agentAllowedCommands.join('\n');
        }
        form.compactNativePageHistory = p.compactNativePageHistory !== false;
        form.largePayloadAsAttachment = p.largePayloadAsAttachment !== false;
        form.bootstrapIncludeTree = p.bootstrapIncludeTree !== false;
        form.bootstrapIncludeGitStatus = p.bootstrapIncludeGitStatus !== false;
        form.bootstrapIncludeProjectInstructions = p.bootstrapIncludeProjectInstructions !== false;
        form.bootstrapIncludeGlobalLessons = p.bootstrapIncludeGlobalLessons !== false;
        form.bootstrapIncludeLessonDisciplineRule = p.bootstrapIncludeLessonDisciplineRule !== false;
        form.bootstrapIncludeMcpTools = p.bootstrapIncludeMcpTools !== false;
        form.dockEnabled = p.dockEnabled !== false;
        form.dockDefaultPlatform = p.dockDefaultPlatform ?? 'gemini';
        form.dockMaxConcurrentSlots = p.dockMaxConcurrentSlots ?? 3;
        form.dockAutoApproveSafeEdits = p.dockAutoApproveSafeEdits === true;
      }
      if (!dockEnvInitializedFromState && next.dockAgentStatus) {
        dockEnvInitializedFromState = true;
        if (next.dockAgentStatus.chromeUserDataDir) {
          form.chromeUserDataDir = next.dockAgentStatus.chromeUserDataDir;
        }
        if (next.dockAgentStatus.chromeProfileDirectory) {
          form.chromeProfileDirectory = next.dockAgentStatus.chromeProfileDirectory;
        }
      }
      render();
    },
  };
}
