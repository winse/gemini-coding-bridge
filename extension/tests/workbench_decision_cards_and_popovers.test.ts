// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mountWorkbenchApp, WorkbenchController } from '../entrypoints/workbench/ui';
import { BridgeDashboardState } from '../src/runtime-messages';
import { TaskCheckpoint } from '../src/storage/indexeddb';
import { KeyedChildDescriptor } from '../src/workbench/stream-reconcile';
import {
  appendStreamDecisionCardDescriptors,
  createDecisionCardsStore,
  DecisionCardsRenderContext,
  extractDecisionOptions,
  resolveDecisionChoices,
  resolveDecisionContinueAction,
} from '../src/workbench/decision-cards';
import {
  closeAllFloatingPopovers,
  createFloatingTooltipController,
  createTopbarToolItem,
  createWorkbenchPopoversStore,
  getComposerModeOption,
  getEffectiveComposerMode,
  handleEscapeFloatingPopovers,
  handleOutsideFloatingPopoversClick,
  syncHandoffLampRail,
  syncOptimisticModeOnStateUpdate,
  toggleApprovalPopover,
  toggleModePopover,
  toggleQueueMoreMenu,
  WorkbenchPopoversDeps,
} from '../src/workbench/popovers';

function makeBaseCheckpoint(overrides: Partial<TaskCheckpoint> = {}): TaskCheckpoint {
  return {
    sessionId: 'sess-1',
    projectName: 'bridge',
    os: 'windows',
    platform: 'gemini',
    binding: {
      tabId: 11,
      workspaceId: 'ws-1',
      conversationKey: 'gemini:abc12345',
      documentId: 'doc-1',
      route: '/app/abc12345',
    },
    mode: 'agent',
    approvalPolicy: 'ask',
    autoSend: true,
    state: 'IDLE',
    round: 1,
    maxRounds: 20,
    requestId: 'req-0',
    pendingOutboundText: null,
    pendingNextRequestId: null,
    pendingNextRound: null,
    pendingApproval: null,
    activeJobId: null,
    operations: [],
    recentSummary: '',
    modifiedFiles: [],
    testStatus: 'not_run',
    pauseReason: null,
    aiQuestion: null,
    finalSummary: null,
    messages: [],
    logs: [],
    steeringQueue: [],
    followUpQueue: [],
    updatedAtMs: Date.now(),
    ...overrides,
  };
}

function makeBaseState(overrides: Partial<BridgeDashboardState> = {}): BridgeDashboardState {
  return {
    hostConnected: true,
    hostError: null,
    hostInfo: {
      hostName: 'gcb-host',
      hostVersion: '0.2.7',
      protocolVersion: 1,
      os: 'windows',
      arch: 'x64',
      maxFrameBytes: 786432,
      privilegeNotice: 'local',
      capabilities: [],
    },
    workspaces: [
      {
        workspaceId: 'ws-1',
        name: 'bridge',
        displayHint: 'E:\\winsegit\\gemini-coding-bridge',
        allowSendToGemini: true,
        lastUsedAtMs: 1_700_000_000_000,
      },
    ],
    projects: [],
    preferences: {
      selectedWorkspaceId: 'ws-1',
      mode: 'agent',
      approvalPolicy: 'ask',
      followUpBehavior: 'queue',
      autoSend: true,
      preferredPlatform: 'gemini',
      agentAllowedCommands: [],
    },
    activeTabGemini: {
      tabId: 11,
      platform: 'gemini',
      conversationKey: 'gemini:abc12345',
      conversationTitle: '拆分工作台模块',
      documentId: 'doc-1',
      generating: false,
      hasDraft: false,
    },
    checkpoint: makeBaseCheckpoint(),
    activeTasks: [],
    recentSessions: [],
    ...overrides,
  };
}

function makeControllerStub(overrides: Partial<WorkbenchController> = {}): WorkbenchController {
  return {
    openSetupPage: vi.fn(async () => undefined),
    openActivityPage: vi.fn(async () => undefined),
    focusGeminiTab: vi.fn(async () => undefined),
    pickWorkspace: vi.fn(async () => undefined),
    selectWorkspace: vi.fn(async () => undefined),
    updatePreferences: vi.fn(async () => undefined),
    startTask: vi.fn(async () => undefined),
    continueTask: vi.fn(async () => undefined),
    enqueueSteering: vi.fn(async () => undefined),
    enqueueFollowUp: vi.fn(async () => undefined),
    deleteQueuedFollowUp: vi.fn(async () => undefined),
    restoreComposerImages: vi.fn(),
    confirmSend: vi.fn(async () => undefined),
    decideApproval: vi.fn(async () => undefined),
    resolveFileLock: vi.fn(async () => ({
      resolved: true,
      stillLocked: false,
      message: '已重试并写入',
    })),
    pause: vi.fn(async () => undefined),
    resume: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    requestCompaction: vi.fn(async () => '# Compact Summary'),
    restoreLatestCheckpoint: vi.fn(async () => []),
    resetSession: vi.fn(async () => undefined),
    sendProtocolReminder: vi.fn(async () => undefined),
    failoverPlatform: vi.fn(async () => undefined),
    switchConversation: vi.fn(async () => undefined),
    ...overrides,
  };
}

afterEach(() => {
  document.body.replaceChildren();
});

describe('Extracted Decision Cards Module', () => {
  it('infers context-appropriate continue actions from AI decision questions', () => {
    expect(resolveDecisionContinueAction('请选择方案 A 或方案 B？').label).toBe('按推荐方案继续');
    expect(resolveDecisionContinueAction('上述重构方案是否符合预期，可以开始实现吗？').label).toBe(
      '按方案实现',
    );
    expect(resolveDecisionContinueAction('是否需要我顺便清理旧缓存？').label).toBe('确认并继续');
    expect(resolveDecisionContinueAction('补充说明一下目标目录结构').label).toBe('按建议继续');
  });

  it('extracts explicit text alternatives and keeps the first option recommended', () => {
    expect(extractDecisionOptions('请选择推进方式：① 修复上传链路 ② 网页手动生成 ③ 新会话接续')).toEqual([
      '修复上传链路',
      '网页手动生成',
      '新会话接续',
    ]);
    expect(extractDecisionOptions('请选择：1）保留现状 2）切换通道')).toEqual([
      '保留现状',
      '切换通道',
    ]);
    expect(resolveDecisionChoices('请选择', ['推荐方案', '备用方案'])).toEqual([
      { label: '推荐方案', recommended: true },
      { label: '备用方案', recommended: false },
    ]);
  });

  it('renders a popup for structured ask choices and sends the selected option', async () => {
    const store = createDecisionCardsStore();
    const controller = makeControllerStub();
    const onSimpleContinueClick = vi.fn(async () => undefined);
    const pausedState = makeBaseState({
      checkpoint: makeBaseCheckpoint({
        state: 'PAUSED',
        aiQuestion: '请选择实现方向',
        aiQuestionOptions: ['增量修复（推荐）', '重构后迁移'],
        pauseReason: '等待用户选择',
      }),
    });
    const descriptors: KeyedChildDescriptor[] = [];
    appendStreamDecisionCardDescriptors(descriptors, {
      store,
      controller,
      state: pausedState,
      getState: () => pausedState,
      checkpoint: pausedState.checkpoint!,
      subagents: [],
      currentPlatform: 'gemini',
      isAutoSending: false,
      isBoundConversationMismatch: false,
      boundConvKey: 'gemini:abc12345',
      activeConvKey: 'gemini:abc12345',
      viewingSubagent: null,
      formatConvShort: (k) => k,
      render: vi.fn(),
      showToast: vi.fn(),
      hideTip: vi.fn(),
      onInspectSubagent: vi.fn(),
      onRequestCompact: vi.fn(),
      onSimpleContinueClick,
      onFailoverTo: vi.fn(async () => undefined),
    });
    const card = descriptors[0]!.build()!;
    document.body.appendChild(card);
    expect(card.querySelector<HTMLButtonElement>('[data-testid="wb-btn-send-continue"]')?.textContent).toBe(
      '按推荐方案继续',
    );
    const trigger = card.querySelector<HTMLButtonElement>('[data-testid="wb-btn-select-decision"]')!;
    expect(trigger.getAttribute('aria-haspopup')).toBe('listbox');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(trigger.getAttribute('aria-pressed')).toBe('false');
    // Collapsed state must not mount a fixed popover inside the stream container
    expect(document.querySelector('[data-testid="wb-decision-choice-popover"]')).toBeNull();
    const workbenchCss = readFileSync(
      resolve(__dirname, '../entrypoints/workbench/style.css'),
      'utf8',
    );
    expect(workbenchCss).toMatch(
      /\.wb-decision-choice-popover\[hidden\]\s*\{[^}]*display:\s*none\s*!important;/,
    );
    trigger.click();
    const popover = document.querySelector<HTMLElement>('[data-testid="wb-decision-choice-popover"]')!;
    expect(popover.hidden).toBe(false);
    expect(popover.parentElement).toBe(document.body);
    expect(popover.style.position).toBe('fixed');
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(trigger.getAttribute('aria-pressed')).toBe('true');
    expect(popover.querySelector('[data-testid="wb-decision-choice-option-0"]')?.textContent).toContain(
      '增量修复（推荐）',
    );
    expect(popover.querySelector('[data-testid="wb-decision-choice-option-0"]')?.textContent).toContain(
      '推荐',
    );
    trigger.click();
    expect(popover.hidden).toBe(true);
    expect(popover.isConnected).toBe(false);
    expect(document.querySelector('[data-testid="wb-decision-choice-popover"]')).toBeNull();
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(trigger.getAttribute('aria-pressed')).toBe('false');
    trigger.click();
    expect(popover.hidden).toBe(false);
    expect(popover.isConnected).toBe(true);
    popover.querySelector<HTMLButtonElement>('[data-testid="wb-decision-choice-option-1"]')!.click();
    await Promise.resolve();
    expect(popover.hidden).toBe(true);
    expect(popover.isConnected).toBe(false);
    expect(onSimpleContinueClick).toHaveBeenCalledWith('重构后迁移', '「重构后迁移」');
  });

  it('renders cloud connector, safety approval, and file-lock conflict cards with full actions', async () => {
    const store = createDecisionCardsStore();
    const controller = makeControllerStub();
    const toasts: string[] = [];
    const inspectedSubagents: string[] = [];
    const state = makeBaseState({
      checkpoint: makeBaseCheckpoint({
        state: 'APPROVAL',
        approvalQueueCount: 2,
        nativeConfirmationPending: 'Google Drive Connector requires confirmation',
        pendingApproval: {
          callId: 'call-1',
          operationId: 'op-1',
          toolName: 'run_command',
          args: { command: 'npx vitest run' },
          sourceSubagentId: 'sub-worker-1',
          sourceSubagentRole: 'coder',
          sourceSubagentTitle: '拆分决策卡片',
          preview: {
            kind: 'command',
            title: '运行测试套件',
            summary: '执行 Vitest 验证',
            command: 'npx vitest run',
            riskFlags: ['outside_workspace'],
          } as any,
        },
      }),
    });

    const makeCtx = (curState: BridgeDashboardState): DecisionCardsRenderContext => ({
      store,
      controller,
      state: curState,
      getState: () => curState,
      checkpoint: curState.checkpoint ?? null,
      subagents: curState.checkpoint?.subagents ?? [],
      currentPlatform: 'gemini',
      isAutoSending: false,
      isBoundConversationMismatch: false,
      boundConvKey: 'gemini:abc12345',
      activeConvKey: 'gemini:abc12345',
      viewingSubagent: null,
      formatConvShort: (k) => k.slice(-6),
      render: vi.fn(),
      showToast: (m) => toasts.push(m),
      hideTip: vi.fn(),
      onInspectSubagent: (id) => inspectedSubagents.push(id),
      onRequestCompact: vi.fn(),
      onSimpleContinueClick: vi.fn(async () => undefined),
      onFailoverTo: vi.fn(async () => undefined),
    });

    const descriptors: KeyedChildDescriptor[] = [];
    appendStreamDecisionCardDescriptors(descriptors, makeCtx(state));
    expect(descriptors.map((d) => d.key)).toEqual(['__card_cloud__', '__card_decision__']);

    const cloudEl = descriptors[0]!.build()!;
    expect(cloudEl.dataset.testid).toBe('wb-cloud-connector-confirm-card');
    cloudEl.querySelector<HTMLButtonElement>('[data-testid="wb-btn-jump-cloud-confirm"]')?.click();
    expect(controller.focusGeminiTab).toHaveBeenCalledTimes(1);

    const approvalEl = descriptors[1]!.build()!;
    document.body.appendChild(approvalEl);
    expect(approvalEl.dataset.testid).toBe('wb-inline-approval');
    expect(
      approvalEl.querySelector('[data-testid="wb-approval-source-pill"]')?.textContent,
    ).toContain('@sub-worker-1');
    expect(approvalEl.textContent).toContain('队列 1/2');
    approvalEl
      .querySelector<HTMLButtonElement>('[data-testid="wb-btn-approve-full-access"]')
      ?.click();
    expect(controller.decideApproval).toHaveBeenCalledWith('allow_once', {
      setApprovalPolicy: 'full_access',
    });

    // Split-button dropdown offers session-wide allow without changing global policy
    const menuBtn = approvalEl.querySelector<HTMLButtonElement>(
      '[data-testid="wb-btn-approve-menu"]',
    )!;
    expect(menuBtn).not.toBeNull();
    expect(document.querySelector('[data-testid="wb-approve-dropdown-menu"]')).toBeNull();
    menuBtn.click();
    const dropdown = document.querySelector<HTMLElement>(
      '[data-testid="wb-approve-dropdown-menu"]',
    )!;
    expect(dropdown).not.toBeNull();
    expect(dropdown.hidden).toBe(false);
    expect(dropdown.textContent).toContain('允许一次并继续');
    expect(dropdown.textContent).toContain('本次会话内都允许');

    // Escape closes the menu cleanly
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(document.querySelector('[data-testid="wb-approve-dropdown-menu"]')).toBeNull();

    // Re-open and pick "本次会话内都允许"
    menuBtn.click();
    const sessionOpt = document.querySelector<HTMLButtonElement>(
      '[data-testid="wb-btn-approve-opt-session"]',
    )!;
    expect(sessionOpt).not.toBeNull();
    sessionOpt.click();
    expect(controller.decideApproval).toHaveBeenCalledWith('allow_session');
    expect(document.querySelector('[data-testid="wb-approve-dropdown-menu"]')).toBeNull();
    approvalEl.remove();

    // Now test File-Lock Conflict Decision card when pendingApproval is cleared
    const lockState = makeBaseState({
      checkpoint: makeBaseCheckpoint({
        state: 'PAUSED',
        subagents: [
          {
            subagentId: 'sub-2',
            childSessionId: 'sub-coder-sub-2-a1b2',
            role: 'coder',
            title: '写弹出层',
            status: 'running',
            round: 2,
            maxRounds: 8,
            startedAtMs: Date.now() - 2000,
          } as any,
        ],
        pendingFileLock: {
          callId: 'call-lock-1',
          toolName: 'edit_files',
          operationId: 'op-lock-1',
          workspaceId: 'ws-1',
          ownerSessionId: 'sub-coder-sub-2-a1b2',
          rawMessage:
            "File 'extension/entrypoints/workbench/ui.ts' is currently locked by parallel session 'sub-coder-sub-2-a1b2'",
          detectedAtMs: Date.now() - 1000,
          retryAttempts: 1,
          lastRetryMessage: '对方仍在占用锁',
          completedSummary: 'read_file × 2',
          locks: [
            {
              path: 'extension/entrypoints/workbench/ui.ts',
              ownerSessionId: 'sub-coder-sub-2-a1b2',
              workspaceId: 'ws-1',
            },
          ],
        },
      }),
    });
    const lockDescriptors: KeyedChildDescriptor[] = [];
    appendStreamDecisionCardDescriptors(lockDescriptors, makeCtx(lockState));
    expect(lockDescriptors).toHaveLength(1);
    const lockEl = lockDescriptors[0]!.build()!;
    expect(lockEl.dataset.testid).toBe('wb-inline-file-lock');
    expect(lockEl.querySelector('[data-testid="wb-lock-file-path"]')?.textContent).toContain(
      'ui.ts',
    );
    expect(lockEl.querySelector('[data-testid="wb-lock-retry-note"]')?.textContent).toBe(
      '对方仍在占用锁',
    );

    lockEl.querySelector<HTMLButtonElement>('[data-testid="wb-btn-lock-inspect-owner"]')?.click();
    expect(inspectedSubagents).toEqual(['sub-2']);

    lockEl.querySelector<HTMLButtonElement>('[data-testid="wb-btn-lock-force-unlock"]')?.click();
    await Promise.resolve();
    expect(controller.resolveFileLock).toHaveBeenCalledWith('force_unlock');
  });

  it('renders outbound confirm and paused/refusal/timeout decision cards', async () => {
    const store = createDecisionCardsStore();
    const controller = makeControllerStub();
    const onFailoverTo = vi.fn(async () => undefined);
    const onSimpleContinueClick = vi.fn(async () => undefined);

    const outboundState = makeBaseState({
      preferences: {
        ...makeBaseState().preferences,
        autoSend: false,
      },
      checkpoint: makeBaseCheckpoint({
        state: 'SEND_RESULT',
        pendingOutboundText: '```gcb\n{"type":"results"}\n```',
      }),
    });

    const outDesc: KeyedChildDescriptor[] = [];
    appendStreamDecisionCardDescriptors(outDesc, {
      store,
      controller,
      state: outboundState,
      getState: () => outboundState,
      checkpoint: outboundState.checkpoint!,
      subagents: [],
      currentPlatform: 'gemini',
      isAutoSending: false,
      isBoundConversationMismatch: false,
      boundConvKey: 'gemini:abc12345',
      activeConvKey: 'gemini:abc12345',
      viewingSubagent: null,
      formatConvShort: (k) => k,
      render: vi.fn(),
      showToast: vi.fn(),
      hideTip: vi.fn(),
      onInspectSubagent: vi.fn(),
      onRequestCompact: vi.fn(),
      onSimpleContinueClick,
      onFailoverTo,
    });
    const outEl = outDesc[0]!.build()!;
    expect(outEl.dataset.testid).toBe('wb-inline-confirm-send');
    outEl.querySelector<HTMLButtonElement>('[data-testid="wb-btn-confirm-send-auto"]')?.click();
    expect(controller.confirmSend).toHaveBeenCalledWith({ enableAutoSend: true });

    const pausedState = makeBaseState({
      checkpoint: makeBaseCheckpoint({
        state: 'PAUSED',
        refusalPaused: true,
        consecutiveCapabilityRefusals: 2,
        timeoutPaused: false,
        pauseReason: '模型触发能力限制拒答',
      }),
    });
    const pauseDesc: KeyedChildDescriptor[] = [];
    appendStreamDecisionCardDescriptors(pauseDesc, {
      store,
      controller,
      state: pausedState,
      getState: () => pausedState,
      checkpoint: pausedState.checkpoint!,
      subagents: [],
      currentPlatform: 'gemini',
      isAutoSending: false,
      isBoundConversationMismatch: false,
      boundConvKey: 'gemini:abc12345',
      activeConvKey: 'gemini:abc12345',
      viewingSubagent: null,
      formatConvShort: (k) => k,
      render: vi.fn(),
      showToast: vi.fn(),
      hideTip: vi.fn(),
      onInspectSubagent: vi.fn(),
      onRequestCompact: vi.fn(),
      onSimpleContinueClick,
      onFailoverTo,
    });
    const pauseEl = pauseDesc[0]!.build()!;
    expect(pauseEl.dataset.testid).toBe('wb-inline-paused');
    pauseEl.querySelector<HTMLButtonElement>('[data-testid="wb-btn-clean-handoff"]')?.click();
    expect(onFailoverTo).toHaveBeenCalledWith('gemini');
    pauseEl.querySelector<HTMLButtonElement>('[data-testid="wb-btn-protocol-reset"]')?.click();
    await Promise.resolve();
    expect(controller.sendProtocolReminder).toHaveBeenCalledTimes(1);
  });
});

describe('Extracted Topbar Tooltip & Composer Popovers Module', () => {
  it('manages topbar tool items, floating tooltip, mode/approval popovers, and queue more menu', async () => {
    const root = document.createElement('div');
    document.body.appendChild(root);

    const tooltip = createFloatingTooltipController();
    const pill = createTopbarToolItem('button', 'wb-pill clickable', {
      icon: '◉',
      label: '语义降噪',
      tip: '输出降噪已开启',
      testid: 'wb-topbar-test-pill',
      tier: 3,
    });
    root.appendChild(pill);
    tooltip.show(pill);
    const tipEl = document.body.querySelector<HTMLElement>('[data-testid="wb-float-tooltip"]');
    expect(tipEl).not.toBeNull();
    expect(tipEl?.textContent).toBe('输出降噪已开启');
    tooltip.hide(true);
    expect(document.body.querySelector('[data-testid="wb-float-tooltip"]')).toBeNull();

    const store = createWorkbenchPopoversStore();
    let curState = makeBaseState();
    let draft = '';
    const controller = makeControllerStub();
    const toasts: string[] = [];

    const modeBtn = document.createElement('button');
    modeBtn.dataset.testid = 'wb-mode-picker-btn';
    const approvalBtn = document.createElement('button');
    approvalBtn.dataset.testid = 'wb-approval-policy-btn';
    const queueMoreBtn = document.createElement('button');
    queueMoreBtn.dataset.testid = 'wb-queued-msg-more';
    queueMoreBtn.dataset.queueId = 'q-1';
    const textarea = document.createElement('textarea');
    textarea.dataset.testid = 'wb-composer-input';
    root.append(modeBtn, approvalBtn, queueMoreBtn, textarea);

    const deps: WorkbenchPopoversDeps = {
      root,
      controller,
      getState: () => curState,
      getHandoffLampBtn: () => null,
      getDraftText: () => draft,
      setDraftText: (next) => {
        draft = next;
        textarea.value = next;
      },
      onPinStreamToBottomForLessonSave: vi.fn(),
      markComposerIntroPlaceholderUsed: vi.fn(),
      hideTip: vi.fn(),
      getActiveTipTarget: () => null,
      closeSidebarMenu: vi.fn(),
      render: vi.fn(),
      showToast: (m) => toasts.push(m),
    };

    expect(getComposerModeOption('ask').label).toBe('Ask');
    toggleModePopover(store, deps, modeBtn);
    const modeMenu = document.body.querySelector('[data-testid="wb-mode-picker-menu"]');
    expect(modeMenu).not.toBeNull();
    modeMenu?.querySelector<HTMLButtonElement>('[data-testid="wb-mode-opt-ask"]')?.click();
    expect(getEffectiveComposerMode(store, curState)).toBe('ask');
    expect(controller.updatePreferences).toHaveBeenCalledWith({ mode: 'ask' });
    curState = makeBaseState({
      preferences: { ...curState.preferences, mode: 'ask' },
    });
    syncOptimisticModeOnStateUpdate(store, 'ask');
    expect(store.optimisticMode).toBeNull();

    // Approval popover in Ask mode shows readonly footer hint
    toggleApprovalPopover(store, deps, approvalBtn);
    const approvalMenu = document.body.querySelector('[data-testid="wb-approval-policy-menu"]');
    expect(approvalMenu?.textContent).toContain('Ask 只读模式');
    approvalMenu
      ?.querySelector<HTMLButtonElement>('[data-testid="wb-approval-policy-opt-smart"]')
      ?.click();
    await Promise.resolve();
    expect(controller.updatePreferences).toHaveBeenCalledWith({ approvalPolicy: 'smart' });
    expect(toasts.some((t) => t.includes('智能放行'))).toBe(true);

    // Queue More Menu edit & Escape dismissal
    const queuedItem = {
      id: 'q-1',
      text: '补充边界测试',
      createdAtMs: Date.now(),
      images: [
        {
          id: 'img-1',
          name: 'shot.png',
          dataUrl: 'data:image/png;base64,AAA',
          mimeType: 'image/png',
        },
      ],
    };
    toggleQueueMoreMenu(store, deps, queuedItem, queueMoreBtn);
    expect(document.body.querySelector('[data-testid="wb-queued-more-menu"]')).not.toBeNull();
    document.body
      .querySelector<HTMLButtonElement>('[data-testid="wb-queued-menu-edit"]')
      ?.click();
    expect(draft).toBe('补充边界测试');
    expect(controller.deleteQueuedFollowUp).toHaveBeenCalledWith('q-1');
    expect(controller.restoreComposerImages).toHaveBeenCalledTimes(1);

    toggleModePopover(store, deps, modeBtn);
    expect(store.modeMenuOpen).toBe(true);
    handleOutsideFloatingPopoversClick(store, deps, document.body);
    expect(store.modeMenuOpen).toBe(false);

    toggleApprovalPopover(store, deps, approvalBtn);
    const escRes = handleEscapeFloatingPopovers(store, deps);
    expect(escRes.closedAny).toBe(true);
    closeAllFloatingPopovers(store, deps);
  });

  it('integrates cleanly inside mountWorkbenchApp for handoff lamp, mode picker, and approval card', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const controller = makeControllerStub();
    const app = mountWorkbenchApp(root, controller);

    const state = makeBaseState({
      checkpoint: makeBaseCheckpoint({
        state: 'WAIT_AI',
        round: 28,
        cumulativeInjectedBytes: 180 * 1024,
        pendingApproval: {
          callId: 'call-99',
          operationId: 'op-99',
          toolName: 'write_file',
          args: { path: 'extension/src/workbench/popovers/index.ts' },
          preview: {
            kind: 'write',
            title: '写入模块化文件',
            summary: 'extension/src/workbench/popovers/index.ts',
            diff: '+export function closeAllFloatingPopovers() {}',
            riskFlags: [],
          } as any,
        },
      }),
    });
    app.updateState(state);

    expect(root.querySelector('[data-testid="wb-inline-approval"]')).not.toBeNull();
    const lampRail = root.querySelector<HTMLElement>('[data-testid="wb-handoff-lamp-rail"]');
    const lampBtn = root.querySelector<HTMLButtonElement>('[data-testid="wb-handoff-lamp-btn"]');
    expect(lampRail?.hidden).toBe(false);
    lampBtn?.click();
    expect(document.body.querySelector('[data-testid="wb-handoff-popover"]')).not.toBeNull();

    const modeBtn = root.querySelector<HTMLButtonElement>('[data-testid="wb-mode-picker-btn"]');
    modeBtn?.click();
    expect(document.body.querySelector('[data-testid="wb-handoff-popover"]')).toBeNull();
    expect(document.body.querySelector('[data-testid="wb-mode-picker-menu"]')).not.toBeNull();

    // Verify syncHandoffLampRail hides lamp cleanly on idle empty session
    const popStore = createWorkbenchPopoversStore();
    const dummyRail = document.createElement('div');
    const dummyBtn = document.createElement('button');
    syncHandoffLampRail({
      store: popStore,
      deps: {
        root,
        controller,
        getState: () => makeBaseState(),
        getHandoffLampBtn: () => dummyBtn,
        getDraftText: () => '',
        setDraftText: () => undefined,
        onPinStreamToBottomForLessonSave: () => undefined,
        markComposerIntroPlaceholderUsed: () => undefined,
        hideTip: () => undefined,
        getActiveTipTarget: () => null,
        closeSidebarMenu: () => undefined,
        render: () => undefined,
        showToast: () => undefined,
      },
      checkpoint: makeBaseCheckpoint(),
      viewingSubagent: null,
      handoffLampRail: dummyRail,
      handoffLampBtn: dummyBtn,
    });
    expect(dummyRail.hidden).toBe(true);
  });
});
