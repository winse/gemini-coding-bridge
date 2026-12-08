import { formatDurationMs } from '../../src/activity/model';
import { buildApprovalCardModel } from '../../src/approval/policy-view';
import { deriveTurnFeedback, formatElapsedDuration } from '../../src/sidepanel/feedback-model';
import { PermissionMode } from '../../src/native/client';
import { BridgeDashboardState } from '../../src/runtime-messages';
import { TaskCheckpoint } from '../../src/storage/indexeddb';

export interface SidePanelActions {
  openSetupPage?(): Promise<void>;
  openActivityPage?(): Promise<void>;
  openWorkbenchPage?(): Promise<void>;
  checkConnection(): Promise<void>;
  pickWorkspace(): Promise<void>;
  selectWorkspace(workspaceId: string): Promise<void>;
  revokeWorkspace(workspaceId: string): Promise<void>;
  updatePreferences(patch: { mode?: PermissionMode; autoSend?: boolean }): Promise<void>;
  startTask(userTask: string): Promise<void>;
  confirmSend(opts?: { enableAutoSend?: boolean }): Promise<void>;
  sendProtocolReminder(): Promise<void>;
  decideApproval(decision: 'allow_once' | 'reject'): Promise<void>;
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
  let exportedJsonText: string | null = null;
  let elapsedTimerHandle: ReturnType<typeof setInterval> | null = null;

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
    root.replaceChildren();
    const shell = el('div', 'gcb-shell');

    const topbar = el('header', 'gcb-topbar');
    topbar.appendChild(el('h1', 'gcb-brand', 'Gemini Coding Bridge'));
    const topActions = el('div', 'gcb-topbar-actions');

    if (actions.openWorkbenchPage) {
      const wbBtn = el('button', 'gcb-btn gcb-btn-primary', '主工作台');
      wbBtn.dataset.testid = 'btn-open-workbench';
      wbBtn.title = '在当前 Gemini / AI Studio 页面内直接打开主工作台（Alt+Shift+G）';
      wbBtn.addEventListener('click', () => {
        void runAction(() => actions.openWorkbenchPage!());
      });
      topActions.appendChild(wbBtn);
    }

    if (actions.openSetupPage) {
      const setupBtn = el('button', 'gcb-btn gcb-btn-ghost', '初始化向导');
      setupBtn.dataset.testid = 'btn-open-setup';
      setupBtn.addEventListener('click', () => {
        void runAction(() => actions.openSetupPage!());
      });
      topActions.appendChild(setupBtn);
    }

    const switchWsBtn = el('button', 'gcb-btn gcb-btn-ghost', '切换项目');
    switchWsBtn.dataset.testid = 'btn-switch-project';
    switchWsBtn.addEventListener('click', () => {
      showWorkspacePicker = !showWorkspacePicker;
      render();
    });

    const settingsBtn = el('button', 'gcb-btn gcb-btn-ghost', '设置');
    settingsBtn.dataset.testid = 'btn-settings';
    settingsBtn.addEventListener('click', () => {
      showSettings = !showSettings;
      render();
    });

    topActions.append(switchWsBtn, settingsBtn);
    topbar.appendChild(topActions);
    shell.appendChild(topbar);

    if (!state) {
      shell.appendChild(el('div', 'gcb-card', '正在连接扩展后台...'));
      root.appendChild(shell);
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
      if (!state.hostConnected && actions.openSetupPage) {
        const openWizBtn = el('button', 'gcb-btn gcb-btn-primary', '打开一站式初始化注册页');
        openWizBtn.style.marginTop = '6px';
        openWizBtn.dataset.testid = 'btn-banner-open-setup';
        openWizBtn.addEventListener('click', () => {
          void runAction(() => actions.openSetupPage!());
        });
        banner.appendChild(openWizBtn);
      }
      shell.appendChild(banner);
    }

    if (showSettings) {
      const settingsCard = el('section', 'gcb-card');
      settingsCard.dataset.testid = 'panel-settings';
      const titleRow = el('div', 'gcb-row');
      titleRow.appendChild(el('strong', undefined, '权限与交互设置'));
      titleRow.appendChild(el('span', 'gcb-pill warn', '当前用户权限运行'));
      settingsCard.appendChild(titleRow);

      const modeRow = el('div', 'gcb-row');
      modeRow.appendChild(el('span', 'gcb-muted', '权限模式 (Host 强制执行)'));
      const modeSelect = el('select', 'gcb-select');
      modeSelect.dataset.testid = 'select-mode';
      for (const opt of [
        { value: 'ask', label: 'Ask（仅搜索与读取）' },
        { value: 'edit', label: 'Edit（默认：预览并逐批确认）' },
        { value: 'agent', label: 'Agent（自动编辑 + 预设命令）' },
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
      settingsCard.appendChild(modeRow);

      const autoRow = el('label', 'gcb-row');
      autoRow.appendChild(el('span', 'gcb-muted', '自动回传工具结果（默认关闭）'));
      const autoCheck = document.createElement('input');
      autoCheck.type = 'checkbox';
      autoCheck.checked = state.preferences.autoSend;
      autoCheck.dataset.testid = 'toggle-autosend';
      autoCheck.addEventListener('change', () => {
        void runAction(() => actions.updatePreferences({ autoSend: autoCheck.checked }));
      });
      autoRow.appendChild(autoCheck);
      settingsCard.appendChild(autoRow);

      settingsCard.appendChild(
        el(
          'div',
          'gcb-muted',
          state.hostInfo?.privilegeNotice ??
            '所有发送到 Gemini 的代码片段与日志均属于云端传输；本地进程以当前用户权限运行。',
        ),
      );
      shell.appendChild(settingsCard);
    }

    if (showWorkspacePicker) {
      const wsCard = el('section', 'gcb-card');
      wsCard.dataset.testid = 'panel-workspaces';
      const head = el('div', 'gcb-row');
      head.appendChild(el('strong', undefined, '授权本地项目'));
      const pickBtn = el('button', 'gcb-btn gcb-btn-primary', '选择新目录...');
      pickBtn.dataset.testid = 'btn-pick-workspace';
      pickBtn.addEventListener('click', () => {
        void runAction(async () => {
          showWorkspacePicker = false;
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
          selBtn.addEventListener('click', () => {
            void runAction(async () => {
              showWorkspacePicker = false;
              await actions.selectWorkspace(ws.workspaceId);
              render();
            });
          });
          const revBtn = el('button', 'gcb-btn gcb-btn-danger', '撤销');
          revBtn.addEventListener('click', () => {
            void runAction(() => actions.revokeWorkspace(ws.workspaceId));
          });
          row.append(selBtn, revBtn);
          wsCard.appendChild(row);
        }
      }
      shell.appendChild(wsCard);
    }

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
    const sessLine = el('div');
    const isBoundMatch =
      cp &&
      state.activeTabGemini &&
      cp.binding.conversationKey === state.activeTabGemini.conversationKey;
    sessLine.append(
      el('span', undefined, '会话：'),
      el(
        'span',
        'gcb-meta-val',
        cp ? (isBoundMatch ? '已绑定' : '已绑定 (非当前页)') : state.activeTabGemini ? '就绪' : '未打开 Gemini',
      ),
    );
    metaGrid.append(projLine, sessLine);
    statusCard.appendChild(metaGrid);

    const feedback = deriveTurnFeedback(state);
    const turnBanner = el('div', `gcb-turn-banner actor-${feedback.actor}`);
    turnBanner.dataset.testid = 'turn-feedback-banner';
    turnBanner.dataset.actor = feedback.actor;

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

    if (cp && cp.pendingOutboundText && (cp.state === 'SEND_RESULT' || cp.state === 'PAUSED')) {
      const sendNowBtn = el('button', 'gcb-btn gcb-btn-attention', '确认发送到 Gemini →');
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

    if (cp && cp.state === 'PAUSED' && !cp.pendingOutboundText) {
      const isConvMismatch = Boolean(
        state.activeTabGemini &&
          cp.binding.conversationKey !== 'conv:new' &&
          cp.binding.conversationKey !== state.activeTabGemini.conversationKey,
      );
      const resumeBtn = el(
        'button',
        isConvMismatch ? 'gcb-btn gcb-btn-attention' : 'gcb-btn gcb-btn-primary',
        isConvMismatch ? '切回原会话并继续' : '继续监听',
      );
      resumeBtn.dataset.testid = 'btn-resume';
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
          cp.modifiedFiles.map((p) => `M  ${p}`).join('\n'),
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

    root.appendChild(shell);
  }

  render();

  return {
    updateState(next: BridgeDashboardState) {
      state = next;
      render();
    },
  };
}
