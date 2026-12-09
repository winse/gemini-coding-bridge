import { PermissionMode } from '../../src/native/client';
import { BridgeDashboardState } from '../../src/runtime-messages';
import {
  isValidChromeExtensionId,
  parseAllowedCommandSignatures,
} from '../../src/setup/generator';

export interface SetupPageController {
  detectedExtensionId: string;
  checkConnection(): Promise<BridgeDashboardState>;
  pickWorkspace(): Promise<BridgeDashboardState>;
  revokeWorkspace?(workspaceId: string): Promise<BridgeDashboardState>;
  savePreferences(patch: {
    mode: PermissionMode;
    autoSend: boolean;
    agentAllowedCommands: string[];
    selectedWorkspaceId?: string | null;
  }): Promise<BridgeDashboardState>;
  openGeminiWeb(): Promise<void>;
}

/**
 * Streamlined Setup & Connection Page (`textContent` only, zero script/command copy).
 * Native Host installation & HKCU binding are now handled natively by the Rust desktop app `gcb-setup.exe`;
 * this page focuses on one-click Extension ID copy, live Host handshake verification, workspace binding, and default preferences.
 */
export function mountSetupPageApp(root: HTMLElement, controller: SetupPageController) {
  let dashboard: BridgeDashboardState | null = null;
  let feedbackMsg: { text: string; isError?: boolean } | null = null;
  let prefsInitializedFromState = false;
  let autoPollTimer: ReturnType<typeof setInterval> | null = null;
  let autoPollingActive = false;
  let autoPollAttempts = 0;

  const form = {
    extensionId: controller.detectedExtensionId.trim(),
    mode: 'edit' as PermissionMode,
    autoSend: false,
    agentAllowedCommandsText: 'git status --short\nmvn.cmd test',
  };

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

  function setFeedback(text: string, isError = false): void {
    feedbackMsg = { text, isError };
    render();
  }

  function render(): void {
    root.replaceChildren();
    const idValid = isValidChromeExtensionId(form.extensionId);
    const hostConnected = Boolean(dashboard?.hostConnected);
    const hasWorkspace = (dashboard?.workspaces.length ?? 0) > 0;
    const hostReady = idValid && hostConnected;
    const workspaceReady = hostReady && hasWorkspace;

    const shell = el('div', 'setup-shell');

    const header = el('header', 'setup-header');
    const titleWrap = el('div', 'setup-title-wrap');
    titleWrap.append(
      el('h1', 'setup-title', 'Gemini Coding Bridge · 桌面绑定与连接管理'),
      el(
        'p',
        'setup-subtitle',
        '复制扩展固定 ID 并在本地 Rust 工具 gcb-setup.exe 中一键绑定，无需拷贝或执行任何脚本命令',
      ),
    );

    const stepsBar = el('div', 'setup-steps');
    const steps = [
      { label: '1. 复制扩展 ID', done: idValid },
      { label: '2. gcb-setup.exe 绑定握手', done: hostReady },
      { label: '3. 项目已授权', done: workspaceReady },
    ];
    for (const s of steps) {
      stepsBar.appendChild(
        el('span', `step-chip ${s.done ? 'done' : 'pending'}`, `${s.done ? '✓' : '○'} ${s.label}`),
      );
    }

    const launchGeminiBtn = el(
      'button',
      workspaceReady ? 'btn btn-primary' : 'btn',
      workspaceReady ? '保存并打开 Gemini 网页端 →' : '完成绑定与项目授权后打开 Gemini',
    );
    launchGeminiBtn.dataset.testid = 'btn-save-and-open-gemini';
    launchGeminiBtn.disabled = !workspaceReady;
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

    const bindCard = el('section', 'panel-card');
    bindCard.dataset.testid = 'card-desktop-bind';
    const bindHead = el('div', 'card-head');
    bindHead.append(
      el('h2', 'card-title', '通过 Rust 桌面工具（gcb-setup.exe）一键绑定'),
      el('span', idValid ? 'badge-ok' : 'badge-err', idValid ? '✓ 32 位合法 ID' : '扩展 ID 无效'),
    );
    bindCard.appendChild(bindHead);

    const prepList = el('div', 'prep-list');
    const p1 = el('div', 'prep-item');
    p1.append(el('span', 'prep-label', '绑定方式'), el('span', 'prep-val', 'gcb-setup.exe 图形化一键绑定'));
    const p2 = el('div', 'prep-item');
    p2.append(el('span', 'prep-label', '通信模型'), el('span', 'prep-val', 'stdio 零监听端口 ✓'));
    const p3 = el('div', 'prep-item');
    p3.append(el('span', 'prep-label', '注册表权限'), el('span', 'prep-val', 'HKCU 普通用户免提权 ✓'));
    prepList.append(p1, p2, p3);
    bindCard.appendChild(prepList);

    const extGroup = el('div', 'field-group');
    extGroup.appendChild(
      el('label', 'field-label', 'Chrome 扩展固定 ID（已同步至侧边栏「设置」面板）'),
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
          : `已复制扩展 ID：${form.extensionId}。在 gcb-setup.exe 粘贴并点击「一键绑定」后，本页将自动检测握手。`,
      );
    });
    extInputRow.append(extInput, copyIdBtn);
    extGroup.appendChild(extInputRow);
    bindCard.appendChild(extGroup);

    const stepsBox = el('div', 'verify-box');
    stepsBox.dataset.testid = 'desktop-setup-steps';
    stepsBox.append(
      el('div', 'field-label', '两步完成本地绑定（告别拷贝脚本与终端命令）'),
      el('div', 'field-hint', '① 点击上方「复制 ID」（平时也可随时在侧边栏右上角「设置」中复制）。'),
      el(
        'div',
        'field-hint',
        '② 双击运行 gcb-setup.exe（位于编译目录 host/target/release/ 或安装包目录），粘贴 ID 后点击「一键绑定并初始化」，自动完成部署、注册表写入与自检。',
      ),
    );
    if (autoPollingActive && !hostConnected) {
      stepsBox.appendChild(el('span', 'poll-pill', '● 正在自动监听本地 Host 握手…'));
    }
    bindCard.appendChild(stepsBox);
    leftCol.appendChild(bindCard);

    const prefCard = el('section', 'panel-card');
    prefCard.dataset.testid = 'card-preferences';
    prefCard.appendChild(el('h2', 'card-title', '默认安全权限与交互偏好'));

    const modeGroup = el('div', 'field-group');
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
    prefCard.appendChild(modeGroup);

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
      el('span', undefined, '启用自动回传工具结果至 Gemini（默认关闭，建议确认平台规则后再开启）'),
    );
    prefCard.appendChild(autoSendRow);

    const prefBtnRow = el('div', 'btn-row');
    const savePrefsBtn = el('button', 'btn btn-success', '保存偏好配置');
    savePrefsBtn.type = 'button';
    savePrefsBtn.dataset.testid = 'btn-save-preferences';
    savePrefsBtn.disabled = !workspaceReady;
    savePrefsBtn.addEventListener('click', () => {
      void (async () => {
        try {
          dashboard = await controller.savePreferences({
            mode: form.mode,
            autoSend: form.autoSend,
            agentAllowedCommands: parseAllowedCommandSignatures(form.agentAllowedCommandsText),
          });
          setFeedback(
            `已保存默认策略（模式：${form.mode.toUpperCase()}，自动回传：${form.autoSend ? '开启' : '关闭'}）。`,
          );
        } catch (err) {
          setFeedback(err instanceof Error ? err.message : String(err), true);
        }
      })();
    });
    prefBtnRow.appendChild(savePrefsBtn);
    prefCard.appendChild(prefBtnRow);
    leftCol.appendChild(prefCard);

    const verifyCard = el('section', 'panel-card');
    verifyCard.dataset.testid = 'card-live-verify';
    verifyCard.appendChild(el('h2', 'card-title', '本地 Host 连接与项目授权'));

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
            : '请在本地运行 gcb-setup.exe 填入左侧扩展 ID 点击「一键绑定」，再点击下方「检测 Host 握手」。',
        ),
      );
    }
    verifyCard.appendChild(verifyBox);

    const wsBox = el('div', 'field-group');
    wsBox.appendChild(
      el('span', 'field-label', `已授权本地工作区 (${dashboard?.workspaces.length ?? 0})`),
    );
    if (hasWorkspace && dashboard) {
      const wsList = el('div', 'ws-list');
      for (const w of dashboard.workspaces) {
        const tag = el('span', 'ws-tag', `✓ ${w.name} (${w.displayHint})`);
        wsList.appendChild(tag);
      }
      wsBox.appendChild(wsList);
    } else {
      wsBox.appendChild(
        el(
          'span',
          'field-hint',
          hostReady
            ? '握手已成功：点击下方「授权本地项目目录」即可绑定工作区（或直接在侧边栏「设置」面板中管理）。'
            : '完成 gcb-setup.exe 绑定并握手成功后，即可在此或侧边栏「设置」中授权本地项目。',
        ),
      );
    }
    verifyCard.appendChild(wsBox);

    const verifyBtns = el('div', 'btn-row');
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

    const pickWsBtn = el(
      'button',
      'btn',
      workspaceReady ? '+ 继续授权本地项目目录' : '2. 授权本地项目目录',
    );
    pickWsBtn.type = 'button';
    pickWsBtn.dataset.testid = 'btn-setup-pick-workspace';
    pickWsBtn.disabled = !hostReady;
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

    verifyBtns.append(pingBtn, pickWsBtn);
    verifyCard.appendChild(verifyBtns);

    const gateHint = el(
      'div',
      `step-gate-hint ${workspaceReady ? 'done' : ''}`.trim(),
      workspaceReady
        ? '✓ 全部就绪：扩展固定 ID、本地 Host 连接与项目授权均已同步到侧边栏「设置」管理面板，随时可一键管理。'
        : !idValid
          ? '① 当前扩展 ID 格式无效，请确认已通过 chrome://extensions 正确加载扩展。'
          : !hostConnected
            ? '② 请复制左侧 32 位扩展 ID，打开本地 gcb-setup.exe 粘贴并点击「一键绑定」，再检测握手。'
            : '③ 请点击「2. 授权本地项目目录」完成工作区绑定。',
    );
    gateHint.dataset.testid = 'step-gate-hint';
    verifyCard.appendChild(gateHint);

    rightCol.appendChild(verifyCard);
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
