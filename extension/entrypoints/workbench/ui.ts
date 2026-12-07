import { formatDurationMs } from '../../src/activity/model';
import { buildApprovalCardModel } from '../../src/approval/policy-view';
import { PermissionMode } from '../../src/native/client';
import { BridgeDashboardState } from '../../src/runtime-messages';
import { deriveTurnFeedback } from '../../src/sidepanel/feedback-model';
import { ActivityLogEntry, ToolCallCardItem } from '../../src/storage/indexeddb';
import { renderSafeMarkdown } from '../../src/workbench/markdown';

export interface WorkbenchController {
  openSetupPage(): Promise<void>;
  openActivityPage(): Promise<void>;
  focusGeminiTab(): Promise<void>;
  pickWorkspace(): Promise<void>;
  selectWorkspace(workspaceId: string): Promise<void>;
  updatePreferences(patch: { mode?: PermissionMode; autoSend?: boolean }): Promise<void>;
  startTask(userTask: string): Promise<void>;
  enqueueSteering(instruction: string): Promise<void>;
  confirmSend(): Promise<void>;
  decideApproval(decision: 'allow_once' | 'reject'): Promise<void>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  stop(): Promise<void>;
  requestCompaction(): Promise<string>;
  restoreLatestCheckpoint(): Promise<string[]>;
}

type RightTab = 'diff' | 'terminal' | 'progress';

/**
 * V2 Primary 3-Pane AI Coding Workbench (`workbench.html`).
 * Pure native DOM (`createElement` + `textContent` only — zero `innerHTML`).
 * Features:
 * - Left: Workspace picker & session threads
 * - Center: Clean Markdown chat stream (raw GCB protocol stripped), Smart Sticky Scroll,
 *   Chain-Folded read-only tools, inline Approval / Send / Walkthrough cards, IME-safe Composer with Steer/Queue
 * - Right: Diff Review + Rollback, Terminal/Call Output, and Round Progress + /compact Handoff
 */
export function mountWorkbenchApp(root: HTMLElement, controller: WorkbenchController) {
  let state: BridgeDashboardState | null = null;
  let showLeft = true;
  let showRight = true;
  let rightTab: RightTab = 'diff';
  let expandedChains = new Set<string>();
  let selectedLogIdx: number | null = null;
  let draftText = '';
  let stickyBottom = true;
  let showScrollBtn = false;
  let compactionText: string | null = null;
  let toastMsg: string | null = null;
  let toastTimer: ReturnType<typeof setTimeout> | null = null;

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

  function showToast(msg: string): void {
    toastMsg = msg;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastMsg = null;
      render();
    }, 3200);
    render();
  }

  function renderDiffLines(container: HTMLElement, diffText: string): void {
    const box = el('div', 'wb-diff-box');
    for (const line of diffText.split(/\r?\n/)) {
      const cls =
        line.startsWith('+') && !line.startsWith('+++')
          ? 'add'
          : line.startsWith('-') && !line.startsWith('---')
            ? 'del'
            : line.startsWith('@@')
              ? 'hunk'
              : '';
      box.appendChild(el('div', `wb-diff-line ${cls}`.trim(), line));
    }
    container.appendChild(box);
  }

  function renderToolCard(item: ToolCallCardItem, logs: ActivityLogEntry[]): HTMLElement {
    const btn = el('button', 'wb-tool-card');
    btn.type = 'button';
    btn.dataset.testid = `wb-tool-card-${item.toolName}`;

    const left = el('div', 'wb-tool-left');
    left.append(
      el('span', 'wb-tool-name', item.toolName),
      el('span', 'wb-tool-summary', item.summary),
    );

    const right = el('div', 'wb-tool-right');
    if (typeof item.exitCode === 'number') {
      right.appendChild(
        el('span', item.exitCode === 0 ? 'wb-badge-ok' : 'wb-badge-err', `exit ${item.exitCode}`),
      );
    } else if (item.status === 'ok') {
      right.appendChild(el('span', 'wb-badge-ok', '✓'));
    } else if (item.status === 'error') {
      right.appendChild(el('span', 'wb-badge-err', '✗'));
    }
    if (item.durationMs !== undefined) {
      right.appendChild(el('span', undefined, formatDurationMs(item.durationMs)));
    }

    btn.append(left, right);
    btn.addEventListener('click', () => {
      showRight = true;
      const reversed = [...logs].reverse();
      const idx = reversed.findIndex(
        (l) => l.toolName === item.toolName && (item.commandLine ? l.commandLine === item.commandLine : true),
      );
      selectedLogIdx = idx >= 0 ? idx : 0;
      rightTab = item.toolName === 'edit_files' || item.toolName === 'write_file' ? 'diff' : 'terminal';
      render();
    });
    return btn;
  }

  async function handleSubmitComposer(): Promise<void> {
    const text = draftText.trim();
    if (!text) return;

    // Built-in slash commands (Cursor / Claude Code / OpenCode style)
    if (text === '/compact') {
      draftText = '';
      try {
        compactionText = await controller.requestCompaction();
        showRight = true;
        rightTab = 'progress';
        showToast('已生成跨会话交接摘要，可直接复制到新会话续跑。');
      } catch (err) {
        showToast(`生成交接摘要失败：${err instanceof Error ? err.message : String(err)}`);
      }
      return;
    }
    if (text === '/undo') {
      draftText = '';
      try {
        const restored = await controller.restoreLatestCheckpoint();
        showToast(`已回滚 ${restored.length} 个文件至修改前快照。`);
      } catch (err) {
        showToast(`回滚失败：${err instanceof Error ? err.message : String(err)}`);
      }
      return;
    }
    if (text === '/review') {
      draftText = '';
      showRight = true;
      rightTab = 'diff';
      render();
      return;
    }

    const cp = state?.checkpoint;
    const isActiveRun =
      cp &&
      ['BINDING', 'WAIT_AI', 'PARSE', 'APPROVAL', 'EXECUTE', 'CHECKPOINT', 'SEND_RESULT'].includes(
        cp.state,
      );

    draftText = '';
    try {
      if (isActiveRun) {
        await controller.enqueueSteering(text);
        showToast('已加入运行中纠偏队列，下一轮回传时自动注入给 AI。');
      } else {
        await controller.startTask(text);
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  }

  function render(): void {
    const prevStream = root.querySelector<HTMLElement>('.wb-stream');
    const prevScrollTop = prevStream ? prevStream.scrollTop : 0;

    root.replaceChildren();
    const cp = state?.checkpoint ?? null;
    const feedback = state ? deriveTurnFeedback(state) : null;
    const isActiveRun = Boolean(
      cp &&
        ['BINDING', 'WAIT_AI', 'PARSE', 'APPROVAL', 'EXECUTE', 'CHECKPOINT', 'SEND_RESULT'].includes(
          cp.state,
        ),
    );

    const layout = el(
      'div',
      `wb-layout ${!showLeft ? 'hide-left' : ''} ${!showRight ? 'hide-right' : ''}`.trim(),
    );

    // ================= LEFT PANE =================
    const leftPane = el('aside', 'wb-left');
    const brandBar = el('div', 'wb-brand-bar');
    brandBar.append(
      el('span', 'wb-brand-title', 'Gemini Coding Bridge'),
      el('span', 'wb-pill', 'V2'),
    );
    leftPane.appendChild(brandBar);

    const wsSec = el('div', 'wb-left-section');
    const wsHead = el('div', 'wb-sec-label');
    wsHead.append(el('span', undefined, '当前项目工作区'));
    const addWsBtn = el('button', 'wb-btn wb-btn-ghost', '+ 授权');
    addWsBtn.style.padding = '1px 5px';
    addWsBtn.style.fontSize = '11px';
    addWsBtn.addEventListener('click', () => void controller.pickWorkspace());
    wsHead.appendChild(addWsBtn);
    wsSec.appendChild(wsHead);

    const wsSelect = el('select', 'wb-select') as HTMLSelectElement;
    wsSelect.dataset.testid = 'wb-workspace-select';
    const workspaces = state?.workspaces ?? [];
    if (workspaces.length === 0) {
      const opt = el('option', undefined, '未授权项目目录');
      opt.value = '';
      wsSelect.appendChild(opt);
    } else {
      for (const w of workspaces) {
        const opt = el('option', undefined, w.name);
        opt.value = w.workspaceId;
        if (w.workspaceId === state?.preferences.selectedWorkspaceId) {
          opt.selected = true;
        }
        wsSelect.appendChild(opt);
      }
      wsSelect.addEventListener('change', () => {
        if (wsSelect.value) void controller.selectWorkspace(wsSelect.value);
      });
    }
    wsSec.appendChild(wsSelect);
    leftPane.appendChild(wsSec);

    const sessSecHead = el('div', 'wb-left-section');
    sessSecHead.appendChild(el('div', 'wb-sec-label', '会话线程'));
    leftPane.appendChild(sessSecHead);

    const sessList = el('div', 'wb-session-list');
    if (cp) {
      const item = el('button', 'wb-session-item active');
      item.type = 'button';
      const top = el('div', 'wb-session-top');
      top.append(
        el('span', undefined, cp.projectName),
        el('span', 'wb-muted', `R${cp.round}`),
      );
      item.append(top, el('div', 'wb-session-sub', cp.currentActivity ?? cp.recentSummary));
      sessList.appendChild(item);
    } else {
      const empty = el('div', 'wb-muted', '发起任务后将在此记录会话线程。');
      empty.style.padding = '8px 4px';
      sessList.appendChild(empty);
    }
    leftPane.appendChild(sessList);

    const leftFooter = el('div', 'wb-left-footer');
    const hostLine = el('div', 'wb-row');
    hostLine.append(
      el('span', 'wb-muted', state?.hostConnected ? '● Rust Host 已连接' : '○ Host 未连接'),
      el('span', 'wb-muted', state?.hostInfo ? `v${state.hostInfo.hostVersion}` : ''),
    );
    const navRow = el('div', 'wb-row');
    const setupNavBtn = el('button', 'wb-btn', '初始化配置');
    setupNavBtn.addEventListener('click', () => void controller.openSetupPage());
    const actNavBtn = el('button', 'wb-btn', '活动审计 ↗');
    actNavBtn.addEventListener('click', () => void controller.openActivityPage());
    navRow.append(setupNavBtn, actNavBtn);
    leftFooter.append(hostLine, navRow);
    leftPane.appendChild(leftFooter);

    // ================= CENTER MAIN CHAT =================
    const centerPane = el('main', 'wb-center');
    const topbar = el('header', 'wb-topbar');
    const topLeft = el('div', 'wb-topbar-left');

    const toggleLeftBtn = el('button', 'wb-btn wb-btn-ghost', showLeft ? '◧' : '☰');
    toggleLeftBtn.title = '切换左侧栏';
    toggleLeftBtn.addEventListener('click', () => {
      showLeft = !showLeft;
      render();
    });
    topLeft.appendChild(toggleLeftBtn);

    if (feedback) {
      const pillCls =
        feedback.actor === 'busy_ai' || feedback.actor === 'busy_local'
          ? 'busy'
          : feedback.actor === 'need_user'
            ? 'need_user'
            : feedback.actor === 'done'
              ? 'done'
              : '';
      const statusPill = el('span', `wb-pill ${pillCls}`.trim());
      statusPill.dataset.testid = 'wb-turn-pill';
      statusPill.append(
        el('span', `wb-dot ${feedback.isAnimating ? 'pulse' : ''}`.trim()),
        el('span', undefined, feedback.actorLabel),
      );
      topLeft.appendChild(statusPill);
    }

    const topRight = el('div', 'wb-topbar-right');
    const geminiPill = el('button', 'wb-pill clickable');
    geminiPill.type = 'button';
    geminiPill.dataset.testid = 'wb-gemini-channel-pill';
    geminiPill.textContent = state?.activeTabGemini
      ? `Gemini 通道 · ${state.activeTabGemini.generating ? '流式输出中' : '已就绪'} ↗`
      : 'Gemini 通道 · 点击打开 ↗';
    geminiPill.addEventListener('click', () => void controller.focusGeminiTab());

    const toggleRightBtn = el('button', 'wb-btn wb-btn-ghost', showRight ? '收起检查器' : '展开检查器');
    toggleRightBtn.addEventListener('click', () => {
      showRight = !showRight;
      render();
    });

    topRight.append(geminiPill, toggleRightBtn);
    topbar.append(topLeft, topRight);
    centerPane.appendChild(topbar);

    // Chat Stream Container with Smart Sticky Scroll
    const stream = el('div', 'wb-stream');
    stream.dataset.testid = 'wb-chat-stream';
    const streamInner = el('div', 'wb-stream-inner');

    const messages = cp?.messages ?? [];
    if (messages.length === 0 && !cp?.streamingText) {
      const hero = el('div', 'wb-empty-hero');
      hero.append(
        el('h2', undefined, '以工作台为主界面的本地 AI 编程闭环'),
        el(
          'p',
          undefined,
          '底层 Gemini 网页通道自动承载模型推理与协议帧；在这里专注看干净的对话、折叠工具链、彩色 Diff 审批与一键回滚。',
        ),
      );
      const quickGrid = el('div', 'wb-quick-prompts');
      for (const sample of [
        '定位失败的单元测试，分析根因并修复后重新跑绿',
        '梳理当前项目的核心目录结构与入口调用链',
        '审查最近修改的代码，检查潜在并发或空指针隐患',
        '为关键工具函数补充边界条件单元测试并验证通过',
      ]) {
        const chip = el('button', 'wb-prompt-chip', sample);
        chip.type = 'button';
        chip.addEventListener('click', () => {
          draftText = sample;
          render();
        });
        quickGrid.appendChild(chip);
      }
      hero.appendChild(quickGrid);
      streamInner.appendChild(hero);
    } else {
      for (const msg of messages) {
        if (msg.role === 'user') {
          const wrap = el('div', 'wb-msg wb-msg-user');
          for (const part of msg.parts) {
            if (part.kind === 'steering') {
              wrap.appendChild(el('div', 'wb-steer-bubble', `↳ 运行中纠偏：${part.text}`));
            } else if (part.kind === 'text') {
              const bubble = el('div', 'wb-user-bubble');
              renderSafeMarkdown(bubble, part.text);
              wrap.appendChild(bubble);
            }
          }
          streamInner.appendChild(wrap);
        } else {
          const wrap = el('div', 'wb-msg wb-msg-assistant');
          const head = el('div', 'wb-assistant-head');
          head.append(
            el('span', undefined, `Gemini · 第 ${msg.round} 轮`),
            el('span', undefined, new Date(msg.timestampMs).toLocaleTimeString()),
          );
          const body = el('div', 'wb-assistant-body');

          for (const part of msg.parts) {
            if (part.kind === 'text') {
              const mdHost = el('div');
              renderSafeMarkdown(mdHost, part.text);
              body.appendChild(mdHost);
            } else if (part.kind === 'tool_chain') {
              const chainKey = `${msg.id}-chain`;
              const isExpanded = expandedChains.has(chainKey);
              const totalMs = part.items.reduce((acc, it) => acc + (it.durationMs ?? 0), 0);
              const chainBox = el('div', 'wb-tool-chain');
              chainBox.dataset.testid = 'wb-tool-chain';

              const toggle = el('button', 'wb-chain-toggle');
              toggle.type = 'button';
              toggle.append(
                el(
                  'span',
                  undefined,
                  `${isExpanded ? '▾' : '▸'} 已探索项目 · 执行 ${part.items.length} 项只读工具`,
                ),
                el('span', 'wb-muted', totalMs > 0 ? formatDurationMs(totalMs) : '点击展开'),
              );
              toggle.addEventListener('click', () => {
                if (isExpanded) expandedChains.delete(chainKey);
                else expandedChains.add(chainKey);
                render();
              });
              chainBox.appendChild(toggle);

              if (isExpanded) {
                const itemsWrap = el('div', 'wb-chain-items');
                for (const it of part.items) {
                  itemsWrap.appendChild(renderToolCard(it, cp?.logs ?? []));
                }
                chainBox.appendChild(itemsWrap);
              }
              body.appendChild(chainBox);
            } else if (part.kind === 'tool_card') {
              body.appendChild(renderToolCard(part.item, cp?.logs ?? []));
            } else if (part.kind === 'walkthrough') {
              const wt = el('div', 'wb-walkthrough-card');
              wt.dataset.testid = 'wb-walkthrough-card';
              const wtHead = el('div', 'wb-row');
              wtHead.append(
                el('strong', undefined, `✓ 任务闭环完成 · 共 ${part.rounds} 轮`),
                el(
                  'span',
                  part.testStatus === 'passed' ? 'wb-badge-ok' : 'wb-muted',
                  part.testStatus === 'passed' ? 'Host 测试已通过' : `测试状态：${part.testStatus}`,
                ),
              );
              const summaryDiv = el('div');
              renderSafeMarkdown(summaryDiv, part.summary);
              wt.append(wtHead, summaryDiv);

              if (part.modifiedFiles.length > 0) {
                const filesRow = el('div', 'wb-row');
                const chips = el('div', 'wb-composer-left');
                for (const f of part.modifiedFiles) {
                  chips.appendChild(el('span', 'md-file-mention', f));
                }
                const reviewBtn = el('button', 'wb-btn wb-btn-primary', '审查全部 Diff →');
                reviewBtn.addEventListener('click', () => {
                  showRight = true;
                  rightTab = 'diff';
                  render();
                });
                filesRow.append(chips, reviewBtn);
                wt.appendChild(filesRow);
              }
              body.appendChild(wt);
            }
          }

          wrap.append(head, body);
          streamInner.appendChild(wrap);
        }
      }
    }

    // Live Streaming Assistant Bubble (raw GCB fence stripped!)
    if (cp && (cp.streamingText || cp.streamingInFence)) {
      const liveWrap = el('div', 'wb-msg wb-msg-assistant');
      liveWrap.dataset.testid = 'wb-live-streaming';
      liveWrap.appendChild(el('div', 'wb-assistant-head', `Gemini · 正在回复第 ${cp.round} 轮...`));
      const liveBody = el('div', 'wb-assistant-body');
      if (cp.streamingText) {
        const mdHost = el('div');
        renderSafeMarkdown(mdHost, cp.streamingText);
        liveBody.appendChild(mdHost);
      }
      if (cp.streamingInFence) {
        const fencePill = el('div', 'wb-stream-fence-pill');
        fencePill.append(
          el('span', 'wb-dot pulse'),
          el('span', undefined, '正在组装本地工具调用指令（底层协议已自动隐藏）...'),
        );
        liveBody.appendChild(fencePill);
      }
      liveWrap.appendChild(liveBody);
      streamInner.appendChild(liveWrap);
    }

    // Never-Collapsed Inline Approval / Send-Confirm / Pause Decision Cards
    if (cp?.pendingApproval) {
      const model = buildApprovalCardModel(cp.pendingApproval.preview);
      const card = el('div', 'wb-decision-card');
      card.dataset.testid = 'wb-inline-approval';
      card.append(
        el('strong', undefined, `⚠ 安全审批 · ${model.headline}`),
        el('div', 'wb-muted', model.subline),
      );
      if (cp.pendingApproval.preview.diff) {
        renderDiffLines(card, cp.pendingApproval.preview.diff);
      } else if (cp.pendingApproval.preview.command) {
        card.appendChild(el('pre', 'wb-pre', `$ ${cp.pendingApproval.preview.command}`));
      }
      const btns = el('div', 'wb-composer-left');
      const allowBtn = el('button', 'wb-btn wb-btn-attention', '允许一次并继续 →');
      allowBtn.dataset.testid = 'wb-btn-approve';
      allowBtn.addEventListener('click', () => void controller.decideApproval('allow_once'));
      const rejBtn = el('button', 'wb-btn wb-btn-danger', '拒绝');
      rejBtn.addEventListener('click', () => void controller.decideApproval('reject'));
      btns.append(allowBtn, rejBtn);
      card.appendChild(btns);
      streamInner.appendChild(card);
    } else if (cp?.pendingOutboundText && (cp.state === 'SEND_RESULT' || cp.state === 'PAUSED')) {
      const card = el('div', 'wb-decision-card');
      card.dataset.testid = 'wb-inline-confirm-send';
      card.append(
        el('strong', undefined, '需要你确认 · 待发送下一轮至 Gemini'),
        el('div', 'wb-muted', cp.currentActivity ?? cp.pauseReason ?? '本地工具已完成，等待确认发送。'),
      );
      const btns = el('div', 'wb-composer-left');
      const sendBtn = el('button', 'wb-btn wb-btn-attention', '确认发送到 Gemini →');
      sendBtn.dataset.testid = 'wb-btn-confirm-send';
      sendBtn.addEventListener('click', () => void controller.confirmSend());
      const stopBtn = el('button', 'wb-btn wb-btn-danger', '停止任务');
      stopBtn.addEventListener('click', () => void controller.stop());
      btns.append(sendBtn, stopBtn);
      card.appendChild(btns);
      streamInner.appendChild(card);
    } else if (cp?.state === 'PAUSED') {
      const card = el('div', 'wb-decision-card');
      card.dataset.testid = 'wb-inline-paused';
      card.append(
        el('strong', undefined, cp.aiQuestion ? 'AI 向你提问 · 需要决策' : '任务已暂停 · 需要你介入'),
        el('div', 'wb-muted', cp.pauseReason ?? '请查看原因后决定是否继续。'),
      );
      const btns = el('div', 'wb-composer-left');
      const resumeBtn = el('button', 'wb-btn wb-btn-primary', '继续监听');
      resumeBtn.addEventListener('click', () => void controller.resume());
      const compactBtn = el('button', 'wb-btn', '生成 /compact 交接单');
      compactBtn.addEventListener('click', () => {
        draftText = '/compact';
        void handleSubmitComposer();
      });
      btns.append(resumeBtn, compactBtn);
      card.appendChild(btns);
      streamInner.appendChild(card);
    }

    stream.appendChild(streamInner);
    stream.addEventListener('scroll', () => {
      const distFromBottom = stream.scrollHeight - stream.scrollTop - stream.clientHeight;
      stickyBottom = distFromBottom < 48;
      const shouldShow = !stickyBottom;
      if (shouldShow !== showScrollBtn) {
        showScrollBtn = shouldShow;
        const btn = centerPane.querySelector<HTMLElement>('.wb-scroll-bottom-btn');
        if (btn) btn.hidden = !showScrollBtn;
      }
    });
    centerPane.appendChild(stream);

    const scrollBtn = el('button', 'wb-scroll-bottom-btn', '↓ 回到底部');
    scrollBtn.type = 'button';
    scrollBtn.hidden = !showScrollBtn;
    scrollBtn.addEventListener('click', () => {
      stickyBottom = true;
      showScrollBtn = false;
      stream.scrollTop = stream.scrollHeight;
      scrollBtn.hidden = true;
    });
    centerPane.appendChild(scrollBtn);

    // Professional IME-Safe Composer
    const compWrap = el('div', 'wb-composer-wrap');
    const comp = el('div', 'wb-composer');
    const textarea = el('textarea', 'wb-textarea') as HTMLTextAreaElement;
    textarea.dataset.testid = 'wb-composer-input';
    textarea.value = draftText;
    textarea.placeholder = isActiveRun
      ? '任务进行中：直接输入纠偏指令（Enter 加入队列），或输入 /compact · /undo · /review...'
      : '描述编程任务（支持 @文件路径 提及，Enter 发送 / Shift+Enter 换行，/compact /undo /review）...';
    textarea.addEventListener('input', () => {
      draftText = textarea.value;
    });
    textarea.addEventListener('keydown', (e) => {
      // CRITICAL: Guard against Chinese/Japanese IME composition Enter!
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        void handleSubmitComposer();
      }
    });

    const compBar = el('div', 'wb-composer-bar');
    const compLeft = el('div', 'wb-composer-left');

    const modeSeg = el('div', 'wb-mode-seg');
    const currentMode = state?.preferences.mode ?? 'edit';
    for (const m of [
      { id: 'ask', label: 'Ask' },
      { id: 'edit', label: 'Edit' },
      { id: 'agent', label: 'Agent' },
    ] as const) {
      const mb = el('button', `wb-mode-btn ${currentMode === m.id ? 'active' : ''}`.trim(), m.label);
      mb.type = 'button';
      mb.addEventListener('click', () => void controller.updatePreferences({ mode: m.id }));
      modeSeg.appendChild(mb);
    }

    const autoLabel = el('label', 'wb-muted');
    autoLabel.style.display = 'inline-flex';
    autoLabel.style.alignItems = 'center';
    autoLabel.style.gap = '4px';
    autoLabel.style.cursor = 'pointer';
    const autoBox = document.createElement('input');
    autoBox.type = 'checkbox';
    autoBox.checked = Boolean(state?.preferences.autoSend);
    autoBox.addEventListener('change', () => {
      void controller.updatePreferences({ autoSend: autoBox.checked });
    });
    autoLabel.append(autoBox, el('span', undefined, '自动续轮'));

    compLeft.append(modeSeg, autoLabel);

    const compRight = el('div', 'wb-composer-right');
    if (isActiveRun) {
      const stopBtn = el('button', 'wb-btn wb-btn-danger', '停止');
      stopBtn.type = 'button';
      stopBtn.addEventListener('click', () => void controller.stop());
      compRight.appendChild(stopBtn);
    }
    const submitBtn = el(
      'button',
      isActiveRun ? 'wb-btn wb-btn-attention' : 'wb-btn wb-btn-primary',
      isActiveRun ? '插队纠偏 →' : '发送任务 →',
    );
    submitBtn.type = 'button';
    submitBtn.dataset.testid = 'wb-composer-submit';
    submitBtn.addEventListener('click', () => void handleSubmitComposer());
    compRight.appendChild(submitBtn);

    compBar.append(compLeft, compRight);
    comp.append(textarea, compBar);
    compWrap.appendChild(comp);
    centerPane.appendChild(compWrap);

    // ================= RIGHT CONTEXT INSPECTOR =================
    const rightPane = el('aside', 'wb-right');
    const rTabs = el('div', 'wb-right-tabs');
    for (const t of [
      { id: 'diff', label: `变更 Diff (${cp?.modifiedFiles.length ?? 0})` },
      { id: 'terminal', label: '终端与调用' },
      { id: 'progress', label: '进度与交接' },
    ] as const) {
      const tb = el('button', `wb-rtab ${rightTab === t.id ? 'active' : ''}`.trim(), t.label);
      tb.type = 'button';
      tb.dataset.testid = `wb-rtab-${t.id}`;
      tb.addEventListener('click', () => {
        rightTab = t.id;
        render();
      });
      rTabs.appendChild(tb);
    }
    rightPane.appendChild(rTabs);

    const rBody = el('div', 'wb-right-body');
    rBody.dataset.testid = 'wb-right-body';
    const reversedLogs = [...(cp?.logs ?? [])].reverse();

    if (rightTab === 'diff') {
      const diffLogs = reversedLogs.filter((l) => Boolean(l.diff));
      const headRow = el('div', 'wb-row');
      headRow.appendChild(el('strong', undefined, `已修改文件 (${cp?.modifiedFiles.length ?? 0})`));
      if (cp && cp.modifiedFiles.length > 0) {
        const undoBtn = el('button', 'wb-btn wb-btn-danger', '回滚最近修改');
        undoBtn.dataset.testid = 'wb-btn-rollback';
        undoBtn.addEventListener('click', () => {
          void controller
            .restoreLatestCheckpoint()
            .then((files) => showToast(`已安全回滚 ${files.length} 个文件至修改前快照。`))
            .catch((err) => showToast(`回滚失败：${err instanceof Error ? err.message : String(err)}`));
        });
        headRow.appendChild(undoBtn);
      }
      rBody.appendChild(headRow);

      if (diffLogs.length === 0) {
        rBody.appendChild(el('div', 'wb-muted', '当前会话尚未产生代码变更 Diff。'));
      } else {
        for (const dl of diffLogs) {
          rBody.appendChild(el('div', 'wb-muted', `R${dl.round} · ${dl.targetPaths?.join(', ') || dl.summary}`));
          renderDiffLines(rBody, dl.diff!);
        }
      }
    } else if (rightTab === 'terminal') {
      const toolLogs = reversedLogs.filter((l) => l.toolName || l.kind === 'tool' || l.kind === 'error');
      if (toolLogs.length === 0) {
        rBody.appendChild(el('div', 'wb-muted', '暂无工具与命令调用输出。'));
      } else {
        const activeLog = toolLogs[selectedLogIdx ?? 0] ?? toolLogs[0]!;
        rBody.appendChild(
          el(
            'div',
            'wb-row',
            `R${activeLog.round} · ${activeLog.toolName ?? activeLog.kind.toUpperCase()} (${formatDurationMs(activeLog.durationMs)})`,
          ),
        );
        if (activeLog.commandLine) {
          rBody.appendChild(el('pre', 'wb-pre', `$ ${activeLog.commandLine}`));
        }
        if (activeLog.stdout) {
          rBody.append(el('div', 'wb-muted', 'STDOUT'), el('pre', 'wb-pre', activeLog.stdout));
        }
        if (activeLog.stderr) {
          rBody.append(el('div', 'wb-muted', 'STDERR'), el('pre', 'wb-pre', activeLog.stderr));
        }
        if (!activeLog.stdout && !activeLog.stderr && activeLog.rawOutputJson) {
          rBody.append(el('div', 'wb-muted', '返回结果'), el('pre', 'wb-pre', activeLog.rawOutputJson));
        }
      }
    } else {
      const progTitle = el('strong', undefined, '当前轮次状态与跨会话交接');
      rBody.appendChild(progTitle);
      if (feedback) {
        rBody.appendChild(el('div', 'wb-muted', feedback.activityLine));
        rBody.appendChild(el('div', 'wb-muted', feedback.nextActionHint));
      }
      const compactBtn = el('button', 'wb-btn wb-btn-primary', '生成 /compact 跨会话交接单');
      compactBtn.addEventListener('click', () => {
        draftText = '/compact';
        void handleSubmitComposer();
      });
      rBody.appendChild(compactBtn);
      if (compactionText) {
        rBody.appendChild(el('pre', 'wb-pre', compactionText));
      }
    }

    rightPane.appendChild(rBody);
    layout.append(leftPane, centerPane, rightPane);
    root.appendChild(layout);

    if (toastMsg) {
      root.appendChild(el('div', 'wb-toast', toastMsg));
    }

    // Restore Smart Sticky Scroll position
    if (stickyBottom) {
      stream.scrollTop = stream.scrollHeight;
    } else {
      stream.scrollTop = prevScrollTop;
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
