import { PermissionMode } from '../../src/native/client';
import { BridgeDashboardState } from '../../src/runtime-messages';
import {
  buildDirectHostCliCommand,
  buildManifestPreviewJson,
  buildPowerShellSetupScript,
  DEFAULT_WINDOWS_EXE_PATH,
  DEFAULT_WINDOWS_INSTALL_DIR,
  DEV_BUILD_EXE_PATH,
  parseAllowedCommandSignatures,
  SetupFormModel,
  validateSetupForm,
} from '../../src/setup/generator';

export type SetupScriptTabId = 'ps1' | 'cli' | 'manifest';

/**
 * Tab metadata for the generated-registration panel.
 * Each tab owns its own copy label / usage hint, and only the PowerShell tab exposes the `.ps1` download,
 * so the visible actions always match what the code box actually contains.
 */
const SCRIPT_TABS: ReadonlyArray<{
  id: SetupScriptTabId;
  label: string;
  copyLabel: string;
  copiedToast: string;
  usageHint: string;
}> = [
  {
    id: 'ps1',
    label: 'PowerShell 脚本',
    copyLabel: '复制 PowerShell 脚本',
    copiedToast: '已复制 PowerShell 初始化脚本！在 Windows PowerShell 中粘贴回车即可一步完成注册。',
    usageHint: '推荐方式：在 Windows PowerShell 中粘贴执行，自动完成 复制 gcb-host.exe → 注册 → 自检。',
  },
  {
    id: 'cli',
    label: 'CLI 单行命令',
    copyLabel: '复制 CLI 单行命令',
    copiedToast: '已复制 CLI 单行命令！在 PowerShell / CMD 中粘贴回车即可注册（需 exe 已在目标路径）。',
    usageHint: '适用于 exe 已就位的场景：在 PowerShell / CMD 中粘贴这一行执行；不包含复制与自检步骤。',
  },
  {
    id: 'manifest',
    label: '清单 JSON',
    copyLabel: '复制清单 JSON',
    copiedToast: '已复制清单 JSON（仅供核对，无需手动创建）。',
    usageHint: '仅供核对：注册脚本会自动写入该清单与 HKCU 注册表项，无需手动创建或粘贴。',
  },
];

export interface SetupPageController {
  detectedExtensionId: string;
  checkConnection(): Promise<BridgeDashboardState>;
  pickWorkspace(): Promise<BridgeDashboardState>;
  savePreferences(patch: {
    mode: PermissionMode;
    autoSend: boolean;
    agentAllowedCommands: string[];
    selectedWorkspaceId?: string | null;
  }): Promise<BridgeDashboardState>;
  openGeminiWeb(): Promise<void>;
}

/**
 * Pure native DOM renderer (`textContent` only) for the Single-Page Setup & Registration Wizard.
 * Consolidates all preparation checks, configuration inputs, script generation, and live Host handshake into one screen.
 */
export function mountSetupPageApp(root: HTMLElement, controller: SetupPageController) {
  let dashboard: BridgeDashboardState | null = null;
  let activeScriptTab: SetupScriptTabId = 'ps1';
  let scriptDetailsExpanded = false;
  let feedbackMsg: { text: string; isError?: boolean } | null = null;
  let prefsInitializedFromState = false;
  let autoPollTimer: ReturnType<typeof setInterval> | null = null;
  let autoPollingActive = false;
  let autoPollAttempts = 0;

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
      if (!root.isConnected || dashboard?.hostConnected || autoPollAttempts >= 24) {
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
            feedbackMsg = { text: '已自动检测到本地 Host 握手成功！' };
            render();
          }
        })
        .catch(() => undefined);
    }, 2500);
  }

  const form: SetupFormModel = {
    extensionId: controller.detectedExtensionId,
    hostExeSourcePath: DEFAULT_WINDOWS_EXE_PATH,
    installDir: DEFAULT_WINDOWS_INSTALL_DIR,
    initialWorkspacePath: '',
    mode: 'edit',
    autoSend: false,
    agentAllowedCommandsText: 'git status --short\nmvn.cmd test',
    cloudConsent: true,
  };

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

  function setFeedback(text: string, isError = false): void {
    feedbackMsg = { text, isError };
    render();
  }

  function downloadPowerShellScript(scriptContent: string): void {
    const blob = new Blob(['\uFEFF' + scriptContent], {
      type: 'text/plain;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'gcb-init-setup.ps1';
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  function render(): void {
    root.replaceChildren();
    const validation = validateSetupForm(form);
    // Progressive readiness: every later step requires all earlier steps to be satisfied.
    const paramsReady = validation.valid;
    const hostConnected = Boolean(dashboard?.hostConnected);
    const hasWorkspace = (dashboard?.workspaces.length ?? 0) > 0;
    const hostReady = paramsReady && hostConnected;
    const workspaceReady = hostReady && hasWorkspace;
    const activeTabMeta = SCRIPT_TABS.find((t) => t.id === activeScriptTab) ?? SCRIPT_TABS[0]!;

    const shell = el('div', 'setup-shell');

    // 1. Header with 4-step readiness pills
    const header = el('header', 'setup-header');
    const titleWrap = el('div', 'setup-title-wrap');
    titleWrap.append(
      el('h1', 'setup-title', 'Gemini Coding Bridge · 一站式初始化配置台'),
      el('p', 'setup-subtitle', '在一页内完成环境核对、Native Host 注册参数填写、脚本生成与实时握手验证'),
    );

    const stepsBar = el('div', 'setup-steps');
    const steps = [
      { label: '1. 扩展已就绪', done: true },
      { label: '2. 参数已填妥', done: paramsReady },
      { label: '3. Host 已握手', done: hostReady },
      { label: '4. 项目已授权', done: workspaceReady },
    ];
    for (const s of steps) {
      const chip = el('span', `step-chip ${s.done ? 'done' : 'pending'}`, `${s.done ? '✓' : '○'} ${s.label}`);
      stepsBar.appendChild(chip);
    }

    const launchGeminiBtn = el(
      'button',
      workspaceReady ? 'btn btn-primary' : 'btn',
      workspaceReady ? '保存并打开 Gemini 网页端 →' : '保存并打开 Gemini 网页端（完成前 4 步后解锁）',
    );
    launchGeminiBtn.dataset.testid = 'btn-save-and-open-gemini';
    launchGeminiBtn.disabled = !workspaceReady;
    launchGeminiBtn.title = workspaceReady
      ? '保存当前偏好并打开 Gemini 网页端'
      : '需依次完成：参数填妥 → Host 握手 → 项目授权';
    launchGeminiBtn.addEventListener('click', () => {
      void (async () => {
        try {
          const next = await controller.savePreferences({
            mode: form.mode,
            autoSend: form.autoSend,
            agentAllowedCommands: parseAllowedCommandSignatures(form.agentAllowedCommandsText),
            selectedWorkspaceId:
              dashboard?.preferences.selectedWorkspaceId ??
              dashboard?.workspaces[0]?.workspaceId ??
              null,
          });
          dashboard = next;
          await controller.openGeminiWeb();
          setFeedback('偏好设置已保存，正在打开 Gemini 网页端。');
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

    // LEFT CARD 1: Preparation Snapshot + Unified Configuration Form
    const formCard = el('section', 'panel-card');
    formCard.dataset.testid = 'card-setup-form';
    const formHead = el('div', 'card-head');
    formHead.append(
      el('h2', 'card-title', '准备工作与初始化参数填写'),
      el(
        'span',
        validation.valid ? 'badge-ok' : 'badge-err',
        validation.valid ? '✓ 参数校验通过' : '请补全必填项',
      ),
    );
    formCard.appendChild(formHead);

    if (!validation.valid) {
      const errBox = el('div', 'error-list');
      errBox.dataset.testid = 'form-error-list';
      for (const msg of validation.errors) {
        errBox.appendChild(el('div', 'error-item', `• ${msg}`));
      }
      formCard.appendChild(errBox);
    }

    // Compact 3-column preparation status bar
    const prepList = el('div', 'prep-list');
    const p1 = el('div', 'prep-item');
    p1.append(el('span', 'prep-label', '浏览器内核'), el('span', 'prep-val', 'Chrome MV3 (≥116) ✓'));
    const p2 = el('div', 'prep-item');
    p2.append(el('span', 'prep-label', '通信模型'), el('span', 'prep-val', 'stdio 零监听端口 ✓'));
    const p3 = el('div', 'prep-item');
    p3.append(el('span', 'prep-label', '注册表权限'), el('span', 'prep-val', 'HKCU 普通用户免提权 ✓'));
    prepList.append(p1, p2, p3);
    formCard.appendChild(prepList);

    // Field 1: Extension ID
    const extGroup = el('div', 'field-group');
    const extLabelRow = el('div', 'field-label-row');
    extLabelRow.append(
      el('label', 'field-label', '1. Chrome 扩展固定 ID（已自动识别当前运行 ID）'),
      el(
        'span',
        validation.extensionIdValid ? 'badge-ok' : 'badge-err',
        validation.extensionIdValid ? '✓ 32 位合法 ID' : '需 32 位小写字母 a–p',
      ),
    );
    const extInputRow = el('div', 'input-row');
    const extInput = el('input', 'text-input mono') as HTMLInputElement;
    extInput.type = 'text';
    extInput.value = form.extensionId;
    extInput.maxLength = 32;
    extInput.dataset.testid = 'input-extension-id';
    extInput.addEventListener('input', () => {
      form.extensionId = extInput.value.trim();
      updateDynamicCodePreview();
    });
    extInput.addEventListener('blur', () => render());

    const copyIdBtn = el('button', 'btn btn-sm', '复制 ID');
    copyIdBtn.addEventListener('click', () => {
      void navigator.clipboard?.writeText(form.extensionId);
      setFeedback(`已复制扩展 ID：${form.extensionId}`);
    });
    extInputRow.append(extInput, copyIdBtn);
    extGroup.append(extLabelRow, extInputRow);
    formCard.appendChild(extGroup);

    // Field 2: Host EXE Path + Quick Presets
    const exeGroup = el('div', 'field-group');
    const exeLabelRow = el('div', 'field-label-row');
    exeLabelRow.append(
      el('label', 'field-label', '2. 本地 gcb-host.exe 所在路径'),
      el('span', 'field-hint', '若在仓库根目录执行，可一键切为编译产物路径'),
    );
    const exeInputRow = el('div', 'input-row');
    const exeInput = el('input', 'text-input mono') as HTMLInputElement;
    exeInput.type = 'text';
    exeInput.value = form.hostExeSourcePath;
    exeInput.dataset.testid = 'input-host-exe';
    exeInput.addEventListener('input', () => {
      form.hostExeSourcePath = exeInput.value;
      updateDynamicCodePreview();
    });

    const presetReleaseBtn = el('button', 'btn btn-sm', '用编译目录');
    presetReleaseBtn.dataset.testid = 'btn-preset-dev-exe';
    presetReleaseBtn.addEventListener('click', () => {
      form.hostExeSourcePath = DEV_BUILD_EXE_PATH;
      render();
    });

    const presetAppDataBtn = el('button', 'btn btn-sm', '用默认安装目录');
    presetAppDataBtn.addEventListener('click', () => {
      form.hostExeSourcePath = DEFAULT_WINDOWS_EXE_PATH;
      render();
    });

    exeInputRow.append(exeInput, presetReleaseBtn, presetAppDataBtn);
    exeGroup.append(exeLabelRow, exeInputRow);
    formCard.appendChild(exeGroup);

    // Field 3: Optional Initial Project Directory (registered in one shot!)
    const wsGroup = el('div', 'field-group');
    const wsLabelRow = el('div', 'field-label-row');
    wsLabelRow.append(
      el('label', 'field-label', '3. 初始授权本地项目路径（选填，随注册一步完成授权）'),
      el('span', 'field-hint', '也可留空，握手后在右侧弹窗选择'),
    );
    const wsInput = el('input', 'text-input mono') as HTMLInputElement;
    wsInput.type = 'text';
    wsInput.placeholder = '例如：D:\\workspace\\my-java-app';
    wsInput.value = form.initialWorkspacePath;
    wsInput.dataset.testid = 'input-initial-workspace';
    wsInput.addEventListener('input', () => {
      form.initialWorkspacePath = wsInput.value;
      updateDynamicCodePreview();
    });
    wsGroup.append(wsLabelRow, wsInput);
    formCard.appendChild(wsGroup);

    // Field 4: Default Permission Mode
    const modeGroup = el('div', 'field-group');
    modeGroup.appendChild(el('label', 'field-label', '4. 默认安全权限模式（Host 最终强制执行）'));
    const modeCards = el('div', 'mode-cards');
    for (const m of [
      { id: 'ask', title: 'Ask 只读', desc: '仅允许搜索与读取代码' },
      { id: 'edit', title: 'Edit 预览审批 (推荐)', desc: '预览 Diff 并逐批确认命令' },
      { id: 'agent', title: 'Agent 自动编辑', desc: '项目内自动改码 + 白名单命令' },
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
    formCard.appendChild(modeGroup);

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
      formCard.appendChild(cmdGroup);
    }

    // Field 5: Checkboxes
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
      el('span', undefined, '启用自动回传工具结果至 Gemini（默认关闭，建议确认平台规则后再开启）'),
    );
    formCard.appendChild(autoSendRow);

    const consentRow = el('label', 'check-row');
    const consentBox = document.createElement('input');
    consentBox.type = 'checkbox';
    consentBox.checked = form.cloudConsent;
    consentBox.dataset.testid = 'check-cloud-consent';
    consentBox.addEventListener('change', () => {
      form.cloudConsent = consentBox.checked;
      render();
    });
    consentRow.append(
      consentBox,
      el(
        'span',
        undefined,
        '我已知悉：授权项目的读取内容与命令摘要将随网页会话发往云端 Gemini；本地命令以当前系统用户权限运行。',
      ),
    );
    formCard.appendChild(consentRow);

    leftCol.appendChild(formCard);

    // RIGHT CARD 1 (Simplified): First-time One-Click Registration (auto-collapses once Host is connected)
    const scriptCard = el('section', 'panel-card');
    scriptCard.dataset.testid = 'card-generated-script';

    const codeBox = el('pre', 'code-box');
    codeBox.dataset.testid = 'generated-code-box';

    function computeCurrentCodeText(): string {
      if (activeScriptTab === 'ps1') return buildPowerShellSetupScript(form);
      if (activeScriptTab === 'cli') return buildDirectHostCliCommand(form);
      return buildManifestPreviewJson(form);
    }
    codeBox.textContent = computeCurrentCodeText();

    function updateDynamicCodePreview(): void {
      codeBox.textContent = computeCurrentCodeText();
    }

    const tabBar = el('div', 'tab-bar');
    for (const t of SCRIPT_TABS) {
      const tb = el('button', `tab-btn ${activeScriptTab === t.id ? 'active' : ''}`.trim(), t.label);
      tb.type = 'button';
      tb.dataset.testid = `tab-${t.id}`;
      tb.addEventListener('click', () => {
        activeScriptTab = t.id;
        scriptDetailsExpanded = true;
        render();
      });
      tabBar.appendChild(tb);
    }

    const usageHint = el('div', 'field-hint', activeTabMeta.usageHint);
    usageHint.dataset.testid = 'script-usage-hint';

    const scriptActions = el('div', 'btn-row');
    const copyScriptBtn = el('button', 'btn btn-primary', activeTabMeta.copyLabel);
    copyScriptBtn.type = 'button';
    copyScriptBtn.dataset.testid = 'btn-copy-script';
    copyScriptBtn.disabled = !paramsReady;
    copyScriptBtn.title = paramsReady ? activeTabMeta.usageHint : '请先补全左侧必填参数';
    copyScriptBtn.addEventListener('click', () => {
      const txt = computeCurrentCodeText();
      void navigator.clipboard?.writeText(txt);
      if (!hostConnected) startAutoPoll();
      setFeedback(
        hostConnected
          ? activeTabMeta.copiedToast
          : `${activeTabMeta.copiedToast} 本页已开始自动检测 Host 握手。`,
      );
    });
    scriptActions.appendChild(copyScriptBtn);

    // The `.ps1` download only makes sense for the PowerShell tab — hide it on CLI / manifest tabs.
    if (activeScriptTab === 'ps1') {
      const downloadPs1Btn = el('button', 'btn', '下载 gcb-init-setup.ps1');
      downloadPs1Btn.type = 'button';
      downloadPs1Btn.dataset.testid = 'btn-download-ps1';
      downloadPs1Btn.disabled = !paramsReady;
      downloadPs1Btn.title = paramsReady
        ? '下载脚本文件，双击或右键「使用 PowerShell 运行」'
        : '请先补全左侧必填参数';
      downloadPs1Btn.addEventListener('click', () => {
        downloadPowerShellScript(buildPowerShellSetupScript(form));
        if (!hostConnected) startAutoPoll();
        setFeedback('已下载 gcb-init-setup.ps1，运行后本页将自动检测 Host 握手。');
      });
      scriptActions.appendChild(downloadPs1Btn);
    }

    if (autoPollingActive && !hostConnected) {
      scriptActions.appendChild(el('span', 'poll-pill', '● 正在自动监听 Host 握手…'));
    }

    const details = document.createElement('details');
    details.className = 'script-details';
    details.dataset.testid = 'script-details';
    details.open = scriptDetailsExpanded;
    details.addEventListener('toggle', () => {
      scriptDetailsExpanded = details.open;
    });

    const summary = document.createElement('summary');
    summary.className = 'script-summary';
    summary.textContent = hostReady
      ? '✓ 本地 Host 已注册就绪（无需再执行脚本） · 点击展开查看或重新注册'
      : '查看 / 切换注册脚本详情（PowerShell · CLI · 清单 JSON） ▾';
    const detailsBody = el('div', 'script-details-body');
    detailsBody.append(tabBar, codeBox, usageHint);
    if (hostReady) {
      detailsBody.appendChild(scriptActions);
    }
    details.append(summary, detailsBody);

    if (hostReady) {
      scriptCard.appendChild(details);
    } else {
      const scriptHead = el('div', 'card-head');
      scriptHead.append(
        el('h2', 'card-title', '首次连接：一键注册本地 Host'),
        el('span', 'field-hint', '仅首次需要，完成后自动折叠'),
      );
      scriptCard.append(
        scriptHead,
        el(
          'div',
          'field-hint',
          '受 Chrome 安全沙箱限制，扩展无法静默写入系统注册表。点击下方按钮复制后在 PowerShell 粘贴回车即可，页面将自动检测握手。',
        ),
        scriptActions,
        details,
      );
    }

    // RIGHT CARD 2: Live Handshake Verification & Workspace Binding
    const verifyCard = el('section', 'panel-card');
    verifyCard.dataset.testid = 'card-live-verify';
    verifyCard.appendChild(
      el('h2', 'card-title', hostReady ? '本地 Host 连接与项目授权' : '握手状态与项目授权'),
    );

    const verifyBox = el(
      'div',
      `verify-box ${hostReady ? 'connected' : hostConnected ? 'warn' : ''}`.trim(),
    );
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
          `协议版本: GCB/${dashboard.hostInfo.protocolVersion} · 单帧上限: ${Math.round(dashboard.hostInfo.maxFrameBytes / 1024)} KiB · ${dashboard.hostInfo.privilegeNotice}`,
        ),
      );
    } else if (hostConnected && !paramsReady) {
      verifyBox.append(
        el('div', 'badge-warn', '◐ 本地 Host 已响应，但左侧参数尚未通过校验'),
        el(
          'div',
          'field-hint',
          '当前注册的 Host 可能使用了旧参数：请先在左侧补全必填项，再继续后续步骤。',
        ),
      );
    } else {
      verifyBox.append(
        el('div', 'badge-err', '○ 尚未检测到本地 Host 响应'),
        el(
          'div',
          'field-hint',
          dashboard?.hostError
            ? `最近诊断信息：${dashboard.hostError}`
            : '请先点击上方按钮复制并在 PowerShell 执行注册（执行后将自动检测，也可手动点击下方「1. 检测 Host 握手」）。',
        ),
      );
    }
    verifyCard.appendChild(verifyBox);

    // Authorized Workspaces display
    const wsBox = el('div', 'field-group');
    wsBox.appendChild(
      el('span', 'field-label', `已授权本地工作区 (${dashboard?.workspaces.length ?? 0})`),
    );
    if (hasWorkspace && dashboard) {
      const wsList = el('div', 'ws-list');
      for (const w of dashboard.workspaces) {
        wsList.appendChild(el('span', 'ws-tag', `✓ ${w.name} (${w.displayHint})`));
      }
      wsBox.appendChild(wsList);
    } else {
      wsBox.appendChild(
        el(
          'span',
          'field-hint',
          hostReady
            ? '握手已成功：请点击「2. 弹窗选择本地项目目录」完成工作区绑定。'
            : '握手成功后可点击「2. 弹窗选择本地项目目录」完成工作区绑定。',
        ),
      );
    }
    verifyCard.appendChild(wsBox);

    const verifyBtns = el('div', 'btn-row');
    const pingBtn = el(
      'button',
      'btn btn-primary',
      hostReady ? '✓ 1. Host 握手已确认' : '1. 检测 Host 握手',
    );
    pingBtn.type = 'button';
    pingBtn.dataset.testid = 'btn-verify-handshake';
    pingBtn.disabled = !paramsReady;
    pingBtn.title = paramsReady
      ? '检测本地 Native Host 是否已注册并正常响应'
      : '前置未完成：请先在左侧补全必填参数';
    pingBtn.addEventListener('click', () => {
      void (async () => {
        try {
          dashboard = await controller.checkConnection();
          if (dashboard.hostConnected) {
            stopAutoPoll();
            setFeedback('握手成功！本地 gcb-host 已就绪。');
          } else {
            setFeedback(`尚未连接：${dashboard.hostError ?? '请确认已执行注册指令'}`, true);
          }
        } catch (err) {
          setFeedback(err instanceof Error ? err.message : String(err), true);
        }
      })();
    });

    const pickWsBtn = el(
      'button',
      'btn',
      workspaceReady ? '✓ 2. 项目目录已授权' : '2. 弹窗选择本地项目目录',
    );
    pickWsBtn.type = 'button';
    pickWsBtn.dataset.testid = 'btn-setup-pick-workspace';
    pickWsBtn.disabled = !hostReady;
    pickWsBtn.title = hostReady
      ? '弹出系统目录选择框，授权一个本地项目目录'
      : '前置未完成：请先完成「1. 检测 Host 握手」';
    pickWsBtn.addEventListener('click', () => {
      void (async () => {
        try {
          dashboard = await controller.pickWorkspace();
          setFeedback('项目目录授权成功！');
        } catch (err) {
          setFeedback(err instanceof Error ? err.message : String(err), true);
        }
      })();
    });

    const savePrefsBtn = el(
      'button',
      'btn btn-success',
      workspaceReady ? '3. 保存偏好配置' : '3. 仅保存偏好配置',
    );
    savePrefsBtn.type = 'button';
    savePrefsBtn.dataset.testid = 'btn-save-preferences';
    savePrefsBtn.disabled = !workspaceReady;
    savePrefsBtn.title = workspaceReady
      ? '保存默认权限模式、自动回传与白名单命令'
      : '前置未完成：请先完成「2. 弹窗选择本地项目目录」';
    savePrefsBtn.addEventListener('click', () => {
      void (async () => {
        try {
          dashboard = await controller.savePreferences({
            mode: form.mode,
            autoSend: form.autoSend,
            agentAllowedCommands: parseAllowedCommandSignatures(form.agentAllowedCommandsText),
          });
          setFeedback(`已保存默认策略（模式：${form.mode.toUpperCase()}，自动回传：${form.autoSend ? '开启' : '关闭'}）。`);
        } catch (err) {
          setFeedback(err instanceof Error ? err.message : String(err), true);
        }
      })();
    });

    verifyBtns.append(pingBtn, pickWsBtn, savePrefsBtn);
    verifyCard.appendChild(verifyBtns);

    // Explicit "what is blocking the next step" explainer — keeps the progressive chain self-explanatory.
    const gateHint = el(
      'div',
      `step-gate-hint ${workspaceReady ? 'done' : ''}`.trim(),
      workspaceReady
        ? '✓ 全部前置步骤已完成：可保存偏好配置，或点击右上角「保存并打开 Gemini 网页端」。'
        : !paramsReady
          ? '① 当前卡在「参数填妥」：请先在左侧补全扩展 ID / Host 路径并勾选云端知悉，后续按钮才会解锁。'
          : !hostConnected
            ? '② 当前卡在「Host 握手」：请先执行上方注册指令，再点击「1. 检测 Host 握手」。'
            : '③ 当前卡在「项目授权」：请点击「2. 弹窗选择本地项目目录」完成授权。',
    );
    gateHint.dataset.testid = 'step-gate-hint';
    verifyCard.appendChild(gateHint);

    // When Host is already connected, put Verification & Workspace Binding FIRST and tuck script below!
    if (hostReady) {
      rightCol.append(verifyCard, scriptCard);
    } else {
      rightCol.append(scriptCard, verifyCard);
    }

    grid.append(leftCol, rightCol);
    shell.appendChild(grid);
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
        form.mode = next.preferences.mode;
        form.autoSend = next.preferences.autoSend;
        if (next.preferences.agentAllowedCommands.length > 0) {
          form.agentAllowedCommandsText = next.preferences.agentAllowedCommands.join('\n');
        }
      }
      render();
    },
  };
}
