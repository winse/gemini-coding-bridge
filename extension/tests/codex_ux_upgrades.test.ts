// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  doesModelLabelMatchSelection,
  ensureModelSelectionApplied,
  extractModelShortNameFromOption,
  inspectModelPickerWithMenu,
  normalizeModelPickerHierarchy,
  readModelPickerSnapshot,
  resolveModelDisplayLabel,
  selectModelPickerOption,
  splitModelDisplayLabel,
} from '../src/adapter/common/model-picker';
import {
  loadWorkbenchUiStateSync,
  patchWorkbenchUiState,
  saveWorkbenchUiState,
} from '../src/workbench/workbench-state';
import {
  AdapterEvent,
  ConversationSnapshot,
  PlatformAdapter,
  SendReceipt,
} from '../src/adapter/common/types';
import { AgentRuntime } from '../src/agent/loop';
import {
  extractSignificantRisks,
  isHighRiskToolPreview,
  shouldAutoApprovePreview,
} from '../src/approval/policy-view';
import { ToolClient, ToolPreviewInfo } from '../src/native/client';
import { BridgeDashboardState } from '../src/runtime-messages';
import { CheckpointStore, TaskCheckpoint } from '../src/storage/indexeddb';
import {
  IMAGE_ONLY_FALLBACK_PROMPT,
  mountWorkbenchComposerImages,
} from '../src/workbench/composer-images';
import {
  MID_RUN_MODEL_SWITCH_NOTICE_AUTO_HIDE_MS,
  MID_RUN_MODEL_SWITCH_NOTICE_TEXT,
  mountWorkbenchModelPicker,
} from '../src/workbench/model-picker-ui';
import { mountWorkbenchApp, WorkbenchController } from '../entrypoints/workbench/ui';

class MemoryStore implements CheckpointStore {
  private latest: TaskCheckpoint | null = null;
  async saveCheckpoint(cp: TaskCheckpoint): Promise<void> {
    this.latest = structuredClone(cp);
  }
  async loadLatestCheckpoint(): Promise<TaskCheckpoint | null> {
    return this.latest ? structuredClone(this.latest) : null;
  }
  async loadCheckpoint(): Promise<TaskCheckpoint | null> {
    return this.latest ? structuredClone(this.latest) : null;
  }
  async clearAll(): Promise<void> {
    this.latest = null;
  }
}

function makeFakeHost(opts?: {
  previewRisks?: string[];
  previewCommand?: string;
  requiresApproval?: boolean;
}) {
  const approvedCalls: Array<{ operationId: string; name: string; decision: string }> = [];
  const executedCalls: Array<{ operationId: string; name: string; approvalId?: string }> = [];
  const host: ToolClient = {
    async hello() {
      return {
        hostName: 'com.geminicoding.bridge',
        hostVersion: '0.1.0',
        protocolVersion: 1,
        os: 'windows',
        arch: 'x86_64',
        maxFrameBytes: 4 * 1024 * 1024,
        privilegeNotice: '当前用户权限运行',
        capabilities: [],
      };
    },
    async health() {
      return { status: 'ok' };
    },
    async pickWorkspace() {
      throw new Error('not implemented');
    },
    async listWorkspaces() {
      return [];
    },
    async revokeWorkspace() {},
    async bindSession() {
      return { projectName: 'demo' };
    },
    async closeSession() {},
    async previewTool(params): Promise<ToolPreviewInfo> {
      return {
        operationId: params.operationId,
        tool: params.name,
        requiresApproval: opts?.requiresApproval ?? true,
        summary: `执行 ${opts?.previewCommand ?? '[powershell] npm run typecheck'}`,
        command: opts?.previewCommand ?? '[powershell] npm run typecheck',
        cwd: '.',
        expectedHashes: [],
        risks: opts?.previewRisks ?? ['使用脚本解释器 (powershell) 执行任意脚本'],
      };
    },
    async approveTool(params) {
      approvedCalls.push({
        operationId: params.operationId,
        name: params.name,
        decision: params.decision,
      });
      return { approvalId: `apr-${approvedCalls.length}`, expiresAtMs: Date.now() + 60_000 };
    },
    async callTool(params) {
      executedCalls.push({
        operationId: params.operationId,
        name: params.name,
        approvalId: params.approvalId,
      });
      return { exitCode: 0, stdout: 'OK', stderr: '' };
    },
    async pollJob() {
      return {};
    },
    async stopJob() {
      return {};
    },
    async operationStatus(operationId) {
      return { operationId, found: false, state: 'NOT_FOUND' };
    },
    async exportLogs() {
      return { dataDirHint: '', operations: [] };
    },
    async clearLogs() {
      return {};
    },
    onDisconnect() {
      return () => undefined;
    },
  };
  return { host, approvedCalls, executedCalls };
}

function makeFakeAdapter() {
  const listeners = new Set<(ev: AdapterEvent) => void>();
  const sentTexts: string[] = [];
  let stopCalls = 0;
  let snap: ConversationSnapshot = {
    documentId: 'doc-1',
    conversationKey: 'conv:abc123',
    route: '/app/abc123',
    generating: false,
    draft: '',
    text: '',
    userTurnCount: 0,
    userMessageKey: null,
    assistantTurnCount: 0,
    assistantMessageKey: null,
    composerReady: true,
    error: null,
    platformBlocked: false,
    gcbCodeBlocks: [],
  };

  const adapter: PlatformAdapter = {
    async snapshot() {
      return { ...snap };
    },
    async send(text): Promise<SendReceipt> {
      sentTexts.push(text);
      snap = {
        ...snap,
        userTurnCount: snap.userTurnCount + 1,
        generating: true,
      };
      return {
        ok: true,
        submittedAtMs: Date.now(),
        userMessageKey: `u-${snap.userTurnCount}`,
        assistantBaselineKey: snap.assistantMessageKey,
        assistantBaselineCount: snap.assistantTurnCount,
      };
    },
    async stopGeneration() {
      stopCalls += 1;
      snap = { ...snap, generating: false };
    },
    observe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    markTurnBaseline() {},
  };

  const emitCompleted = (text: string, key: string) => {
    snap = {
      ...snap,
      generating: false,
      text,
      assistantTurnCount: snap.assistantTurnCount + 1,
      assistantMessageKey: key,
    };
    for (const cb of listeners) {
      cb({ type: 'turn_completed', snapshot: { ...snap } });
    }
  };

  const setPartialStreaming = (text: string, key: string) => {
    snap = {
      ...snap,
      generating: true,
      text,
      displayProse: text,
      assistantTurnCount: snap.assistantTurnCount + 1,
      assistantMessageKey: key,
    };
  };

  return {
    adapter,
    sentTexts,
    getStopCalls: () => stopCalls,
    emitCompleted,
    setPartialStreaming,
  };
}

function makeUiController(): WorkbenchController {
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
    steerNow: vi.fn(async () => 'interrupted' as const),
    enqueueFollowUp: vi.fn(async () => undefined),
    deleteQueuedFollowUp: vi.fn(async () => undefined),
    restoreComposerImages: vi.fn(),
    steerQueuedFollowUp: vi.fn(async () => 'interrupted' as const),
    confirmSend: vi.fn(async () => undefined),
    decideApproval: vi.fn(async () => undefined),
    pause: vi.fn(async () => undefined),
    resume: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    requestCompaction: vi.fn(async () => '# handoff'),
    restoreLatestCheckpoint: vi.fn(async () => []),
  };
}

function makeDashboardState(overrides?: Partial<BridgeDashboardState>): BridgeDashboardState {
  return {
    hostConnected: true,
    hostError: null,
    hostInfo: {
      hostName: 'com.geminicoding.bridge',
      hostVersion: '0.1.0',
      protocolVersion: 1,
      os: 'windows',
      arch: 'x86_64',
      maxFrameBytes: 4 * 1024 * 1024,
      privilegeNotice: '以当前用户权限运行',
      capabilities: [],
    },
    workspaces: [
      {
        workspaceId: 'ws-1',
        name: 'gemini-coding-bridge',
        displayHint: 'e:\\winsegit\\gemini-coding-bridge',
        allowSendToGemini: true,
        lastUsedAtMs: Date.now(),
      },
    ],
    preferences: {
      mode: 'agent',
      approvalPolicy: 'ask',
      followUpBehavior: 'queue',
      autoSend: true,
      selectedWorkspaceId: 'ws-1',
      agentAllowedCommands: [],
      preferredPlatform: 'gemini',
    },
    activeTabGemini: {
      tabId: 1,
      platform: 'gemini',
      conversationKey: 'conv:abc123',
      documentId: 'doc-1',
      generating: true,
      hasDraft: false,
      boundToCurrentTab: true,
    },
    checkpoint: {
      sessionId: 's-1',
      projectName: 'gemini-coding-bridge',
      os: 'windows',
      platform: 'gemini',
      binding: {
        tabId: 1,
        documentId: 'doc-1',
        conversationKey: 'conv:abc123',
        route: '/app/abc123',
        workspaceId: 'ws-1',
      },
      mode: 'agent',
      approvalPolicy: 'ask',
      autoSend: true,
      state: 'WAIT_AI',
      round: 2,
      maxRounds: 50,
      requestId: 'r2',
      pendingOutboundText: null,
      pendingNextRequestId: null,
      pendingNextRound: null,
      pendingApproval: null,
      activeJobId: null,
      operations: [],
      recentSummary: '正在执行任务',
      modifiedFiles: [],
      testStatus: 'not_run',
      pauseReason: null,
      aiQuestion: null,
      finalSummary: null,
      logs: [],
      messages: [],
      steeringQueue: [],
      followUpQueue: [],
      updatedAtMs: Date.now(),
    },
    ...overrides,
  };
}

describe('1. Codex-style Approval Policy (Ask / Smart / Full access)', () => {
  it('classifies generic shell interpreter notice as safe while flagging destructive/network/install commands', () => {
    const safeCmd = {
      tool: 'run_command' as const,
      command: '[powershell] Set-Location extension; npm run typecheck',
      risks: ['使用脚本解释器 (powershell) 执行任意脚本'],
    };
    expect(extractSignificantRisks(safeCmd)).toEqual([]);
    expect(isHighRiskToolPreview(safeCmd)).toBe(false);
    expect(shouldAutoApprovePreview('ask', safeCmd)).toBe(false);
    expect(shouldAutoApprovePreview('smart', safeCmd)).toBe(true);
    expect(shouldAutoApprovePreview('full_access', safeCmd)).toBe(true);

    const riskyDelete = {
      tool: 'run_command' as const,
      command: '[powershell] rm -rf dist',
      risks: ['使用脚本解释器 (powershell) 执行任意脚本', '包含文件删除或不可逆重置操作'],
    };
    expect(extractSignificantRisks(riskyDelete)).toEqual(['包含文件删除或不可逆重置操作']);
    expect(isHighRiskToolPreview(riskyDelete)).toBe(true);
    expect(shouldAutoApprovePreview('smart', riskyDelete)).toBe(false);
    expect(shouldAutoApprovePreview('full_access', riskyDelete)).toBe(true);

    const riskyByPatternOnly = {
      tool: 'run_command' as const,
      command: 'git push origin main',
      risks: [],
    };
    expect(isHighRiskToolPreview(riskyByPatternOnly)).toBe(true);
    expect(shouldAutoApprovePreview('smart', riskyByPatternOnly)).toBe(false);
    expect(shouldAutoApprovePreview('full_access', riskyByPatternOnly)).toBe(true);
  });

  it('auto-approves tool calls in Full access and resolves an already-pending approval immediately when switched', async () => {
    // Case A: Full access from start -> no APPROVAL pause, still acquires approvalId & writes audit log
    const fa1 = makeFakeAdapter();
    const fh1 = makeFakeHost({
      previewCommand: '[powershell] rm -rf build',
      previewRisks: ['包含文件删除或不可逆重置操作'],
    });
    const rt1 = new AgentRuntime(fa1.adapter, fh1.host, new MemoryStore(), {
      aiPollIntervalMs: 5000,
      stopSettleDelayMs: 0,
    });
    await rt1.startTask({
      tabId: 1,
      workspaceId: 'ws-1',
      userTask: 'clean build',
      mode: 'agent',
      approvalPolicy: 'full_access',
      autoSend: true,
    });
    const sid1 = rt1.getCheckpoint()!.sessionId;
    fa1.emitCompleted(
      `\`\`\`gcb\n{"v":1,"type":"calls","session":"${sid1}","request":"r1","round":1,"calls":[{"id":"c1","name":"run_command","args":{"shell":"powershell","script":"rm -rf build"}}]}\n\`\`\``,
      'a-1',
    );
    await vi.waitFor(() => {
      expect(fh1.executedCalls.length).toBe(1);
    });
    expect(fh1.approvedCalls[0]?.decision).toBe('allow_once');
    expect(fh1.executedCalls[0]?.approvalId).toBe('apr-1');
    expect(
      rt1.getCheckpoint()!.logs.some((l) => l.kind === 'approval' && l.summary.includes('Full access')),
    ).toBe(true);
    rt1.dispose();

    // Case B: Starts in `ask` -> pauses in APPROVAL -> user switches to `full_access` -> auto-resolves immediately!
    const fa2 = makeFakeAdapter();
    const fh2 = makeFakeHost({
      previewCommand: '[powershell] Set-Location extension; npm test',
    });
    const rt2 = new AgentRuntime(fa2.adapter, fh2.host, new MemoryStore(), {
      aiPollIntervalMs: 5000,
      stopSettleDelayMs: 0,
    });
    await rt2.startTask({
      tabId: 1,
      workspaceId: 'ws-1',
      userTask: 'run tests',
      mode: 'agent',
      approvalPolicy: 'ask',
      autoSend: true,
    });
    const sid2 = rt2.getCheckpoint()!.sessionId;
    fa2.emitCompleted(
      `\`\`\`gcb\n{"v":1,"type":"calls","session":"${sid2}","request":"r1","round":1,"calls":[{"id":"c1","name":"run_command","args":{"shell":"powershell","script":"npm test"}}]}\n\`\`\``,
      'a-1',
    );
    await vi.waitFor(() => {
      expect(rt2.getCheckpoint()?.state).toBe('APPROVAL');
    });
    expect(fh2.executedCalls.length).toBe(0);

    await rt2.setPreferences({ approvalPolicy: 'full_access' });
    await vi.waitFor(() => {
      expect(fh2.executedCalls.length).toBe(1);
    });
    expect(rt2.getCheckpoint()?.pendingApproval).toBeNull();
    rt2.dispose();
  });

  it('renders Codex-style approval policy popover and quick Full access button on inline approval card', () => {
    document.body.innerHTML = '';
    const root = document.createElement('div');
    document.body.appendChild(root);
    const controller = makeUiController();
    const wb = mountWorkbenchApp(root, controller);

    const state = makeDashboardState();
    state.checkpoint!.state = 'APPROVAL';
    state.checkpoint!.pendingApproval = {
      callId: 'c1',
      operationId: 'op-1',
      toolName: 'run_command',
      args: { shell: 'powershell', script: 'npm install lodash' },
      preview: {
        operationId: 'op-1',
        tool: 'run_command',
        requiresApproval: true,
        summary: '执行 [powershell] npm install lodash',
        command: '[powershell] npm install lodash',
        cwd: '.',
        expectedHashes: [],
        risks: [
          '使用脚本解释器 (powershell) 执行任意脚本',
          '安装外部依赖包（可能触发安装钩子脚本）',
        ],
      },
    };
    wb.updateState(state);

    // Inline approval card shows significant risk & quick Full access button
    const card = root.querySelector('[data-testid="wb-inline-approval"]')!;
    expect(card.textContent).toContain('安装外部依赖包');
    const quickFullBtn = card.querySelector<HTMLButtonElement>(
      '[data-testid="wb-btn-approve-full-access"]',
    )!;
    expect(quickFullBtn).not.toBeNull();
    quickFullBtn.click();
    expect(controller.decideApproval).toHaveBeenCalledWith('allow_once', {
      setApprovalPolicy: 'full_access',
    });

    // Composer approval pill opens popover with 3 tiers
    const pill = root.querySelector<HTMLButtonElement>('[data-testid="wb-approval-policy-btn"]')!;
    expect(pill.textContent).toContain('每次询问');
    pill.click();

    const pop = document.querySelector('[data-testid="wb-approval-policy-menu"]')!;
    expect(pop).not.toBeNull();
    expect(pop.querySelector('[data-testid="wb-approval-policy-opt-ask"]')).not.toBeNull();
    expect(pop.querySelector('[data-testid="wb-approval-policy-opt-smart"]')).not.toBeNull();
    const fullOpt = pop.querySelector<HTMLButtonElement>(
      '[data-testid="wb-approval-policy-opt-full_access"]',
    )!;
    expect(fullOpt.classList.contains('is-danger')).toBe(true);
    fullOpt.click();

    expect(controller.updatePreferences).toHaveBeenCalledWith({ approvalPolicy: 'full_access' });
    expect(document.querySelector('[data-testid="wb-approval-policy-menu"]')).toBeNull();

    // When active policy is full_access, pill displays amber accent class and card hides duplicate button
    const fullState = makeDashboardState({
      preferences: { ...state.preferences, approvalPolicy: 'full_access' },
      checkpoint: state.checkpoint,
    });
    wb.updateState(fullState);
    const activePill = root.querySelector<HTMLButtonElement>('[data-testid="wb-approval-policy-btn"]')!;
    expect(activePill.classList.contains('is-full_access')).toBe(true);
    expect(activePill.textContent).toContain('Full access');
    expect(root.querySelector('[data-testid="wb-btn-approve-full-access"]')).toBeNull();
    // Split dropdown button stays available even in full_access (e.g. for flow_batch_run approvals)
    const fullMenuBtn = root.querySelector<HTMLButtonElement>('[data-testid="wb-btn-approve-menu"]')!;
    expect(fullMenuBtn).not.toBeNull();
    fullMenuBtn.click();
    const sessionOpt = document.querySelector<HTMLButtonElement>(
      '[data-testid="wb-btn-approve-opt-session"]',
    )!;
    expect(sessionOpt).not.toBeNull();
    expect(sessionOpt.textContent).toContain('本次会话内都允许');
    sessionOpt.click();
    expect(controller.decideApproval).toHaveBeenCalledWith('allow_session');

    root.remove();
  });

  it('allows approving all subsequent tool calls (including flow_batch_run) for the current session only via allow_session', async () => {
    const fa = makeFakeAdapter();
    const fh = makeFakeHost({
      previewRisks: ['该操作可能消耗 Google Flow 积分，请核对平台单价和项目累计限额'],
      requiresApproval: true,
    });
    const rt = new AgentRuntime(fa.adapter, fh.host, new MemoryStore(), {
      aiPollIntervalMs: 5000,
      stopSettleDelayMs: 0,
    });
    await rt.startTask({
      tabId: 1,
      workspaceId: 'ws-1',
      userTask: 'run flow batches',
      mode: 'agent',
      approvalPolicy: 'full_access',
      autoSend: true,
    });
    const sid = rt.getCheckpoint()!.sessionId;

    // Round 1: flow_batch_run still prompts in full_access until user grants session-wide allow
    fa.emitCompleted(
      `\`\`\`gcb\n{"v":1,"type":"calls","session":"${sid}","request":"r1","round":1,"calls":[{"id":"c1","name":"flow_batch_run","args":{"stage":"images","budget":{"candidatesPerShot":1,"imageRequests":1,"videoRequests":0}}}]}\n\`\`\``,
      'a-1',
    );
    await vi.waitFor(() => {
      expect(rt.getCheckpoint()?.state).toBe('APPROVAL');
    });
    expect(fh.executedCalls.length).toBe(0);

    // User picks "本次会话内都允许"
    await rt.decideApproval('allow_session');
    await vi.waitFor(() => {
      expect(fh.executedCalls.length).toBe(1);
      expect(rt.getCheckpoint()?.state).toBe('WAIT_AI');
      expect(rt.getCheckpoint()?.round).toBe(2);
    });
    expect(rt.getCheckpoint()?.sessionAllowAllApprovals).toBe(true);
    expect(rt.getCheckpoint()?.approvalPolicy).toBe('full_access');

    // Round 2: another flow_batch_run in the SAME session auto-approves without pausing
    fa.emitCompleted(
      `\`\`\`gcb\n{"v":1,"type":"calls","session":"${sid}","request":"r2","round":2,"calls":[{"id":"c2","name":"flow_batch_run","args":{"stage":"images","budget":{"candidatesPerShot":1,"imageRequests":2,"videoRequests":0}}}]}\n\`\`\``,
      'a-2',
    );
    await vi.waitFor(() => {
      expect(fh.executedCalls.length).toBe(2);
    });
    expect(fh.approvedCalls.length).toBe(2);
    expect(
      rt.getCheckpoint()!.logs.some((l) => l.kind === 'approval' && l.summary.includes('本次会话自动放行')),
    ).toBe(true);

    // Starting a brand-new session resets sessionAllowAllApprovals so it prompts again
    await rt.startTask({
      tabId: 1,
      workspaceId: 'ws-1',
      userTask: 'new flow session',
      mode: 'agent',
      approvalPolicy: 'full_access',
      autoSend: true,
    });
    const sid2 = rt.getCheckpoint()!.sessionId;
    expect(rt.getCheckpoint()?.sessionAllowAllApprovals).toBeUndefined();
    fa.emitCompleted(
      `\`\`\`gcb\n{"v":1,"type":"calls","session":"${sid2}","request":"r1","round":1,"calls":[{"id":"c1","name":"flow_batch_run","args":{"stage":"images","budget":{"candidatesPerShot":1,"imageRequests":1,"videoRequests":0}}}]}\n\`\`\``,
      'a-3',
    );
    await vi.waitFor(() => {
      expect(rt.getCheckpoint()?.state).toBe('APPROVAL');
    });
    expect(fh.executedCalls.length).toBe(2);

    rt.dispose();
  });
});

describe('2. Two-tier Hierarchical Gemini Model Picker', () => {
  it('preserves Thinking level submenu hierarchy across multi-pane DOM reads, hover inspection, flattened fallback, and selection', async () => {
    document.body.innerHTML = '';
    const switcher = document.createElement('bard-mode-switcher');
    const trigger = document.createElement('button');
    trigger.setAttribute('aria-haspopup', 'menu');
    const labelSpan = document.createElement('span');
    labelSpan.textContent = 'Neon High';
    trigger.appendChild(labelSpan);
    switcher.appendChild(trigger);
    document.body.appendChild(switcher);

    const overlay = document.createElement('div');
    overlay.className = 'cdk-overlay-container';
    document.body.appendChild(overlay);

    const mountSubmenuPane = () => {
      if (document.getElementById('mat-menu-panel-sub')) return;
      const pane2 = document.createElement('div');
      pane2.className = 'cdk-overlay-pane';
      const panel2 = document.createElement('div');
      panel2.id = 'mat-menu-panel-sub';
      panel2.className = 'mat-mdc-menu-panel';
      panel2.setAttribute('role', 'menu');
      for (const lv of [
        { label: 'Low', desc: 'Fast and efficient' },
        { label: 'Medium', desc: 'Balanced depth' },
        { label: 'High', desc: 'Extra thorough' },
      ]) {
        const b = document.createElement('button');
        b.className = 'mat-mdc-menu-item';
        b.setAttribute('role', 'menuitemradio');
        const t = document.createElement('span');
        t.className = 'gds-label-l';
        t.textContent = lv.label;
        const d = document.createElement('span');
        d.className = 'gds-body-s';
        d.textContent = lv.desc;
        b.append(t, d);
        if (labelSpan.textContent?.includes(lv.label)) {
          b.setAttribute('aria-checked', 'true');
        }
        b.addEventListener('click', () => {
          labelSpan.textContent = `Neon ${lv.label}`;
          overlay.innerHTML = '';
        });
        panel2.appendChild(b);
      }
      pane2.appendChild(panel2);
      overlay.appendChild(pane2);
    };

    const mountPrimaryPane = () => {
      overlay.innerHTML = '';
      const pane1 = document.createElement('div');
      pane1.className = 'cdk-overlay-pane';
      const panel1 = document.createElement('div');
      panel1.className = 'mat-mdc-menu-panel';
      panel1.setAttribute('role', 'menu');
      for (const m of [
        { label: 'Auto', desc: 'Adapts to your needs' },
        { label: 'Everyday help', desc: '4 Hydrogen' },
        { label: 'Deeper analysis', desc: '4 Neon' },
        { label: 'Code and complex work', desc: '4 Carbon' },
      ]) {
        const b = document.createElement('button');
        b.className = 'mat-mdc-menu-item';
        const t = document.createElement('span');
        t.className = 'gds-label-l';
        t.textContent = m.label;
        const d = document.createElement('span');
        d.className = 'gds-body-s';
        d.textContent = m.desc;
        b.append(t, d);
        panel1.appendChild(b);
      }
      const subTrig = document.createElement('button');
      subTrig.className = 'mat-mdc-menu-item mat-mdc-menu-item-submenu-trigger';
      subTrig.setAttribute('role', 'menuitem');
      subTrig.setAttribute('aria-haspopup', 'menu');
      subTrig.setAttribute('aria-controls', 'mat-menu-panel-sub');
      subTrig.textContent = 'Thinking level';
      subTrig.addEventListener('mouseenter', mountSubmenuPane);
      // Clicking when already opened via hover simulates Angular Material toggling closed
      subTrig.addEventListener('click', () => {
        const existing = document.getElementById('mat-menu-panel-sub');
        if (existing) existing.parentElement?.remove();
        else mountSubmenuPane();
      });
      panel1.appendChild(subTrig);
      pane1.appendChild(panel1);
      overlay.appendChild(pane1);
    };

    trigger.addEventListener('click', () => {
      if (overlay.childElementCount > 0) overlay.innerHTML = '';
      else mountPrimaryPane();
    });

    // A. Inspect when closed: opens via hover without double-toggling submenu closed
    const inspected = await inspectModelPickerWithMenu(document, 'gemini');
    expect(inspected.options.filter((o) => !o.submenuParent).map((o) => o.label)).toEqual([
      'Auto',
      'Everyday help',
      'Deeper analysis',
      'Code and complex work',
    ]);
    const subOpts = inspected.options.filter((o) => o.submenuParent === 'Thinking level');
    expect(subOpts.map((o) => [o.label, o.description, o.selected])).toEqual([
      ['Low', 'Fast and efficient', false],
      ['Medium', 'Balanced depth', false],
      ['High', 'Extra thorough', true],
    ]);

    // B. Reading while BOTH panes are already open on Gemini page must NOT flatten submenu options!
    mountPrimaryPane();
    mountSubmenuPane();
    const whileOpen = readModelPickerSnapshot(document, 'gemini');
    expect(whileOpen.options.filter((o) => !o.submenuParent).length).toBe(4);
    expect(whileOpen.options.filter((o) => o.submenuParent === 'Thinking level').length).toBe(3);
    overlay.innerHTML = '';

    // C. Selecting a thinking level updates trigger label & keeps submenu metadata
    const switched = await selectModelPickerOption(document, 'gemini', 'Medium', 'Thinking level');
    expect(switched.currentLabel).toBe('Neon Medium');
    expect(
      switched.options.find((o) => o.submenuParent === 'Thinking level' && o.label === 'Medium')
        ?.selected,
    ).toBe(true);

    // D. Defensive fallback normalizer groups flattened Thinking level items without hurting plain models
    const unflattened = normalizeModelPickerHierarchy(
      [
        { label: 'Auto', description: 'Adapts to your needs' },
        { label: 'Everyday help', description: '4 Hydrogen' },
        { label: 'Deeper analysis', description: '4 Neon', selected: true },
        { label: 'Low', description: 'Fast and efficient' },
        { label: 'Medium', description: 'Balanced depth' },
        { label: 'High', description: 'Extra thorough' },
      ],
      'Neon High',
    );
    expect(unflattened.filter((o) => !o.submenuParent).map((o) => o.label)).toEqual([
      'Auto',
      'Everyday help',
      'Deeper analysis',
    ]);
    expect(
      unflattened.filter((o) => o.submenuParent === 'Thinking level').map((o) => [o.label, o.selected]),
    ).toEqual([
      ['Low', false],
      ['Medium', false],
      ['High', true],
    ]);
    const plainModels = normalizeModelPickerHierarchy(
      [
        { label: 'Fast', selected: false },
        { label: 'Neon High', selected: true },
      ],
      'Neon High',
    );
    expect(plainModels.every((o) => !o.submenuParent)).toBe(true);
  });

  it('renders a two-tier floating popover in Workbench with Thinking level submenu and side selection', async () => {
    document.body.innerHTML = '';
    const root = document.createElement('div');
    document.body.appendChild(root);
    const wb = mountWorkbenchApp(root, makeUiController());
    wb.updateState(makeDashboardState());

    const selectModel = vi.fn(async () => ({
      currentLabel: 'Neon Medium',
      options: [
        { label: 'Auto', description: 'Adapts to your needs', selected: false },
        { label: 'Deeper analysis', description: '4 Neon', selected: true },
        { label: 'Low', description: 'Fast and efficient', submenuParent: 'Thinking level', selected: false },
        { label: 'Medium', description: 'Balanced depth', submenuParent: 'Thinking level', selected: true },
        { label: 'High', description: 'Extra thorough', submenuParent: 'Thinking level', selected: false },
      ],
    }));

    const picker = mountWorkbenchModelPicker(root, {
      fetchModelPicker: vi.fn(async () => ({
        currentLabel: 'Neon High',
        options: [
          { label: 'Auto', description: 'Adapts to your needs', selected: false },
          { label: 'Everyday help', description: '4 Hydrogen', selected: false },
          { label: 'Deeper analysis', description: '4 Neon', selected: true },
          { label: 'Code and complex work', description: '4 Carbon', selected: false },
          { label: 'Low', description: 'Fast and efficient', submenuParent: 'Thinking level', selected: false },
          { label: 'Medium', description: 'Balanced depth', submenuParent: 'Thinking level', selected: false },
          { label: 'High', description: 'Extra thorough', submenuParent: 'Thinking level', selected: true },
        ],
      })),
      selectModel,
    });

    const btn = root.querySelector<HTMLButtonElement>('[data-testid="wb-composer-model-btn"]')!;
    btn.click();

    await vi.waitFor(() => {
      expect(document.querySelectorAll('[data-testid="wb-composer-model-option"]').length).toBe(4);
    });
    // Submenu is closed until hovered/clicked (not flattened into main menu!)
    expect(document.querySelector('[data-testid="wb-composer-model-submenu"]')).toBeNull();

    const subTrigger = document.querySelector<HTMLButtonElement>(
      '[data-testid="wb-composer-model-submenu-trigger"]',
    )!;
    expect(subTrigger.textContent).toContain('Thinking level');
    expect(subTrigger.textContent).toContain('High');

    subTrigger.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
    const subMenu = document.querySelector('[data-testid="wb-composer-model-submenu"]')!;
    expect(subMenu).not.toBeNull();
    const subItems = Array.from(
      subMenu.querySelectorAll<HTMLButtonElement>('[data-testid="wb-composer-model-suboption"]'),
    );
    expect(subItems.map((el) => el.textContent)).toEqual([
      'LowFast and efficient',
      'MediumBalanced depth',
      '✓HighExtra thorough',
    ]);

    subItems[1]!.click();
    expect(selectModel).toHaveBeenCalledWith('Medium', 'Thinking level');
    expect(document.querySelector('[data-testid="wb-composer-model-menu"]')).toBeNull();
    expect(document.querySelector('[data-testid="wb-composer-model-submenu"]')).toBeNull();

    await vi.waitFor(() => {
      expect(btn.textContent).toContain('Neon Medium');
    });

    picker.dispose();
    root.remove();
  });

  it('allows changing models mid-run when page trigger is disabled, persists state, and auto-restores on re-init', async () => {
    document.body.innerHTML = '';
    window.localStorage.clear();

    // 1. Adapter-level disabled trigger detection & ensureModelSelectionApplied
    const disabledBtn = document.createElement('button');
    disabledBtn.className = 'input-area-switch';
    disabledBtn.disabled = true;
    disabledBtn.textContent = 'Auto';
    document.body.appendChild(disabledBtn);

    const disabledSnap = readModelPickerSnapshot(document, 'gemini');
    expect(disabledSnap.currentLabel).toBe('Auto');
    expect(disabledSnap.triggerDisabled).toBe(true);

    const skippedApply = await ensureModelSelectionApplied(document, 'gemini', {
      currentLabel: 'Neon High',
      primaryLabel: 'Deeper analysis',
      submenuParent: 'Thinking level',
      submenuLabel: 'High',
    });
    expect(skippedApply.applied).toBe(false);
    expect(skippedApply.triggerDisabled).toBe(true);
    disabledBtn.remove();

    // 2. Workbench UI mid-run switch: optimistic update + pending badge + auto-flush when unlocked
    const root = document.createElement('div');
    document.body.appendChild(root);
    const wb = mountWorkbenchApp(root, makeUiController());
    wb.updateState(makeDashboardState());

    const fullOptions = [
      { label: 'Auto', description: 'Adapts to your needs', selected: true },
      { label: 'Deeper analysis', description: '4 Neon', selected: false },
      { label: 'Low', description: 'Fast and efficient', submenuParent: 'Thinking level', selected: false },
      { label: 'High', description: 'Extra thorough', submenuParent: 'Thinking level', selected: true },
    ];

    let pageLocked = true;
    const onSelectionChanged = vi.fn();
    const selectModel = vi.fn(async (label: string) => {
      if (pageLocked) {
        return {
          currentLabel: 'Auto',
          options: fullOptions,
          applied: false,
          triggerDisabled: true,
        };
      }
      return {
        currentLabel: label === 'Deeper analysis' ? 'Neon High' : label,
        options: fullOptions.map((o) => (!o.submenuParent ? { ...o, selected: o.label === label } : o)),
        applied: true,
        triggerDisabled: false,
      };
    });
    const applyModelSelection = vi.fn(async (sel: { currentLabel: string }) => {
      if (pageLocked) {
        return { currentLabel: 'Auto', options: [], applied: false, triggerDisabled: true };
      }
      return {
        currentLabel: sel.currentLabel === 'Deeper analysis' ? 'Neon High' : sel.currentLabel,
        options: fullOptions.map((o) =>
          !o.submenuParent ? { ...o, selected: o.label === 'Deeper analysis' } : o,
        ),
        applied: true,
        triggerDisabled: false,
      };
    });

    const picker = mountWorkbenchModelPicker(root, {
      fetchModelPicker: vi.fn(async () => ({ currentLabel: 'Auto', options: fullOptions })),
      selectModel,
      applyModelSelection,
      onSelectionChanged,
    });

    const btn = root.querySelector<HTMLButtonElement>('[data-testid="wb-composer-model-btn"]')!;
    btn.click();
    await vi.waitFor(() => {
      expect(document.querySelectorAll('[data-testid="wb-composer-model-option"]').length).toBe(2);
    });

    const opts = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[data-testid="wb-composer-model-option"]'),
    );
    opts[1]!.click();

    await vi.waitFor(() => {
      expect(btn.textContent).toContain('Neon High');
      expect(btn.textContent).not.toContain('Deeper analysis');
      expect(btn.classList.contains('has-pending-model')).toBe(true);
    });
    expect(onSelectionChanged).toHaveBeenCalledWith(
      expect.objectContaining({
        currentLabel: 'Neon High',
        primaryLabel: 'Deeper analysis',
        submenuParent: 'Thinking level',
        submenuLabel: 'High',
      }),
      'user',
    );

    // Host page unlocks after turn finishes -> queued model selection flushes automatically
    pageLocked = false;
    picker.updateSnapshot({ currentLabel: 'Auto', options: [], triggerDisabled: false });
    await vi.waitFor(() => {
      expect(applyModelSelection).toHaveBeenCalledTimes(1);
      expect(btn.classList.contains('has-pending-model')).toBe(false);
      expect(btn.textContent).toContain('Neon High');
    });
    picker.dispose();
    root.remove();

    // 3. Persistence across saveWorkbenchUiState + auto-restore on fresh Workbench init
    patchWorkbenchUiState({
      selectedModelByPlatform: {
        gemini: {
          currentLabel: 'Neon High',
          primaryLabel: 'Deeper analysis',
          submenuParent: 'Thinking level',
          submenuLabel: 'High',
        },
      },
      cachedModelOptionsByPlatform: { gemini: fullOptions },
    });
    // Saving unrelated UI state must preserve model persistence fields
    saveWorkbenchUiState({ rightTab: 'diff', showRight: true });
    const loaded = loadWorkbenchUiStateSync();
    expect(loaded.selectedModelByPlatform?.gemini?.currentLabel).toBe('Neon High');
    expect(loaded.cachedModelOptionsByPlatform?.gemini?.length).toBe(4);

    const root2 = document.createElement('div');
    document.body.appendChild(root2);
    const wb2 = mountWorkbenchApp(root2, makeUiController());
    wb2.updateState(makeDashboardState());
    const restoreApply = vi.fn(async () => ({
      currentLabel: 'Neon High',
      options: fullOptions,
      applied: true,
      triggerDisabled: false,
    }));
    const picker2 = mountWorkbenchModelPicker(
      root2,
      {
        fetchModelPicker: vi.fn(async () => ({
          currentLabel: 'Auto',
          options: fullOptions,
          triggerDisabled: false,
        })),
        selectModel: vi.fn(async () => null),
        applyModelSelection: restoreApply,
      },
      document,
      {
        initialSelection: loaded.selectedModelByPlatform?.gemini ?? null,
        initialOptions: loaded.cachedModelOptionsByPlatform?.gemini,
      },
    );

    const btn2 = root2.querySelector<HTMLButtonElement>('[data-testid="wb-composer-model-btn"]')!;
    expect(btn2.textContent).toContain('Neon High');

    picker2.refreshNow({ restoreSaved: true });
    await vi.waitFor(() => {
      expect(restoreApply).toHaveBeenCalledWith(
        expect.objectContaining({
          currentLabel: 'Neon High',
          primaryLabel: 'Deeper analysis',
          submenuParent: 'Thinking level',
          submenuLabel: 'High',
        }),
      );
    });

    picker2.dispose();
    root2.remove();
  });

  it('switches Thinking level reliably with delayed hover, footer trigger, already-open panes, and skips redundant primary re-click', async () => {
    document.body.innerHTML = '';
    const switcher = document.createElement('bard-mode-switcher');
    const trigger = document.createElement('button');
    trigger.setAttribute('aria-haspopup', 'menu');
    const nameSpan = document.createElement('span');
    nameSpan.textContent = 'Neon';
    const levelSpan = document.createElement('span');
    levelSpan.textContent = '';
    trigger.append(nameSpan, levelSpan);
    switcher.appendChild(trigger);
    document.body.appendChild(switcher);

    const overlay = document.createElement('div');
    overlay.className = 'cdk-overlay-container';
    document.body.appendChild(overlay);

    let subTriggerClicks = 0;
    let primaryModelClicks = 0;
    let currentLevel = 'Medium';

    const mountSubPane = () => {
      if (document.getElementById('thinking-sub-panel')) return;
      const pane2 = document.createElement('div');
      pane2.className = 'cdk-overlay-pane';
      const panel2 = document.createElement('div');
      panel2.id = 'thinking-sub-panel';
      panel2.className = 'mat-mdc-menu-panel';
      panel2.setAttribute('role', 'menu');
      for (const lv of [
        { label: 'Low', desc: 'Fast and efficient' },
        { label: 'Medium', desc: 'Balanced depth' },
        { label: 'High', desc: 'Extra thorough' },
      ]) {
        const b = document.createElement('button');
        b.className = 'mat-mdc-menu-item';
        b.setAttribute('role', 'menuitemradio');
        if (currentLevel === lv.label) b.setAttribute('aria-checked', 'true');
        const t = document.createElement('span');
        t.className = 'gds-label-l';
        t.textContent = lv.label;
        const d = document.createElement('span');
        d.className = 'gds-body-s';
        d.textContent = lv.desc;
        b.append(t, d);
        b.addEventListener('click', () => {
          currentLevel = lv.label;
          // Mirror Gemini: default "Medium" displays as "Neon", non-default displays "Neon High" / "Neon Low"
          levelSpan.textContent = lv.label === 'Medium' ? '' : lv.label;
          overlay.innerHTML = '';
        });
        panel2.appendChild(b);
      }
      pane2.appendChild(panel2);
      overlay.appendChild(pane2);
    };

    const mountPrimaryPane = () => {
      overlay.innerHTML = '';
      const pane1 = document.createElement('div');
      pane1.className = 'cdk-overlay-pane';
      const panel1 = document.createElement('div');
      panel1.className = 'mat-mdc-menu-panel';
      panel1.setAttribute('role', 'menu');
      const content = document.createElement('div');
      content.className = 'mat-mdc-menu-content';
      for (const m of [
        { label: 'Auto', desc: 'Adapts to your needs' },
        { label: 'Deeper analysis', desc: '4 Neon' },
      ]) {
        const b = document.createElement('button');
        b.className = 'mat-mdc-menu-item';
        const t = document.createElement('span');
        t.className = 'gds-label-l';
        t.textContent = m.label;
        const d = document.createElement('span');
        d.className = 'gds-body-s';
        d.textContent = m.desc;
        b.append(t, d);
        b.addEventListener('click', () => {
          primaryModelClicks += 1;
          nameSpan.textContent = m.label === 'Auto' ? 'Auto' : 'Neon';
          levelSpan.textContent = '';
          overlay.innerHTML = '';
        });
        content.appendChild(b);
      }
      panel1.appendChild(content);

      // Footer container outside `.mat-mdc-menu-content` with delayed hover submenu (130ms > old 80ms!)
      // Clicking collapses the entire menu, simulating Angular Material wrapped-item bug.
      const footer = document.createElement('div');
      footer.className = 'mode-menu-footer';
      const subBtn = document.createElement('button');
      subBtn.setAttribute('aria-haspopup', 'menu');
      subBtn.setAttribute('aria-controls', 'thinking-sub-panel');
      subBtn.textContent = 'Thinking level';
      let hoverTimer: ReturnType<typeof setTimeout> | null = null;
      subBtn.addEventListener('mouseenter', () => {
        if (hoverTimer) return;
        hoverTimer = setTimeout(() => {
          hoverTimer = null;
          if (subBtn.isConnected) mountSubPane();
        }, 130);
      });
      subBtn.addEventListener('click', () => {
        subTriggerClicks += 1;
        if (hoverTimer) {
          clearTimeout(hoverTimer);
          hoverTimer = null;
        }
        overlay.innerHTML = '';
      });
      footer.appendChild(subBtn);
      panel1.appendChild(footer);
      pane1.appendChild(panel1);
      overlay.appendChild(pane1);
    };

    trigger.addEventListener('click', () => {
      if (overlay.childElementCount > 0) overlay.innerHTML = '';
      else mountPrimaryPane();
    });

    // A. Delayed hover (130ms) opens submenu cleanly without destructive premature click
    const toHigh = await selectModelPickerOption(document, 'gemini', 'High', 'Thinking level');
    expect(toHigh.applied).toBe(true);
    expect(toHigh.currentLabel).toBe('Neon High');
    expect(subTriggerClicks).toBe(0);
    expect(
      toHigh.options.find((o) => o.submenuParent === 'Thinking level' && o.label === 'High')
        ?.selected,
    ).toBe(true);

    // B. Already-open two-pane DOM does NOT exclude submenu options via `excludeEls`
    mountPrimaryPane();
    mountSubPane();
    const toLow = await selectModelPickerOption(document, 'gemini', 'Low', 'Thinking level');
    expect(toLow.applied).toBe(true);
    expect(toLow.currentLabel).toBe('Neon Low');

    // C. Switching to default "Medium" (where trigger omits level suffix -> "Neon") matches when trusting page options
    const toMedium = await selectModelPickerOption(document, 'gemini', 'Medium', 'Thinking level');
    expect(toMedium.applied).toBe(true);
    expect(toMedium.currentLabel).toBe('Neon');
    expect(
      doesModelLabelMatchSelection(
        'Neon',
        {
          currentLabel: 'Neon',
          primaryLabel: 'Deeper analysis',
          submenuParent: 'Thinking level',
          submenuLabel: 'Medium',
        },
        toMedium.options,
        { trustOptionSelection: true },
      ),
    ).toBe(true);
    expect(
      doesModelLabelMatchSelection(
        'Neon',
        {
          currentLabel: 'Neon High',
          primaryLabel: 'Deeper analysis',
          submenuParent: 'Thinking level',
          submenuLabel: 'High',
        },
        toMedium.options,
        { trustOptionSelection: true },
      ),
    ).toBe(false);

    // D. ensureModelSelectionApplied skips redundant primary model click when already on "Neon"
    primaryModelClicks = 0;
    const ensured = await ensureModelSelectionApplied(document, 'gemini', {
      currentLabel: 'Neon High',
      primaryLabel: 'Deeper analysis',
      submenuParent: 'Thinking level',
      submenuLabel: 'High',
    });
    expect(ensured.applied).toBe(true);
    expect(ensured.currentLabel).toBe('Neon High');
    expect(primaryModelClicks).toBe(0);

    // E. Stealth overlay uses near-zero transition duration so animationend still fires
    let capturedStealthCss = '';
    const origClick = trigger.onclick;
    trigger.addEventListener(
      'click',
      () => {
        capturedStealthCss = document.getElementById('gcb-stealth-model-overlay-style')?.textContent ?? '';
      },
      { once: true },
    );
    await inspectModelPickerWithMenu(document, 'gemini');
    expect(capturedStealthCss).toContain('0.01ms');
    expect(capturedStealthCss).not.toContain('animation: none');
    trigger.onclick = origClick;
  });

  it('splits model name and thinking level for Gemini-style two-tone typography and updates optimistically from bare labels', async () => {
    // 1. Display label splitter cases
    expect(splitModelDisplayLabel('Neon High')).toEqual({ modelName: 'Neon', thinkingLevel: 'High' });
    expect(splitModelDisplayLabel('Neon Extra high')).toEqual({
      modelName: 'Neon',
      thinkingLevel: 'Extra high',
    });
    expect(splitModelDisplayLabel('2.5 Pro Low')).toEqual({
      modelName: '2.5 Pro',
      thinkingLevel: 'Low',
    });
    expect(splitModelDisplayLabel('Neon 高')).toEqual({ modelName: 'Neon', thinkingLevel: '高' });
    expect(splitModelDisplayLabel('Neon高')).toEqual({ modelName: 'Neon', thinkingLevel: '高' });
    expect(splitModelDisplayLabel('Neon超高')).toEqual({ modelName: 'Neon', thinkingLevel: '超高' });
    expect(splitModelDisplayLabel('Auto')).toEqual({ modelName: 'Auto', thinkingLevel: null });
    expect(splitModelDisplayLabel('运行中')).toEqual({ modelName: '运行中', thinkingLevel: null });

    // 2. Workbench button renders distinct model name & thinking level spans and resists stale mid-flight snapshots
    document.body.innerHTML = '';
    const root = document.createElement('div');
    document.body.appendChild(root);
    const wb = mountWorkbenchApp(root, makeUiController());
    wb.updateState(makeDashboardState());

    const baseOptions = [
      { label: 'Auto', description: 'Adapts to your needs', selected: false },
      { label: 'Deeper analysis', description: '4 Neon', selected: true },
      { label: 'Low', description: 'Fast and efficient', submenuParent: 'Thinking level', selected: false },
      { label: 'Medium', description: 'Balanced depth', submenuParent: 'Thinking level', selected: true },
      { label: 'High', description: 'Extra thorough', submenuParent: 'Thinking level', selected: false },
    ];

    let resolveSelect!: (snap: {
      currentLabel: string;
      options: typeof baseOptions;
      applied: boolean;
    }) => void;
    const selectModel = vi.fn(
      () =>
        new Promise<{ currentLabel: string; options: typeof baseOptions; applied: boolean }>(
          (resolvePromise) => {
            resolveSelect = resolvePromise;
          },
        ),
    );

    const picker = mountWorkbenchModelPicker(root, {
      fetchModelPicker: vi.fn(async () => ({
        currentLabel: 'Neon',
        options: baseOptions,
      })),
      selectModel,
    });

    const btn = root.querySelector<HTMLButtonElement>('[data-testid="wb-composer-model-btn"]')!;
    btn.click();
    await vi.waitFor(() => {
      expect(document.querySelector('[data-testid="wb-composer-model-submenu-trigger"]')).not.toBeNull();
    });

    // Bare "Neon" has only name span, no thinking level span
    expect(btn.querySelector('.wb-composer-model-name')?.textContent).toBe('Neon');
    expect(btn.querySelector('.wb-composer-model-level')).toBeNull();

    const subTrig = document.querySelector<HTMLButtonElement>(
      '[data-testid="wb-composer-model-submenu-trigger"]',
    )!;
    subTrig.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
    const highItem = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[data-testid="wb-composer-model-suboption"]'),
    ).find((el) => el.textContent?.includes('High'))!;
    highItem.click();

    // Immediately shows optimistic "Neon High" with Gemini-style separate name & level spans
    expect(btn.querySelector('.wb-composer-model-name')?.textContent).toBe('Neon');
    expect(btn.querySelector('.wb-composer-model-level')?.textContent).toBe('High');
    expect(btn.textContent).toContain('Neon High');

    // A stale 1200ms poller snapshot arriving mid-flight must NOT overwrite the optimistic "Neon High"
    picker.updateSnapshot({ currentLabel: 'Neon', options: [] });
    expect(btn.querySelector('.wb-composer-model-name')?.textContent).toBe('Neon');
    expect(btn.querySelector('.wb-composer-model-level')?.textContent).toBe('High');

    resolveSelect({
      currentLabel: 'Neon High',
      options: baseOptions.map((o) =>
        o.submenuParent ? { ...o, selected: o.label === 'High' } : o,
      ),
      applied: true,
    });
    await vi.waitFor(() => {
      expect(btn.classList.contains('gcb-ux-pending')).toBe(false);
    });
    expect(btn.classList.contains('has-pending-model')).toBe(false);
    expect(btn.querySelector('.wb-composer-model-name')?.textContent).toBe('Neon');
    expect(btn.querySelector('.wb-composer-model-level')?.textContent).toBe('High');

    // 3. CSS defines Gemini-inspired two-tone hierarchy (stronger name vs lighter muted thinking level)
    const css = readFileSync(resolve(__dirname, '../entrypoints/workbench/ux-polish.css'), 'utf-8');
    expect(css).toContain('.wb-composer-model-name');
    expect(css).toContain('.wb-composer-model-level');
    expect(css).toContain('font-weight: 550;');
    expect(css).toContain('font-weight: 400;');

    picker.dispose();
    root.remove();
  });

  it('consistently displays canonical model names (Neon High, Carbon High, Hydrogen High, Auto) instead of task menu titles', async () => {
    const options = [
      { label: 'Auto', description: 'Adapts to your needs', selected: false },
      { label: 'Everyday help', description: '4 Hydrogen', selected: false },
      { label: 'Deeper analysis', description: '4 Neon', selected: true },
      { label: 'Code and complex work', description: '4 Carbon', selected: false },
      { label: 'Low', description: 'Fast and efficient', submenuParent: 'Thinking level', selected: false },
      { label: 'Medium', description: 'Balanced depth', submenuParent: 'Thinking level', selected: false },
      { label: 'High', description: 'Extra thorough', submenuParent: 'Thinking level', selected: true },
    ];

    expect(extractModelShortNameFromOption({ label: 'Deeper analysis', description: '4 Neon' })).toBe('Neon');
    expect(extractModelShortNameFromOption({ label: 'Code and complex work', description: '4 Carbon' })).toBe('Carbon');
    expect(extractModelShortNameFromOption({ label: 'Everyday help', description: '4 Hydrogen' })).toBe('Hydrogen');
    expect(extractModelShortNameFromOption({ label: 'Auto', description: 'Adapts to your needs' })).toBe('Auto');
    expect(extractModelShortNameFromOption({ label: 'Gemini 2.5 Pro', description: '2.5 Pro' })).toBe('Gemini 2.5 Pro');

    expect(resolveModelDisplayLabel('Deeper analysis High', options, 'High')).toEqual({
      modelName: 'Neon',
      thinkingLevel: 'High',
    });
    expect(resolveModelDisplayLabel('Code and complex work', options, 'High')).toEqual({
      modelName: 'Carbon',
      thinkingLevel: 'High',
    });
    expect(resolveModelDisplayLabel('Everyday help High', options, 'High')).toEqual({
      modelName: 'Hydrogen',
      thinkingLevel: 'High',
    });
    expect(resolveModelDisplayLabel('Auto', options, 'High')).toEqual({
      modelName: 'Auto',
      thinkingLevel: null,
    });

    document.body.innerHTML = '';
    const root = document.createElement('div');
    document.body.appendChild(root);
    const wb = mountWorkbenchApp(root, makeUiController());
    wb.updateState(makeDashboardState());

    const selectModel = vi.fn(async () => ({
      currentLabel: 'Neon High',
      options,
      applied: false,
      triggerDisabled: true,
    }));
    const picker = mountWorkbenchModelPicker(
      root,
      {
        fetchModelPicker: vi.fn(async () => ({
          currentLabel: 'Neon High',
          options,
        })),
        selectModel,
      },
      document,
      {
        initialSelection: {
          currentLabel: 'Deeper analysis High',
          primaryLabel: 'Deeper analysis',
          submenuParent: 'Thinking level',
          submenuLabel: 'High',
          updatedAtMs: Date.now(),
        },
        initialOptions: options,
      },
    );

    const btn = root.querySelector<HTMLButtonElement>('[data-testid="wb-composer-model-btn"]')!;
    // Even when persisted selection had a task title, the pill renders canonical "Neon High"
    expect(btn.querySelector('.wb-composer-model-name')?.textContent).toBe('Neon');
    expect(btn.querySelector('.wb-composer-model-level')?.textContent).toBe('High');
    expect(btn.textContent).not.toContain('Deeper analysis');

    // Switching to "Code and complex work" (4 Carbon) while locked shows "Carbon High" immediately
    btn.click();
    await vi.waitFor(() => {
      expect(document.querySelectorAll('[data-testid="wb-composer-model-option"]').length).toBe(4);
    });
    const carbonOpt = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[data-testid="wb-composer-model-option"]'),
    ).find((el) => el.textContent?.includes('4 Carbon'))!;
    carbonOpt.click();

    await vi.waitFor(() => {
      expect(btn.classList.contains('has-pending-model')).toBe(true);
    });
    expect(btn.querySelector('.wb-composer-model-name')?.textContent).toBe('Carbon');
    expect(btn.querySelector('.wb-composer-model-level')?.textContent).toBe('High');
    expect(btn.textContent).not.toContain('Code and complex work');
    expect(btn.title).toContain('Carbon High');
    expect(selectModel).toHaveBeenCalledWith('Code and complex work');

    // Switching to "Auto" shows "Auto" without trailing thinking level
    btn.click();
    const autoOpt = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[data-testid="wb-composer-model-option"]'),
    ).find((el) => el.textContent?.includes('Auto'))!;
    autoOpt.click();
    await vi.waitFor(() => {
      expect(btn.querySelector('.wb-composer-model-name')?.textContent).toBe('Auto');
    });
    expect(btn.querySelector('.wb-composer-model-level')).toBeNull();

    picker.dispose();
    root.remove();
  });

  it('extracts unversioned and badge-prefixed model names (Neon, Carbon, New · Helium) instead of task descriptions', async () => {
    const options = [
      { label: 'Auto', description: 'Adapts to your needs', selected: false },
      { label: 'Everyday help', description: 'New · Helium', selected: false },
      { label: 'Deeper analysis', description: 'Neon', selected: true },
      { label: 'Code & complex work', description: 'Carbon', selected: false },
      { label: 'Low', description: 'Fast and efficient', submenuParent: 'Thinking level', selected: false },
      { label: 'Medium', description: 'Balanced depth', submenuParent: 'Thinking level', selected: false },
      { label: 'High', description: 'Extra thorough', submenuParent: 'Thinking level', selected: true },
    ];

    expect(extractModelShortNameFromOption({ label: 'Deeper analysis', description: 'Neon' })).toBe('Neon');
    expect(extractModelShortNameFromOption({ label: 'Code & complex work', description: 'Carbon' })).toBe('Carbon');
    expect(extractModelShortNameFromOption({ label: 'Everyday help', description: 'New · Helium' })).toBe('Helium');
    expect(extractModelShortNameFromOption({ label: '日常协助', description: '新 · Helium' })).toBe('Helium');
    expect(extractModelShortNameFromOption({ label: '深度分析', description: 'Neon' })).toBe('Neon');
    expect(extractModelShortNameFromOption({ label: 'Auto', description: 'Adapts to your needs' })).toBe('Auto');
    expect(extractModelShortNameFromOption({ label: 'Fast', description: 'Answers quickly' })).toBe('Fast');
    expect(extractModelShortNameFromOption({ label: 'Pro', description: '深度推理' })).toBe('Pro');
    expect(extractModelShortNameFromOption({ label: 'GPT-5', description: 'Recommended' })).toBe('GPT-5');
    expect(extractModelShortNameFromOption({ label: 'GPT-5.2', description: 'Flagship model' })).toBe('GPT-5.2');
    expect(extractModelShortNameFromOption({ label: 'Low', description: 'Fast and efficient' })).toBe('Low');

    expect(resolveModelDisplayLabel('Deeper analysis High', options, 'High')).toEqual({
      modelName: 'Neon',
      thinkingLevel: 'High',
    });
    expect(resolveModelDisplayLabel('Everyday help High', options, 'High')).toEqual({
      modelName: 'Helium',
      thinkingLevel: 'High',
    });
    expect(resolveModelDisplayLabel('Code & complex work', options, 'High')).toEqual({
      modelName: 'Carbon',
      thinkingLevel: 'High',
    });
    expect(resolveModelDisplayLabel('Helium High', options, 'High')).toEqual({
      modelName: 'Helium',
      thinkingLevel: 'High',
    });

    document.body.innerHTML = '';
    const root = document.createElement('div');
    document.body.appendChild(root);
    const wb = mountWorkbenchApp(root, makeUiController());
    wb.updateState(makeDashboardState());

    const selectModel = vi.fn(async (label: string) => ({
      currentLabel:
        label === 'Everyday help'
          ? 'Everyday help High'
          : label === 'Code & complex work'
            ? 'Code & complex work High'
            : label,
      options: options.map((o) =>
        o.submenuParent ? o : { ...o, selected: o.label === label },
      ),
      applied: true,
    }));
    const onSelectionChanged = vi.fn();
    const picker = mountWorkbenchModelPicker(
      root,
      {
        fetchModelPicker: vi.fn(async () => ({
          currentLabel: 'Deeper analysis High',
          options,
        })),
        selectModel,
        onSelectionChanged,
      },
      document,
      {
        initialSelection: {
          currentLabel: 'Deeper analysis High',
          primaryLabel: 'Deeper analysis',
          submenuParent: 'Thinking level',
          submenuLabel: 'High',
          updatedAtMs: Date.now(),
        },
        initialOptions: options,
      },
    );

    const btn = root.querySelector<HTMLButtonElement>('[data-testid="wb-composer-model-btn"]')!;
    expect(btn.querySelector('.wb-composer-model-name')?.textContent).toBe('Neon');
    expect(btn.querySelector('.wb-composer-model-level')?.textContent).toBe('High');
    expect(btn.textContent).not.toContain('Deeper analysis');
    expect(picker.getCurrentDisplayLabel()).toBe('Neon High');
    expect(picker.getDesiredSelection()?.currentLabel).toBe('Neon High');

    btn.click();
    await vi.waitFor(() => {
      expect(document.querySelectorAll('[data-testid="wb-composer-model-option"]').length).toBe(4);
    });
    const heliumOpt = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[data-testid="wb-composer-model-option"]'),
    ).find((el) => el.textContent?.includes('New · Helium'))!;
    heliumOpt.click();

    await vi.waitFor(() => {
      expect(btn.querySelector('.wb-composer-model-name')?.textContent).toBe('Helium');
    });
    expect(btn.querySelector('.wb-composer-model-level')?.textContent).toBe('High');
    expect(btn.textContent).not.toContain('Everyday help');
    expect(onSelectionChanged).toHaveBeenCalledWith(
      expect.objectContaining({
        currentLabel: 'Helium High',
        primaryLabel: 'Everyday help',
        submenuLabel: 'High',
      }),
      'user',
    );

    picker.dispose();
    root.remove();
  });

  it('shows dismissible floating notice when model changes during an active task and clears it when task ends or context switches', async () => {
    const options = [
      { label: 'Auto', description: 'Adapts to your needs', selected: false },
      { label: 'Everyday help', description: '4 Hydrogen', selected: false },
      { label: 'Deeper analysis', description: '4 Neon', selected: true },
      { label: 'Code and complex work', description: '4 Carbon', selected: false },
      { label: 'Low', description: 'Fast and efficient', submenuParent: 'Thinking level', selected: false },
      { label: 'High', description: 'Extra thorough', submenuParent: 'Thinking level', selected: true },
    ];

    document.body.innerHTML = '';
    const root = document.createElement('div');
    document.body.appendChild(root);
    const wb = mountWorkbenchApp(root, makeUiController());
    wb.updateState(makeDashboardState());

    let pageLocked = false;
    const selectModel = vi.fn(async (label: string) => ({
      currentLabel: pageLocked ? 'Neon High' : label === 'Code and complex work' ? 'Carbon High' : label,
      options,
      applied: !pageLocked,
      triggerDisabled: pageLocked,
    }));
    const picker = mountWorkbenchModelPicker(
      root,
      {
        fetchModelPicker: vi.fn(async () => ({ currentLabel: 'Neon High', options })),
        selectModel,
      },
      document,
      {
        initialSelection: {
          currentLabel: 'Neon High',
          primaryLabel: 'Deeper analysis',
          submenuParent: 'Thinking level',
          submenuLabel: 'High',
          updatedAtMs: Date.now(),
        },
        initialOptions: options,
      },
    );

    const btn = root.querySelector<HTMLButtonElement>('[data-testid="wb-composer-model-btn"]')!;

    // 1. Idle task: switching model does NOT show the mid-run notice
    picker.setTaskRunning(false, 'gemini:1:conv:a');
    btn.click();
    await vi.waitFor(() => {
      expect(document.querySelectorAll('[data-testid="wb-composer-model-option"]').length).toBe(4);
    });
    Array.from(document.querySelectorAll<HTMLButtonElement>('[data-testid="wb-composer-model-option"]'))
      .find((el) => el.textContent?.includes('4 Carbon'))!
      .click();
    await vi.waitFor(() => {
      expect(selectModel).toHaveBeenCalledWith('Code and complex work');
    });
    expect(root.querySelector('[data-testid="wb-model-switch-notice"]')).toBeNull();

    // 2. Active task: re-selecting the already active model does NOT show the notice
    picker.setTaskRunning(true, 'gemini:1:conv:a');
    btn.click();
    Array.from(document.querySelectorAll<HTMLButtonElement>('[data-testid="wb-composer-model-option"]'))
      .find((el) => el.textContent?.includes('4 Carbon'))!
      .click();
    await vi.waitFor(() => {
      expect(selectModel).toHaveBeenCalledTimes(2);
    });
    expect(root.querySelector('[data-testid="wb-model-switch-notice"]')).toBeNull();

    // 3. Active task: switching to a different model displays the notice inside .wb-stream-wrap
    pageLocked = true;
    btn.click();
    Array.from(document.querySelectorAll<HTMLButtonElement>('[data-testid="wb-composer-model-option"]'))
      .find((el) => el.textContent?.includes('4 Hydrogen'))!
      .click();
    const notice = root.querySelector<HTMLElement>('[data-testid="wb-model-switch-notice"]')!;
    expect(notice).not.toBeNull();
    expect(notice.parentElement?.classList.contains('wb-stream-wrap')).toBe(true);
    expect(notice.textContent).toContain(MID_RUN_MODEL_SWITCH_NOTICE_TEXT);
    expect(notice.querySelector('.wb-model-switch-notice-icon')).not.toBeNull();

    // 4. Close button dismisses the notice
    const closeBtn = notice.querySelector<HTMLButtonElement>('[data-testid="wb-model-switch-notice-close"]')!;
    closeBtn.click();
    expect(root.querySelector('[data-testid="wb-model-switch-notice"]')).toBeNull();

    // 5. Mid-run model change pushed from the page (e.g. user changed it on Gemini/AI Studio page) also shows notice
    pageLocked = false;
    picker.updateSnapshot({ currentLabel: 'Hydrogen High', options, triggerDisabled: false });
    await vi.waitFor(() => {
      expect(btn.classList.contains('has-pending-model')).toBe(false);
    });
    picker.updateSnapshot({ currentLabel: 'Neon High', options, triggerDisabled: false });
    expect(root.querySelector('[data-testid="wb-model-switch-notice"]')).not.toBeNull();

    // 6. Task completion automatically clears the notice
    picker.setTaskRunning(false, 'gemini:1:conv:a');
    expect(root.querySelector('[data-testid="wb-model-switch-notice"]')).toBeNull();

    // 7. Read-only platform (AI Studio): mid-run model change on the host page shows notice & hides on context switch
    picker.setPersistedContext({ readOnly: true, selection: null, options: [] });
    picker.setTaskRunning(true, 'aistudio:2:conv:b');
    picker.updateSnapshot({ currentLabel: 'Gemini 2.5 Pro', modelId: 'gemini-2.5-pro', options: [], readOnly: true });
    expect(root.querySelector('[data-testid="wb-model-switch-notice"]')).toBeNull();
    picker.updateSnapshot({ currentLabel: 'Gemini 2.5 Flash', modelId: 'gemini-2.5-flash', options: [], readOnly: true });
    expect(root.querySelector('[data-testid="wb-model-switch-notice"]')).not.toBeNull();
    picker.setTaskRunning(true, 'aistudio:2:conv:c');
    expect(root.querySelector('[data-testid="wb-model-switch-notice"]')).toBeNull();

    const uxCss = readFileSync(
      resolve(__dirname, '../entrypoints/workbench/ux-polish.css'),
      'utf8',
    );
    expect(uxCss).toContain('.wb-model-switch-notice');
    expect(uxCss).toContain('.wb-model-switch-notice-close');
    expect(MID_RUN_MODEL_SWITCH_NOTICE_AUTO_HIDE_MS).toBeGreaterThanOrEqual(3000);

    picker.dispose();
    root.remove();
  });

  it('auto-dismisses the mid-run model switch notice when not hovered, and pauses dismissal while hovered', () => {
    vi.useFakeTimers();
    try {
      const root = document.createElement('div');
      document.body.appendChild(root);
      const wb = mountWorkbenchApp(root, makeUiController());
      wb.updateState(makeDashboardState());

      const options = [
        { label: 'Deeper analysis\n4 Neon', selected: true },
        { label: 'Code and complex work\n4 Carbon', selected: false },
      ];
      const picker = mountWorkbenchModelPicker(
        root,
        {
          fetchModelPicker: vi.fn(async () => ({ currentLabel: 'Neon High', options })),
          selectModel: vi.fn(async () => ({ currentLabel: 'Carbon High', options, applied: true })),
        },
        document,
        {
          initialSelection: { currentLabel: 'Neon High', updatedAtMs: Date.now() },
          initialOptions: options,
          midRunNoticeAutoHideMs: 4000,
        },
      );

      picker.setTaskRunning(true, 'gemini:1:conv:hover');
      // Sync baseline snapshot first so initial restore settles
      picker.updateSnapshot({ currentLabel: 'Neon High', options, triggerDisabled: false });
      expect(root.querySelector('[data-testid="wb-model-switch-notice"]')).toBeNull();

      picker.updateSnapshot({ currentLabel: 'Carbon High', options, triggerDisabled: false });
      const notice = root.querySelector<HTMLElement>('[data-testid="wb-model-switch-notice"]');
      expect(notice).not.toBeNull();

      // Hover pauses auto-dismiss indefinitely while pointer stays on the notice
      vi.advanceTimersByTime(2000);
      notice!.dispatchEvent(new MouseEvent('mouseenter'));
      vi.advanceTimersByTime(10000);
      expect(root.querySelector('[data-testid="wb-model-switch-notice"]')).not.toBeNull();

      // Leaving resumes countdown (~2000ms remaining) and dismisses cleanly
      notice!.dispatchEvent(new MouseEvent('mouseleave'));
      vi.advanceTimersByTime(1900);
      expect(root.querySelector('[data-testid="wb-model-switch-notice"]')).not.toBeNull();
      vi.advanceTimersByTime(200);
      expect(root.querySelector('[data-testid="wb-model-switch-notice"]')).toBeNull();

      // Without hover, a fresh mid-run switch auto-dismisses after the configured duration
      picker.updateSnapshot({ currentLabel: 'Neon High', options, triggerDisabled: false });
      expect(root.querySelector('[data-testid="wb-model-switch-notice"]')).not.toBeNull();
      vi.advanceTimersByTime(3900);
      expect(root.querySelector('[data-testid="wb-model-switch-notice"]')).not.toBeNull();
      vi.advanceTimersByTime(150);
      expect(root.querySelector('[data-testid="wb-model-switch-notice"]')).toBeNull();

      picker.dispose();
      root.remove();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('3. Follow-up Message Queue & Direct Steer (Codex-style)', () => {
  it('supports queueing, editing, deleting, and FIFO auto-draining upon task completion', async () => {
    const fa = makeFakeAdapter();
    const fh = makeFakeHost();
    const rt = new AgentRuntime(fa.adapter, fh.host, new MemoryStore(), {
      aiPollIntervalMs: 5000,
      stopSettleDelayMs: 0,
    });

    await rt.startTask({
      tabId: 1,
      workspaceId: 'ws-1',
      userTask: '第一步任务',
      mode: 'agent',
      autoSend: true,
    });
    expect(rt.getCheckpoint()?.state).toBe('WAIT_AI');

    const q1 = await rt.enqueueFollowUp('第二步：补单测');
    const q2 = await rt.enqueueFollowUp('第三步：顺手删掉的');
    const q3 = await rt.enqueueFollowUp('第四步：构建验证');
    expect(rt.getCheckpoint()?.followUpQueue?.map((q) => q.text)).toEqual([
      '第二步：补单测',
      '第三步：顺手删掉的',
      '第四步：构建验证',
    ]);
    // Queueing does NOT inject steering messages into the stream or interrupt generation
    expect(fa.getStopCalls()).toBe(0);
    expect(rt.getCheckpoint()?.messages?.length).toBe(1);

    await rt.editQueuedFollowUp(q1!.id, '第二步：补齐完整单测');
    await rt.deleteQueuedFollowUp(q2!.id);
    expect(rt.getCheckpoint()?.followUpQueue?.map((q) => q.text)).toEqual([
      '第二步：补齐完整单测',
      '第四步：构建验证',
    ]);

    // Finish round 1 with `done` -> automatically starts q1 while keeping q3 queued!
    const sid = rt.getCheckpoint()!.sessionId;
    fa.emitCompleted(
      `\`\`\`gcb\n{"v":1,"type":"done","session":"${sid}","request":"r1","round":1,"summary":"第一步已完成"}\n\`\`\``,
      'a-1',
    );
    await vi.waitFor(() => {
      expect(fa.sentTexts.length).toBe(2);
    });
    expect(fa.sentTexts[1]).toContain('第二步：补齐完整单测');
    expect(rt.getCheckpoint()?.followUpQueue?.map((q) => q.id)).toEqual([q3!.id]);
    rt.dispose();
  });

  it('stores images with a queued message and uploads them with the text only after the task finishes', async () => {
    const fa = makeFakeAdapter();
    const fh = makeFakeHost();
    const order: string[] = [];
    const synced: Array<{ images: unknown[]; replaceAll?: boolean }> = [];
    const origSend = fa.adapter.send.bind(fa.adapter);
    fa.adapter.send = async (text, expected, opts) => {
      order.push(`send:${text.includes('看图排队') ? 'queued' : 'other'}`);
      return origSend(text, expected, opts);
    };
    fa.adapter.syncComposerImages = async (p) => {
      order.push('images');
      synced.push(p);
    };
    const rt = new AgentRuntime(fa.adapter, fh.host, new MemoryStore(), {
      aiPollIntervalMs: 5000,
      stopSettleDelayMs: 0,
    });
    await rt.startTask({
      tabId: 1,
      workspaceId: 'ws-1',
      userTask: '第一步任务',
      mode: 'agent',
      autoSend: true,
    });
    const img = { id: 'i1', name: 'a.png', mimeType: 'image/png', dataUrl: 'data:image/png;base64,AAAA' };
    await rt.enqueueFollowUp('看图排队', { images: [img] });
    // Nothing is uploaded or sent while the first task is still running.
    expect(synced).toHaveLength(0);
    expect(rt.getCheckpoint()?.followUpQueue?.[0]?.images).toEqual([img]);

    const sid = rt.getCheckpoint()!.sessionId;
    order.length = 0;
    fa.emitCompleted(
      `\`\`\`gcb\n{"v":1,"type":"done","session":"${sid}","request":"r1","round":1,"summary":"ok"}\n\`\`\``,
      'a-1',
    );
    await vi.waitFor(() => {
      expect(fa.sentTexts.length).toBe(2);
    });
    expect(order).toEqual(['images', 'send:queued']);
    expect(synced[0]!.images).toEqual([img]);
    expect(synced[0]!.replaceAll).toBe(true);
    rt.dispose();
  });

  it.each(['ready', 'manual', 'missing', 'not dispatched', 'unconfirmed', 'landed'])(
    'recovers a queued attachment after restart (%s)',
    async (scenario) => {
      const fa = makeFakeAdapter();
      const fh = makeFakeHost();
      const store = new MemoryStore();
      const rt = new AgentRuntime(fa.adapter, fh.host, store, { aiPollIntervalMs: 0 });
      const cp = await rt.startTask({
        tabId: 1, workspaceId: 'ws-1', userTask: '第一步', mode: 'agent', autoSend: true,
      });
      const image = { id: 'pic1', name: 'a.png', mimeType: 'image/png', dataUrl: 'data:image/png;base64,AAAA' };
      const queued = await rt.enqueueFollowUp('带图追问', { images: [image] });
      if (scenario === 'manual' || scenario === 'missing') await rt.setPreferences({ autoSend: false });
      const attempted = scenario === 'unconfirmed' || scenario === 'landed';
      let beforeSend: TaskCheckpoint | null = null;
      const origSend = fa.adapter.send.bind(fa.adapter);
      fa.adapter.syncComposerImages = async () => {
        if (scenario === 'ready') throw new Error('offline before upload');
      };
      fa.adapter.send = async () => {
        if (scenario === 'not dispatched') {
          return {
            ok: false, submittedAtMs: Date.now(), userMessageKey: null, assistantBaselineKey: null,
            assistantBaselineCount: 0,
            error: { code: 'SEND_NOT_DISPATCHED', message: 'Gemini did not accept the draft' },
          };
        }
        beforeSend = await store.loadLatestCheckpoint();
        throw new Error('lost receipt');
      };
      const done = { v: 1, type: 'done', session: cp.sessionId, request: 'r1', round: 1, summary: 'ok' };
      fa.emitCompleted('```gcb\n' + JSON.stringify(done) + '\n```', 'a-1');
      await vi.waitFor(() => {
        expect(rt.getCheckpoint()?.pendingOutboundText).toContain('带图追问');
        expect(rt.getCheckpoint()?.state).toBe(scenario === 'manual' || scenario === 'missing' ? 'SEND_RESULT' : 'PAUSED');
      });
      rt.dispose();

      const saved = (beforeSend as TaskCheckpoint | null) ?? (await store.loadLatestCheckpoint())!;
      expect(saved.followUpQueue).toEqual([]);
      expect(saved.pendingFollowUp).toMatchObject({
        id: queued!.id, images: [image], text: queued!.text, state: attempted ? 'submitting' : 'ready',
      });
      if (scenario === 'missing') saved.pendingFollowUp!.images = [];
      await store.saveCheckpoint(saved);
      const uploaded = vi.fn(async () => undefined);
      fa.adapter.syncComposerImages = uploaded;
      fa.adapter.send = origSend;
      if (scenario === 'landed') {
        const snap = await fa.adapter.snapshot();
        fa.adapter.snapshot = async () => ({ ...snap, generating: true, lastUserText: saved.pendingOutboundText! });
      }
      const restarted = new AgentRuntime(fa.adapter, fh.host, store, { aiPollIntervalMs: 0 });
      await restarted.recover();
      await restarted.resume();
      if (scenario === 'manual' || scenario === 'missing') await restarted.confirmAndSendPending();
      if (scenario === 'missing' || scenario === 'unconfirmed') {
        expect(restarted.getCheckpoint()?.state).toBe('PAUSED');
        expect(restarted.getCheckpoint()?.pauseReason).toContain(scenario === 'missing' ? '附件' : '未确认');
        expect(restarted.getCheckpoint()?.pendingOutboundText).toContain('带图追问');
        expect(fa.sentTexts).toHaveLength(1);
        expect(uploaded).not.toHaveBeenCalled();
      } else {
        expect(restarted.getCheckpoint()?.round).toBe(2);
        expect(restarted.getCheckpoint()?.pendingFollowUp).toBeUndefined();
        expect(fa.sentTexts).toHaveLength(scenario === 'landed' ? 1 : 2);
        if (scenario === 'landed') expect(uploaded).not.toHaveBeenCalled();
        else {
          expect(uploaded).toHaveBeenCalledWith({ images: [image], replaceAll: true });
          expect(fa.sentTexts[1]).toContain('带图追问');
        }
      }
      restarted.dispose();
    },
  );

  it('interrupts active WAIT_AI generation when directly steering or promoting a queued message', async () => {

    const fa = makeFakeAdapter();
    const fh = makeFakeHost();
    const rt = new AgentRuntime(fa.adapter, fh.host, new MemoryStore(), {
      aiPollIntervalMs: 5000,
      stopSettleDelayMs: 0,
    });

    await rt.startTask({
      tabId: 1,
      workspaceId: 'ws-1',
      userTask: '初始任务',
      mode: 'agent',
      autoSend: true,
    });

    fa.setPartialStreaming('我正准备修改旧文件', 'a-partial');
    const queued = await rt.enqueueFollowUp('继续，改用新方案');
    const outcome = await rt.steerQueuedFollowUp(queued!.id);

    expect(outcome).toBe('interrupted');
    expect(fa.getStopCalls()).toBe(1);
    expect(rt.getCheckpoint()?.followUpQueue).toEqual([]);
    expect(fa.sentTexts.length).toBe(2);
    expect(fa.sentTexts[1]).toContain('继续，改用新方案');
    expect(rt.getCheckpoint()?.state).toBe('WAIT_AI');
    expect(rt.getCheckpoint()?.round).toBe(2);
    // Partial prose preserved in history with interrupted marker
    const msgs = rt.getCheckpoint()?.messages ?? [];
    expect(
      msgs.some((m) =>
        m.parts.some((p) => p.kind === 'text' && p.text.includes('我正准备修改旧文件')),
      ),
    ).toBe(true);
    rt.dispose();
  });

  it('renders Codex-style docked queue tray with Steer, Delete, more menu (Edit in composer / Turn off queueing) and Ctrl+Enter inversion', () => {
    document.body.innerHTML = '';
    const root = document.createElement('div');
    document.body.appendChild(root);
    const controller = makeUiController();
    const wb = mountWorkbenchApp(root, controller);

    const queuedAttachment = {
      id: 'att-1',
      name: 'diagram.png',
      mimeType: 'image/png',
      dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
    };
    const state = makeDashboardState();
    state.checkpoint!.followUpQueue = [
      { id: 'fq-1', text: '继续', createdAtMs: Date.now(), images: [queuedAttachment] },
    ];
    wb.updateState(state);

    // Docked tray sits directly above .wb-composer inside .wb-composer-wrap
    const wrap = root.querySelector('.wb-composer-wrap')!;
    expect(wrap.firstElementChild?.getAttribute('data-testid')).toBe('wb-followup-queue');
    expect(root.querySelector('[data-testid="wb-queued-msg-item"]')?.textContent).toContain('继续');

    // Steer button promotes item immediately
    root.querySelector<HTMLButtonElement>('[data-testid="wb-queued-msg-steer"]')!.click();
    expect(controller.steerQueuedFollowUp).toHaveBeenCalledWith('fq-1');

    // Trash button deletes item
    root.querySelector<HTMLButtonElement>('[data-testid="wb-queued-msg-delete"]')!.click();
    expect(controller.deleteQueuedFollowUp).toHaveBeenCalledWith('fq-1');

    // `...` menu has only Edit message (moves into full composer) and Turn off queueing — no inline edit or separate Move-to-draft
    root.querySelector<HTMLButtonElement>('[data-testid="wb-queued-msg-more"]')!.click();
    const moreMenu = document.querySelector('[data-testid="wb-queued-more-menu"]')!;
    expect(moreMenu).not.toBeNull();
    expect(moreMenu.querySelectorAll('[role="menuitem"]')).toHaveLength(2);
    expect(moreMenu.querySelector('[data-testid="wb-queued-menu-to-draft"]')).toBeNull();
    const editMenuItem = moreMenu.querySelector<HTMLButtonElement>('[data-testid="wb-queued-menu-edit"]')!;
    expect(editMenuItem.textContent).toContain('编辑消息');

    // Clicking Edit message moves text & attachments into the main composer without rendering any inline edit input
    editMenuItem.click();
    expect(root.querySelector('[data-testid="wb-queued-edit-input"]')).toBeNull();
    const ta = root.querySelector<HTMLTextAreaElement>('[data-testid="wb-composer-input"]')!;
    expect(ta.value).toBe('继续');
    expect(controller.deleteQueuedFollowUp).toHaveBeenCalledWith('fq-1');
    expect(controller.restoreComposerImages).toHaveBeenCalledWith([queuedAttachment]);

    // Double-clicking the queued item text also edits via the main composer (no inline edit)
    ta.value = '';
    ta.dispatchEvent(new Event('input'));
    root.querySelector<HTMLElement>('.wb-queue-item-text')!.dispatchEvent(
      new MouseEvent('dblclick', { bubbles: true }),
    );
    expect(root.querySelector('[data-testid="wb-queued-edit-input"]')).toBeNull();
    expect(ta.value).toBe('继续');

    // `...` menu -> Turn off queueing -> switches followUpBehavior to `steer`
    root.querySelector<HTMLButtonElement>('[data-testid="wb-queued-msg-more"]')!.click();
    document
      .querySelector<HTMLButtonElement>('[data-testid="wb-queued-menu-toggle-queue"]')!
      .click();
    expect(controller.updatePreferences).toHaveBeenCalledWith({ followUpBehavior: 'steer' });

    // Default followUpBehavior='queue': Enter -> enqueueFollowUp, Ctrl+Enter -> steerNow
    ta.value = '排队消息A';
    ta.dispatchEvent(new Event('input'));
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: false }));
    expect(controller.enqueueFollowUp).toHaveBeenCalledWith('排队消息A');

    ta.value = '插队消息B';
    ta.dispatchEvent(new Event('input'));
    ta.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, isComposing: false }),
    );
    expect(controller.steerNow).toHaveBeenCalledWith('插队消息B');

    // Switch to right-pane progress settings -> Follow-up behavior segmented toggle
    root.querySelector<HTMLButtonElement>('[data-testid="wb-rtab-progress"]')!.click();
    const prefCard = root.querySelector('[data-testid="wb-composer-settings-card"]')!;
    expect(prefCard).not.toBeNull();
    prefCard.querySelector<HTMLButtonElement>('[data-testid="wb-pref-followup-steer"]')!.click();
    expect(controller.updatePreferences).toHaveBeenCalledWith({ followUpBehavior: 'steer' });

    root.remove();
  });

  it('unifies active-run stop/steer/queue into a single composer button driven by input presence and followUpBehavior preference', async () => {
    document.body.innerHTML = '';
    const root = document.createElement('div');
    document.body.appendChild(root);
    let resolveQueue: (() => void) | null = null;
    const controller = makeUiController();
    controller.enqueueFollowUp = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveQueue = resolve;
        }),
    );
    const wb = mountWorkbenchApp(root, controller);
    const imgHandle = mountWorkbenchComposerImages(root);

    const state = makeDashboardState();
    state.preferences.followUpBehavior = 'queue';
    state.checkpoint!.followUpQueue = [{ id: 'fq-1', text: '移回草稿测试', createdAtMs: Date.now() }];
    wb.updateState(state);

    // 1. Active run with empty input -> single Stop button (no separate steer/queue buttons)
    const compRight = root.querySelector('.wb-composer-right')!;
    expect(compRight.querySelectorAll('button')).toHaveLength(1);
    expect(root.querySelector('[data-testid="wb-composer-steer-btn"]')).toBeNull();
    expect(root.querySelector('[data-testid="wb-composer-queue-btn"]')).toBeNull();

    const actionBtn = root.querySelector<HTMLButtonElement>('[data-testid="wb-composer-submit"]')!;
    expect(actionBtn.hidden).toBe(false);
    expect(actionBtn.getAttribute('aria-label')).toBe('停止当前任务');
    expect(actionBtn.querySelector('svg')).not.toBeNull();
    expect(actionBtn.classList.contains('wb-btn-danger')).toBe(true);
    expect(actionBtn.dataset.composerAction).toBe('stop');

    // Whitespace-only input keeps it in Stop state
    const ta = root.querySelector<HTMLTextAreaElement>('[data-testid="wb-composer-input"]')!;
    ta.value = '   \n\t  ';
    ta.dispatchEvent(new Event('input'));
    expect(actionBtn.getAttribute('aria-label')).toBe('停止当前任务');
    expect(actionBtn.dataset.composerAction).toBe('stop');

    // Clicking Stop invokes controller.stop() only
    actionBtn.click();
    expect(controller.stop).toHaveBeenCalledTimes(1);
    expect(controller.enqueueFollowUp).not.toHaveBeenCalled();
    expect(controller.steerNow).not.toHaveBeenCalled();

    // 2. Typing content switches the SAME button in-place to circular Send (`↑`)
    ta.value = '按偏好排队发送';
    ta.dispatchEvent(new Event('input'));
    expect(root.querySelector('[data-testid="wb-composer-submit"]')).toBe(actionBtn);
    expect(actionBtn.hidden).toBe(false);
    expect(actionBtn.getAttribute('aria-label')).toBe('发送（加入排队）');
    expect(actionBtn.classList.contains('wb-btn-primary')).toBe(true);
    expect(actionBtn.dataset.composerAction).toBe('submit');

    // Clearing input flips it right back to Stop
    ta.value = '';
    ta.dispatchEvent(new Event('input'));
    expect(actionBtn.getAttribute('aria-label')).toBe('停止当前任务');
    expect(actionBtn.dataset.composerAction).toBe('stop');

    // 3. With followUpBehavior='queue', clicking Send enqueues; double-click mid-flight must NOT stop
    ta.value = '第一条排队消息';
    ta.dispatchEvent(new Event('input'));
    actionBtn.click();
    actionBtn.click();
    expect(controller.enqueueFollowUp).toHaveBeenCalledTimes(1);
    expect(controller.enqueueFollowUp).toHaveBeenCalledWith('第一条排队消息');
    expect(controller.stop).toHaveBeenCalledTimes(1);
    expect(controller.steerNow).not.toHaveBeenCalled();

    // Once submission finishes, toast re-render resets empty button back to Stop
    resolveQueue!();
    await vi.waitFor(() => {
      const resetBtn = root.querySelector<HTMLButtonElement>('[data-testid="wb-composer-submit"]')!;
      expect(resetBtn.getAttribute('aria-label')).toBe('停止当前任务');
      expect(resetBtn.dataset.composerAction).toBe('stop');
    });

    // 4. Editing a queued item moves it back into the main composer and switches button to Send
    root.querySelector<HTMLButtonElement>('[data-testid="wb-queued-msg-more"]')!.click();
    document.querySelector<HTMLButtonElement>('[data-testid="wb-queued-menu-edit"]')!.click();
    expect(root.querySelector<HTMLButtonElement>('[data-testid="wb-composer-submit"]')!.dataset.composerAction).toBe(
      'submit',
    );

    // 5. With followUpBehavior='steer', still a single Send button, clicking triggers steerNow
    const steerState = makeDashboardState();
    steerState.preferences.followUpBehavior = 'steer';
    wb.updateState(steerState);
    expect(root.querySelector('.wb-composer-right')!.querySelectorAll('button')).toHaveLength(1);
    expect(root.querySelector('[data-testid="wb-composer-queue-btn"]')).toBeNull();
    const steerActionBtn = root.querySelector<HTMLButtonElement>('[data-testid="wb-composer-submit"]')!;
    expect(steerActionBtn.getAttribute('aria-label')).toBe('发送（直接插队）');
    expect(steerActionBtn.dataset.composerAction).toBe('submit');
    steerActionBtn.click();
    await vi.waitFor(() => {
      expect(controller.steerNow).toHaveBeenCalledWith('移回草稿测试');
    });
    expect(root.querySelector<HTMLButtonElement>('[data-testid="wb-composer-submit"]')!.dataset.composerAction).toBe(
      'stop',
    );

    // 6. Image-only attachment during active run switches button to Send, removal reverts to Stop
    const pngFile = new File([new Uint8Array([137, 80, 78, 71])], 'shot.png', { type: 'image/png' });
    await imgHandle.addFiles([pngFile]);
    const imgActionBtn = root.querySelector<HTMLButtonElement>('[data-testid="wb-composer-submit"]')!;
    expect(imgActionBtn.hidden).toBe(false);
    expect(imgActionBtn.dataset.composerAction).toBe('submit');

    root.querySelector<HTMLButtonElement>('[data-testid="wb-composer-img-remove"]')!.click();
    expect(imgActionBtn.dataset.composerAction).toBe('stop');

    await imgHandle.addFiles([pngFile]);
    imgActionBtn.click();
    await vi.waitFor(() => {
      expect(controller.steerNow).toHaveBeenCalledWith(IMAGE_ONLY_FALLBACK_PROMPT);
    });

    imgHandle.dispose();
    root.remove();
  });

  it('surfaces protocol reminder action as primary CTA when paused on plain-text reply without tool block', async () => {
    document.body.innerHTML = '';
    const root = document.createElement('div');
    document.body.appendChild(root);
    const sendProtocolReminder = vi.fn(async () => undefined);
    const controller: WorkbenchController = {
      ...makeUiController(),
      sendProtocolReminder,
    };
    const wb = mountWorkbenchApp(root, controller);

    const state = makeDashboardState();
    state.checkpoint!.state = 'PAUSED';
    state.checkpoint!.driftPaused = false;
    state.checkpoint!.pauseReason = 'Gemini 返回普通文本回复（未请求工具），任务已暂停';
    state.checkpoint!.pendingOutboundText = null;
    wb.updateState(state);

    const pausedCard = root.querySelector('[data-testid="wb-inline-paused"]')!;
    expect(pausedCard.textContent).toContain('模型未输出工具代码块');

    const resetBtn = root.querySelector<HTMLButtonElement>('[data-testid="wb-btn-protocol-reset"]')!;
    expect(resetBtn).not.toBeNull();
    expect(resetBtn.textContent).toContain('提醒输出工具块并继续');
    expect(resetBtn.classList.contains('wb-btn-attention')).toBe(true);

    const resumeBtn = root.querySelector<HTMLButtonElement>('[data-testid="wb-btn-resume"]')!;
    expect(resumeBtn.classList.contains('wb-btn-primary')).toBe(false);

    resetBtn.click();
    await vi.waitFor(() => {
      expect(sendProtocolReminder).toHaveBeenCalledTimes(1);
    });

    root.remove();
  });

  it('adds simple continue button at the end of paused card and shows floating tooltip for resume listening', async () => {
    document.body.innerHTML = '';
    const root = document.createElement('div');
    document.body.appendChild(root);
    const continueTask = vi.fn(async () => undefined);
    const sendProtocolReminder = vi.fn(async () => undefined);
    const failoverPlatform = vi.fn(async () => undefined);
    const controller: WorkbenchController = {
      ...makeUiController(),
      continueTask,
      sendProtocolReminder,
      failoverPlatform,
    };
    const wb = mountWorkbenchApp(root, controller);

    const state = makeDashboardState();
    state.checkpoint!.state = 'PAUSED';
    state.checkpoint!.driftPaused = true;
    state.checkpoint!.pauseReason =
      '连续协议漂移熔断 [TYPE_F_MISSING_ENVELOPE]: Gemini 返回普通文本回复（未附带 ```gcb 工具代码块）';
    state.checkpoint!.pendingOutboundText = null;
    wb.updateState(state);

    const pausedCard = root.querySelector('[data-testid="wb-inline-paused"]')!;
    const buttons = Array.from(pausedCard.querySelectorAll<HTMLButtonElement>('button'));
    expect(buttons[buttons.length - 1]?.dataset.testid).toBe('wb-btn-send-continue');
    expect(buttons[buttons.length - 1]?.textContent).toContain('继续');

    // Hovering `继续监听` shows crisp floating tooltip explaining what listening does
    const resumeBtn = root.querySelector<HTMLButtonElement>('[data-testid="wb-btn-resume"]')!;
    expect(resumeBtn.textContent).toBe('继续监听');
    expect(resumeBtn.dataset.tip).toContain('不发送新消息');
    expect(resumeBtn.dataset.tip).toContain('监听');
    resumeBtn.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    const floatTip = document.querySelector<HTMLElement>('[data-testid="wb-float-tooltip"]')!;
    expect(floatTip).not.toBeNull();
    expect(floatTip.style.display).toBe('block');
    expect(floatTip.textContent).toContain('不发送新消息');

    resumeBtn.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: pausedCard }));
    expect(floatTip.style.display).toBe('none');

    // Clicking the trailing simple continue button sends "继续" directly via continueTask
    const continueBtn = root.querySelector<HTMLButtonElement>('[data-testid="wb-btn-send-continue"]')!;
    continueBtn.click();
    await vi.waitFor(() => {
      expect(continueTask).toHaveBeenCalledWith('继续', true);
    });

    // Non-drift generic pause still provides tooltip on `继续监听`
    const genericPause = makeDashboardState();
    genericPause.checkpoint!.state = 'PAUSED';
    genericPause.checkpoint!.driftPaused = false;
    genericPause.checkpoint!.pauseReason = '手动暂停';
    genericPause.checkpoint!.pendingOutboundText = null;
    wb.updateState(genericPause);
    const genericResumeBtn = root.querySelector<HTMLButtonElement>('[data-testid="wb-btn-resume"]')!;
    expect(genericResumeBtn.dataset.tip).toContain('不发送新消息');

    root.remove();
  });

  it('relabels trailing button by AI question content when decision is needed', async () => {
    document.body.innerHTML = '';
    const root = document.createElement('div');
    document.body.appendChild(root);
    const continueTask = vi.fn(async () => undefined);
    const wb = mountWorkbenchApp(root, { ...makeUiController(), continueTask });

    const cases: Array<[string, string]> = [
      ['请确认这个方案是否符合预期，确认后我再开始改代码。', '按方案实现'],
      ['方案 A 与方案 B 你倾向哪个？', '按推荐方案继续'],
      ['是否需要我同时更新文档？', '确认并继续'],
      ['你希望先处理哪个模块', '按建议继续'],
    ];
    for (const [question, label] of cases) {
      const state = makeDashboardState();
      state.checkpoint!.state = 'PAUSED';
      state.checkpoint!.aiQuestion = question;
      state.checkpoint!.pauseReason = question;
      state.checkpoint!.pendingOutboundText = null;
      wb.updateState(state);
      const btns = Array.from(
        root.querySelectorAll<HTMLButtonElement>('[data-testid="wb-inline-paused"] button'),
      );
      const last = btns[btns.length - 1]!;
      expect(last.dataset.testid).toBe('wb-btn-send-continue');
      expect(last.textContent).toBe(label);
    }

    const state = makeDashboardState();
    state.checkpoint!.state = 'PAUSED';
    state.checkpoint!.aiQuestion = '请确认这个方案是否符合预期，确认后我再开始改代码。';
    state.checkpoint!.pendingOutboundText = null;
    wb.updateState(state);
    root.querySelector<HTMLButtonElement>('[data-testid="wb-btn-send-continue"]')!.click();
    await vi.waitFor(() => {
      expect(continueTask).toHaveBeenCalledWith('确认，请按上述方案开始实现。', true);
    });

    root.remove();
  });

  it('shows animated lightbulb above composer right edge for degraded long sessions, opens popover on click, and hides after completion if never clicked', async () => {
    document.body.innerHTML = '';
    const root = document.createElement('div');
    document.body.appendChild(root);
    const resetSession = vi.fn(async () => undefined);
    const startTask = vi.fn(async (_userTask: string) => undefined);
    const controller: WorkbenchController = {
      ...makeUiController(),
      resetSession,
      startTask,
    };
    const wb = mountWorkbenchApp(root, controller);

    // 1. Degraded active run shows animated lightbulb docked above composer right side, NOT inline banner
    const runningDegraded = makeDashboardState();
    runningDegraded.checkpoint!.sessionId = 's-long-1';
    runningDegraded.checkpoint!.state = 'WAIT_AI';
    runningDegraded.checkpoint!.round = 17;
    runningDegraded.checkpoint!.avgTtftMs = 7800;
    runningDegraded.checkpoint!.recentSummary = '已完成样式修改';
    wb.updateState(runningDegraded);

    expect(root.querySelector('[data-testid="wb-session-degradation-banner"]')).toBeNull();
    const lampRail = root.querySelector<HTMLElement>('[data-testid="wb-handoff-lamp-rail"]')!;
    const lampBtn = root.querySelector<HTMLButtonElement>('[data-testid="wb-handoff-lamp-btn"]')!;
    expect(lampRail).not.toBeNull();
    expect(lampRail.hidden).toBe(false);
    expect(lampBtn.classList.contains('is-pulsing')).toBe(true);
    expect(document.querySelector('[data-testid="wb-handoff-popover"]')).toBeNull();

    // 2. If never clicked, finishing the task removes the lightbulb hint cleanly
    const completedUnclicked = makeDashboardState();
    completedUnclicked.checkpoint!.sessionId = 's-long-1';
    completedUnclicked.checkpoint!.state = 'COMPLETED';
    completedUnclicked.checkpoint!.round = 18;
    completedUnclicked.checkpoint!.avgTtftMs = 7900;
    wb.updateState(completedUnclicked);
    expect(lampRail.hidden).toBe(true);
    expect(document.querySelector('[data-testid="wb-handoff-popover"]')).toBeNull();

    // 3. Starting a new turn in the degraded session brings back the pulsing lightbulb
    const nextRunDegraded = makeDashboardState();
    nextRunDegraded.checkpoint!.sessionId = 's-long-1';
    nextRunDegraded.checkpoint!.state = 'WAIT_AI';
    nextRunDegraded.checkpoint!.round = 19;
    nextRunDegraded.checkpoint!.avgTtftMs = 8100;
    nextRunDegraded.checkpoint!.title = '优化原生折叠胶囊';
    wb.updateState(nextRunDegraded);
    expect(lampRail.hidden).toBe(false);
    expect(lampBtn.classList.contains('is-pulsing')).toBe(true);

    // 4. Clicking the lightbulb opens the Checkpoint Handoff popover
    lampBtn.click();
    const popover = document.querySelector<HTMLElement>('[data-testid="wb-handoff-popover"]')!;
    expect(popover).not.toBeNull();
    expect(popover.textContent).toContain('已进行 19 轮');
    expect(popover.textContent).toContain('8.1s');
    expect(lampBtn.classList.contains('open')).toBe(true);
    expect(lampBtn.classList.contains('is-pulsing')).toBe(false);

    // 5. Because user already clicked it, task completion keeps popover & lamp available
    const completedAfterClick = makeDashboardState();
    completedAfterClick.checkpoint!.sessionId = 's-long-1';
    completedAfterClick.checkpoint!.state = 'COMPLETED';
    completedAfterClick.checkpoint!.round = 20;
    completedAfterClick.checkpoint!.avgTtftMs = 8200;
    completedAfterClick.checkpoint!.title = '优化原生折叠胶囊';
    wb.updateState(completedAfterClick);
    expect(lampRail.hidden).toBe(false);
    expect(document.querySelector('[data-testid="wb-handoff-popover"]')?.textContent).toContain(
      '已进行 20 轮',
    );

    // 6. Clicking Checkpoint Handoff CTA triggers reset + startTask and closes popover
    const handoffBtn = document.querySelector<HTMLButtonElement>(
      '[data-testid="wb-btn-checkpoint-handoff"]',
    )!;
    handoffBtn.click();
    await vi.waitFor(() => {
      expect(resetSession).toHaveBeenCalledWith({ forceInPlace: true });
      expect(startTask).toHaveBeenCalledTimes(1);
    });
    expect(startTask.mock.calls[0]?.[0]).toContain('Checkpoint Handoff');
    expect(document.querySelector('[data-testid="wb-handoff-popover"]')).toBeNull();

    // 7. Verify CSS animation and popover rules exist in ux-polish.css
    const css = readFileSync(
      resolve(__dirname, '../entrypoints/workbench/ux-polish.css'),
      'utf8',
    );
    expect(css).toContain('.wb-handoff-lamp-rail');
    expect(css).toContain('.wb-handoff-lamp-btn.is-pulsing::before');
    expect(css).toContain('@keyframes wb-lamp-halo');
    expect(css).toContain('@keyframes wb-lamp-glow');
    expect(css).toContain('.wb-handoff-popover');

    root.remove();
  });

  it('prompts via bottom-right lightbulb to save storable lessons to project AGENTS.md or global lessons, coexists with handoff, and toggles Rule 3.1 in settings', async () => {
    document.body.innerHTML = '';
    const root = document.createElement('div');
    document.body.appendChild(root);

    const continueTask = vi.fn(async (_msg: string) => undefined);
    const enqueueFollowUp = vi.fn(async (_msg: string) => undefined);
    const updatePreferences = vi.fn(async () => undefined);
    const controller: WorkbenchController = {
      ...makeUiController(),
      continueTask,
      enqueueFollowUp,
      updatePreferences,
    };
    const wb = mountWorkbenchApp(root, controller);

    // 1. Short completed session with failed commands lights up the lightbulb for lesson saving
    const failedCompleted = makeDashboardState();
    failedCompleted.checkpoint!.sessionId = 's-lesson-1';
    failedCompleted.checkpoint!.projectName = 'gemini-coding-bridge';
    failedCompleted.checkpoint!.state = 'COMPLETED';
    failedCompleted.checkpoint!.round = 3;
    failedCompleted.checkpoint!.testStatus = 'passed';
    failedCompleted.checkpoint!.logs = [
      {
        timestampMs: 100,
        round: 2,
        kind: 'tool',
        toolName: 'run_command',
        status: 'error',
        exitCode: 1,
        commandLine: 'npm run typecheck',
        summary: '执行命令 npm run typecheck',
      },
      {
        timestampMs: 200,
        round: 2,
        kind: 'tool',
        toolName: 'run_command',
        status: 'error',
        exitCode: 1,
        commandLine: 'npm run test',
        summary: '执行命令 npm run test',
      },
    ];
    wb.updateState(failedCompleted);

    const lampRail = root.querySelector<HTMLElement>('[data-testid="wb-handoff-lamp-rail"]')!;
    const lampBtn = root.querySelector<HTMLButtonElement>('[data-testid="wb-handoff-lamp-btn"]')!;
    expect(lampRail.hidden).toBe(false);
    expect(lampBtn.classList.contains('is-pulsing')).toBe(true);
    expect(lampBtn.dataset.tip).toContain('这次对话中存在可存储的经验');

    // 2. Clicking opens popover asking whether to save to project AGENTS.md or user global lessons
    lampBtn.click();
    const pop = document.querySelector<HTMLElement>('[data-testid="wb-handoff-popover"]')!;
    expect(pop).not.toBeNull();
    expect(pop.querySelector('[data-testid="wb-lesson-suggestion-section"]')).not.toBeNull();
    expect(pop.querySelector('[data-testid="wb-handoff-section"]')).toBeNull();
    expect(pop.textContent).toContain('这次对话中存在可存储的经验');
    expect(pop.textContent).toContain('AGENTS.md');
    expect(pop.textContent).toContain('用户经验库');
    expect(pop.textContent).toContain('npm run typecheck');

    // 3. Clicking "保存到用户经验库" dispatches lesson_record prompt via continueTask and hides lamp
    const saveGlobalBtn = pop.querySelector<HTMLButtonElement>('[data-testid="wb-btn-save-global-lesson"]')!;
    saveGlobalBtn.click();
    await vi.waitFor(() => {
      expect(continueTask).toHaveBeenCalledTimes(1);
    });
    expect(continueTask.mock.calls[0]?.[0]).toContain('lesson_record');
    expect(continueTask.mock.calls[0]?.[0]).toContain('npm run typecheck');
    expect(document.querySelector('[data-testid="wb-handoff-popover"]')).toBeNull();
    expect(lampRail.hidden).toBe(true);

    // 4. Active running degraded session with failures shows BOTH lesson & handoff sections, and queues save to AGENTS.md
    const runningBoth = makeDashboardState();
    runningBoth.checkpoint!.sessionId = 's-lesson-2';
    runningBoth.checkpoint!.projectName = 'gemini-coding-bridge';
    runningBoth.checkpoint!.state = 'WAIT_AI';
    runningBoth.checkpoint!.round = 18;
    runningBoth.checkpoint!.avgTtftMs = 7600;
    runningBoth.checkpoint!.logs = [
      {
        timestampMs: 300,
        round: 16,
        kind: 'tool',
        toolName: 'run_command',
        status: 'error',
        exitCode: 1,
        commandLine: 'npm run typecheck',
        summary: '执行命令 npm run typecheck',
      },
    ];
    wb.updateState(runningBoth);

    expect(lampRail.hidden).toBe(false);
    lampBtn.click();
    const bothPop = document.querySelector<HTMLElement>('[data-testid="wb-handoff-popover"]')!;
    expect(bothPop.querySelector('[data-testid="wb-lesson-suggestion-section"]')).not.toBeNull();
    expect(bothPop.querySelector('[data-testid="wb-handoff-section"]')).not.toBeNull();

    bothPop.querySelector<HTMLButtonElement>('[data-testid="wb-btn-save-project-agents"]')!.click();
    await vi.waitFor(() => {
      expect(enqueueFollowUp).toHaveBeenCalledTimes(1);
    });
    expect(enqueueFollowUp.mock.calls[0]?.[0]).toContain('AGENTS.md');
    expect(enqueueFollowUp.mock.calls[0]?.[0]).toContain('gemini-coding-bridge');

    // 5. Ask mode disables save buttons and displays read-only note; dismiss hides the lamp
    const askFailed = makeDashboardState();
    askFailed.preferences.mode = 'ask';
    askFailed.checkpoint!.sessionId = 's-lesson-3';
    askFailed.checkpoint!.state = 'COMPLETED';
    askFailed.checkpoint!.round = 2;
    askFailed.checkpoint!.logs = [
      {
        timestampMs: 400,
        round: 2,
        kind: 'tool',
        toolName: 'run_command',
        status: 'error',
        exitCode: 1,
        commandLine: 'npm run test',
        summary: '执行命令 npm run test',
      },
    ];
    wb.updateState(askFailed);
    expect(lampRail.hidden).toBe(false);
    lampBtn.click();
    const askPop = document.querySelector<HTMLElement>('[data-testid="wb-handoff-popover"]')!;
    expect(askPop.querySelector('[data-testid="wb-lesson-ask-mode-note"]')).not.toBeNull();
    expect(
      askPop.querySelector<HTMLButtonElement>('[data-testid="wb-btn-save-project-agents"]')!.disabled,
    ).toBe(true);
    expect(
      askPop.querySelector<HTMLButtonElement>('[data-testid="wb-btn-save-global-lesson"]')!.disabled,
    ).toBe(true);
    askPop.querySelector<HTMLButtonElement>('[data-testid="wb-btn-dismiss-lesson-hint"]')!.click();
    expect(document.querySelector('[data-testid="wb-handoff-popover"]')).toBeNull();
    expect(lampRail.hidden).toBe(true);

    // 6. Workbench right-pane "配置项" tab exposes persistent Rule 3.1 toggle and saves preference
    root.querySelector<HTMLButtonElement>('[data-testid="wb-rtab-progress"]')!.click();
    const ruleToggle = root.querySelector<HTMLInputElement>(
      '[data-testid="wb-toggle-lesson-discipline"]',
    )!;
    expect(ruleToggle).not.toBeNull();
    expect(ruleToggle.checked).toBe(true);
    ruleToggle.click();
    await vi.waitFor(() => {
      expect(updatePreferences).toHaveBeenCalledWith({
        bootstrapIncludeLessonDisciplineRule: false,
      });
    });

    root.remove();
  });
});
