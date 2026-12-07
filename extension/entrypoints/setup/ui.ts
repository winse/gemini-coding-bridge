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
  let activeScriptTab: 'ps1' | 'cli' | 'manifest' = 'ps1';
  let feedbackMsg: { text: string; isError?: boolean } | null = null;
  let prefsInitializedFromState = false;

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
    const hostConnected = Boolean(dashboard?.hostConnected);
    const workspaceReady = (dashboard?.workspaces.length ?? 0) > 0;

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
      { label: '2. 参数已填妥', done: validation.valid },
      { label: '3. Host 已握手', done: hostConnected },
      { label: '4. 项目已授权', done: workspaceReady },
    ];
    for (const s of steps) {
      const chip = el('span', `step-chip ${s.done ? 'done' : 'pending'}`, `${s.done ? '✓' : '○'} ${s.label}`);
      stepsBar.appendChild(chip);
    }

    const launchGeminiBtn = el(
      'button',
      hostConnected && workspaceReady ? 'btn btn-primary' : 'btn',
      '保存并打开 Gemini 网页端 →',
    );
    launchGeminiBtn.dataset.testid = 'btn-save-and-open-gemini';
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

    // RIGHT CARD 1: Generated One-Shot Registration Script & Manifest Preview
    const scriptCard = el('section', 'panel-card');
    scriptCard.dataset.testid = 'card-generated-script';
    const scriptHead = el('div', 'card-head');
    scriptHead.appendChild(el('h2', 'card-title', '第一步：执行自动生成的注册脚本'));

    const tabBar = el('div', 'tab-bar');
    for (const t of [
      { id: 'ps1', label: 'PowerShell 脚本' },
      { id: 'cli', label: 'CLI 单行命令' },
      { id: 'manifest', label: '清单 JSON' },
    ] as const) {
      const tb = el('button', `tab-btn ${activeScriptTab === t.id ? 'active' : ''}`.trim(), t.label);
      tb.type = 'button';
      tb.dataset.testid = `tab-${t.id}`;
      tb.addEventListener('click', () => {
        activeScriptTab = t.id;
        render();
      });
      tabBar.appendChild(tb);
    }
    scriptHead.appendChild(tabBar);
    scriptCard.appendChild(scriptHead);

    const codeBox = el('pre', 'code-box');
    codeBox.dataset.testid = 'generated-code-box';

    function computeCurrentCodeText(): string {
      if (activeScriptTab === 'ps1') return buildPowerShellSetupScript(form);
      if (activeScriptTab === 'cli') return buildDirectHostCliCommand(form);
      return buildManifestPreviewJson(form);
    }
    codeBox.textContent = computeCurrentCodeText();
    scriptCard.appendChild(codeBox);

    function updateDynamicCodePreview(): void {
      codeBox.textContent = computeCurrentCodeText();
    }

    const scriptActions = el('div', 'btn-row');
    const copyScriptBtn = el('button', 'btn btn-primary', '复制当前初始化指令');
    copyScriptBtn.dataset.testid = 'btn-copy-script';
    copyScriptBtn.disabled = !validation.valid;
    copyScriptBtn.addEventListener('click', () => {
      const txt = computeCurrentCodeText();
      void navigator.clipboard?.writeText(txt);
      setFeedback('已复制初始化注册指令！在 Windows PowerShell 中粘贴回车即可一步完成注册。');
    });

    const downloadPs1Btn = el('button', 'btn', '下载 gcb-init-setup.ps1');
    downloadPs1Btn.dataset.testid = 'btn-download-ps1';
    downloadPs1Btn.disabled = !validation.valid;
    downloadPs1Btn.addEventListener('click', () => {
      downloadPowerShellScript(buildPowerShellSetupScript(form));
      setFeedback('已下载专属初始化脚本 gcb-init-setup.ps1。');
    });

    scriptActions.append(copyScriptBtn, downloadPs1Btn);
    scriptCard.appendChild(scriptActions);
    rightCol.appendChild(scriptCard);

    // RIGHT CARD 2: Live Handshake Verification & Workspace Binding
    const verifyCard = el('section', 'panel-card');
    verifyCard.dataset.testid = 'card-live-verify';
    verifyCard.appendChild(el('h2', 'card-title', '第二步：同页检测握手与绑定项目'));

    const verifyBox = el('div', `verify-box ${hostConnected ? 'connected' : ''}`.trim());
    verifyBox.dataset.testid = 'verify-status-box';
    if (hostConnected && dashboard?.hostInfo) {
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
    } else {
      verifyBox.append(
        el('div', 'badge-err', '○ 尚未检测到本地 Host 响应'),
        el(
          'div',
          'field-hint',
          dashboard?.hostError
            ? `最近诊断信息：${dashboard.hostError}`
            : '请先在 PowerShell 运行上方生成的初始化指令（或双击 installer\\windows\\Launch-Setup.cmd），随后点击下方「检测 Host 握手」。',
        ),
      );
    }
    verifyCard.appendChild(verifyBox);

    // Authorized Workspaces display
    const wsBox = el('div', 'field-group');
    wsBox.appendChild(
      el('span', 'field-label', `已授权本地工作区 (${dashboard?.workspaces.length ?? 0})`),
    );
    if (workspaceReady && dashboard) {
      const wsList = el('div', 'ws-list');
      for (const w of dashboard.workspaces) {
        wsList.appendChild(el('span', 'ws-tag', `✓ ${w.name} (${w.displayHint})`));
      }
      wsBox.appendChild(wsList);
    } else {
      wsBox.appendChild(
        el('span', 'field-hint', '握手成功后可点击「弹窗选择本地项目目录」完成工作区绑定。'),
      );
    }
    verifyCard.appendChild(wsBox);

    const verifyBtns = el('div', 'btn-row');
    const pingBtn = el('button', 'btn btn-primary', '1. 检测 Host 握手');
    pingBtn.dataset.testid = 'btn-verify-handshake';
    pingBtn.addEventListener('click', () => {
      void (async () => {
        try {
          dashboard = await controller.checkConnection();
          if (dashboard.hostConnected) {
            setFeedback('握手成功！本地 gcb-host 已就绪。');
          } else {
            setFeedback(`尚未连接：${dashboard.hostError ?? '请确认已执行注册指令'}`, true);
          }
        } catch (err) {
          setFeedback(err instanceof Error ? err.message : String(err), true);
        }
      })();
    });

    const pickWsBtn = el('button', 'btn', '2. 弹窗选择本地项目目录');
    pickWsBtn.dataset.testid = 'btn-setup-pick-workspace';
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

    const savePrefsBtn = el('button', 'btn btn-success', '3. 仅保存偏好配置');
    savePrefsBtn.dataset.testid = 'btn-save-preferences';
    savePrefsBtn.disabled = !validation.consentValid;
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
    rightCol.appendChild(verifyCard);

    grid.append(leftCol, rightCol);
    shell.appendChild(grid);
    root.appendChild(shell);
  }

  render();

  return {
    updateDashboard(next: BridgeDashboardState) {
      dashboard = next;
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
