// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import {
  applyEditRerunModelSwitchOnCheckpoint,
  initializeCheckpointStartAndModel,
  recordModelSwitchOnCheckpoint,
} from '../src/agent/checkpoint-model-switch';
import { AgentRuntime } from '../src/agent/loop';
import { enhanceWorkbenchTimelineAndTooltips } from '../src/workbench/model-switch-and-tooltip-ui';
import { PlatformAdapter, ConversationSnapshot } from '../src/adapter/common/types';
import { ToolClient } from '../src/native/client';
import { BridgeDashboardState, ModelPickerOptionInfo } from '../src/runtime-messages';
import {
  mergeConversationCheckpoints,
  parseSessionIdStartedAtMs,
  reconcileCheckpointWithDomTranscript,
  resolveCheckpointStartedAtMs,
  summarizeRecentSessions,
} from '../src/storage/history-sync';
import { CheckpointStore, TaskCheckpoint } from '../src/storage/indexeddb';
import { DEFAULT_PREFERENCES } from '../src/storage/preferences';
import {
  buildPersistedSelectionFromModelLabel,
  mountWorkbenchModelPicker,
} from '../src/workbench/model-picker-ui';
import {
  buildSidebarTreeModel,
  formatSessionStartedLabel,
  formatSessionUpdatedLabel,
} from '../src/workbench/sidebar-model';
import {
  appendOrCoalesceModelSwitchMessage,
  formatModelSwitchDividerText,
  groupChatTimelineSegments,
  MODEL_SWITCH_TIMELINE_TOOLTIP,
} from '../src/workbench/timeline';
import { mountWorkbenchApp, WorkbenchController } from '../entrypoints/workbench/ui';

class MemoryStore implements CheckpointStore {
  cp: TaskCheckpoint | null = null;
  async saveCheckpoint(next: TaskCheckpoint): Promise<void> {
    this.cp = structuredClone(next);
  }
  async loadLatestCheckpoint(): Promise<TaskCheckpoint | null> {
    return this.cp ? structuredClone(this.cp) : null;
  }
  async loadCheckpoint(sessionId: string): Promise<TaskCheckpoint | null> {
    return this.cp?.sessionId === sessionId ? structuredClone(this.cp) : null;
  }
  async clearAll(): Promise<void> {
    this.cp = null;
  }
}

function makeFakeAdapter() {
  let current: ConversationSnapshot = {
    documentId: 'doc-1',
    conversationKey: 'conv:ms-1',
    route: '/app/ms-1',
    generating: false,
    userTurnCount: 0,
    userMessageKey: null,
    assistantTurnCount: 0,
    assistantMessageKey: null,
    text: '',
    gcbCodeBlocks: [],
    draft: '',
    error: null,
    platformBlocked: false,
    nativeConfirmationPending: null,
  };
  const adapter: PlatformAdapter = {
    async snapshot() {
      return { ...current };
    },
    async send(text) {
      current = {
        ...current,
        userTurnCount: current.userTurnCount + 1,
        draft: '',
      };
      void text;
      return {
        ok: true,
        submittedAtMs: Date.now(),
        userMessageKey: `u-${current.userTurnCount}`,
        assistantBaselineKey: current.assistantMessageKey,
        assistantBaselineCount: current.assistantTurnCount,
      };
    },
    async stopGeneration() {
      current = { ...current, generating: false };
    },
    markTurnBaseline() {},
    observe() {
      return () => {};
    },
    async editUserTurn(params) {
      return {
        edited: true,
        method: 'native-edit',
        baselineAssistantCount: params.userTurnIndex,
        baselineAssistantKey: null,
      };
    },
  };
  return {
    adapter,
    setSnapshot(patch: Partial<ConversationSnapshot>) {
      current = { ...current, ...patch };
    },
  };
}

function makeFakeHost(): ToolClient {
  return {
    async hello() {
      return {
        protocolVersion: 1,
        hostVersion: '0.2.2',
        os: 'windows',
        capabilities: [],
      };
    },
    async listWorkspaces() {
      return [{ workspaceId: 'ws-1', name: 'gemini-coding-bridge', rootHint: 'E:\\repo' }];
    },
    async bindSession() {
      return {
        projectName: 'gemini-coding-bridge',
        os: 'windows',
      };
    },
    async closeSession() {},
    async previewTool() {
      return { risk: 'low', summary: 'ok' };
    },
    async executeTool() {
      return { ok: true, data: {} };
    },
    async stopJob() {},
    onDisconnect() {
      return () => {};
    },
  } as unknown as ToolClient;
}

function makeWorkbenchController(): WorkbenchController {
  return {
    openSetupPage: vi.fn(async () => {}),
    openActivityPage: vi.fn(async () => {}),
    focusGeminiTab: vi.fn(async () => {}),
    bindCurrentTab: vi.fn(async () => {}),
    pickWorkspace: vi.fn(async () => {}),
    selectWorkspace: vi.fn(async () => {}),
    revokeWorkspace: vi.fn(async () => {}),
    updatePreferences: vi.fn(async () => {}),
    startTask: vi.fn(async () => {}),
    continueTask: vi.fn(async () => {}),
    resetSession: vi.fn(async () => {}),
    switchConversation: vi.fn(async () => ({ openedNewTab: false })),
    enqueueSteering: vi.fn(async () => {}),
    steerSubagent: vi.fn(async () => {}),
    stopSubagent: vi.fn(async () => {}),
    applySubagentWorktree: vi.fn(async () => []),
    discardSubagentWorktree: vi.fn(async () => {}),
    stopBackgroundJob: vi.fn(async () => {}),
    confirmSend: vi.fn(async () => {}),
    decideApproval: vi.fn(async () => {}),
    pause: vi.fn(async () => {}),
    resume: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
    requestCompaction: vi.fn(async () => ''),
    restoreLatestCheckpoint: vi.fn(async () => []),
  };
}

function makeBaseState(overrides: Partial<BridgeDashboardState> = {}): BridgeDashboardState {
  return {
    hostConnected: true,
    hostError: null,
    hostInfo: {
      hostName: 'gcb-host',
      protocolVersion: 1,
      hostVersion: '0.2.2',
      os: 'windows',
      arch: 'x64',
      maxFrameBytes: 262144,
      privilegeNotice: 'local',
      capabilities: [],
    },
    workspaces: [
      {
        workspaceId: 'ws-1',
        name: 'gemini-coding-bridge',
        displayHint: 'E:\\repo',
        allowSendToGemini: true,
        lastUsedAtMs: 1_700_000_000_000,
      },
    ],
    preferences: { ...DEFAULT_PREFERENCES, selectedWorkspaceId: 'ws-1' },
    activeTabGemini: {
      tabId: 1,
      platform: 'gemini',
      conversationKey: 'conv:ms-1',
      documentId: 'doc-1',
      generating: false,
      hasDraft: false,
      boundToCurrentTab: true,
    },
    checkpoint: null,
    recentSessions: [],
    sidebarConversations: [],
    ...overrides,
  };
}

describe('1. Inline Timeline Model-Switch Notice ("── 模型已从 X 更改为 Y ⓘ ──")', () => {
  it('coalesces consecutive model switches and removes redundant switch-back before any turn runs', () => {
    const msgs: TaskCheckpoint['messages'] = [
      {
        id: 'u-1',
        role: 'user',
        round: 1,
        timestampMs: 1_000,
        parts: [{ kind: 'text', text: '分析项目结构' }],
      },
    ];

    expect(
      appendOrCoalesceModelSwitchMessage(msgs, {
        fromModel: 'DeepSeek-V4.1-Flash',
        toModel: 'MiniMax-M4',
        round: 1,
        timestampMs: 2_000,
      }),
    ).toBe(true);
    expect(msgs).toHaveLength(2);
    expect(msgs[1]?.parts[0]).toEqual({
      kind: 'model_switch',
      fromModel: 'DeepSeek-V4.1-Flash',
      toModel: 'MiniMax-M4',
    });

    // Consecutive switch B -> C coalesces to A -> C
    expect(
      appendOrCoalesceModelSwitchMessage(msgs, {
        fromModel: 'MiniMax-M4',
        toModel: 'Gemini 2.5 Pro',
        round: 1,
        timestampMs: 2_500,
      }),
    ).toBe(true);
    expect(msgs).toHaveLength(2);
    expect(msgs[1]?.parts[0]).toEqual({
      kind: 'model_switch',
      fromModel: 'DeepSeek-V4.1-Flash',
      toModel: 'Gemini 2.5 Pro',
    });

    // Switching right back to original A removes the pending notice completely
    expect(
      appendOrCoalesceModelSwitchMessage(msgs, {
        fromModel: 'Gemini 2.5 Pro',
        toModel: 'DeepSeek-V4.1-Flash',
        round: 1,
        timestampMs: 3_000,
      }),
    ).toBe(true);
    expect(msgs).toHaveLength(1);
  });

  it('renders centered horizontal divider with info icon tooltip across completed, mid-run collapsed, and expanded turns', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const ui = enhanceWorkbenchTimelineAndTooltips(root, mountWorkbenchApp(root, makeWorkbenchController()));

    const cp: TaskCheckpoint = {
      sessionId: 's-m4h9k2p1-abcd',
      projectName: 'gemini-coding-bridge',
      os: 'windows',
      platform: 'gemini',
      binding: {
        tabId: 1,
        documentId: 'doc-1',
        conversationKey: 'conv:ms-1',
        route: '/app/ms-1',
        workspaceId: 'ws-1',
      },
      mode: 'agent',
      autoSend: true,
      state: 'COMPLETED',
      round: 3,
      maxRounds: 24,
      requestId: 'r3',
      pendingOutboundText: null,
      pendingNextRequestId: null,
      pendingNextRound: null,
      pendingApproval: null,
      activeJobId: null,
      operations: [],
      recentSummary: '已完成',
      modifiedFiles: [],
      testStatus: 'passed',
      pauseReason: null,
      aiQuestion: null,
      finalSummary: '完成修改',
      logs: [],
      messages: [
        {
          id: 'u-1',
          role: 'user',
          round: 1,
          timestampMs: 10_000,
          parts: [{ kind: 'text', text: '第一步读取配置' }],
        },
        {
          id: 'a-1',
          role: 'assistant',
          round: 1,
          timestampMs: 12_000,
          parts: [
            {
              kind: 'tool_chain',
              items: [
                {
                  id: 'tc-1',
                  toolName: 'read_files',
                  summary: '读取 package.json',
                  status: 'ok',
                },
              ],
            },
          ],
        },
        // Mid-run model switch between R1 tool call and R2 completion!
        {
          id: 'sys-ms-mid',
          role: 'system',
          round: 1,
          timestampMs: 13_000,
          parts: [
            {
              kind: 'model_switch',
              fromModel: 'DeepSeek-V4.1-Flash',
              toModel: 'MiniMax-M4',
            },
          ],
        },
        {
          id: 'a-2',
          role: 'assistant',
          round: 2,
          timestampMs: 15_000,
          parts: [
            { kind: 'text', text: '已完成配置检查。' },
            {
              kind: 'walkthrough',
              summary: '已完成配置检查。',
              modifiedFiles: [],
              testStatus: 'not_run',
              rounds: 2,
            },
          ],
        },
        // Post-turn model switch before next user turn!
        {
          id: 'sys-ms-post',
          role: 'system',
          round: 2,
          timestampMs: 18_000,
          parts: [
            {
              kind: 'model_switch',
              fromModel: 'MiniMax-M4',
              toModel: 'Gemini 2.5 Pro',
            },
          ],
        },
      ],
      startedAtMs: 10_000,
      updatedAtMs: 18_000,
    };

    ui.updateState(makeBaseState({ checkpoint: cp }));

    const dividers = Array.from(
      root.querySelectorAll<HTMLElement>('[data-testid="wb-model-switch-divider"]'),
    );
    // Both mid-run switch (even while process drawer is collapsed!) and post-turn switch stay visible
    expect(dividers).toHaveLength(2);
    expect(dividers[0]?.textContent?.trim()).toBe(
      formatModelSwitchDividerText('DeepSeek-V4.1-Flash', 'MiniMax-M4'),
    );
    expect(dividers[1]?.textContent?.trim()).toBe(
      formatModelSwitchDividerText('MiniMax-M4', 'Gemini 2.5 Pro'),
    );
    expect(dividers[0]?.querySelectorAll('.wb-model-switch-divider-line')).toHaveLength(2);

    // Hovering info icon triggers Workbench tooltip with explanation
    const infoIcon = dividers[0]!.querySelector<HTMLElement>(
      '[data-testid="wb-model-switch-divider-info"]',
    )!;
    expect(infoIcon.dataset.tip).toBe(MODEL_SWITCH_TIMELINE_TOOLTIP);
    infoIcon.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    const floatTip = document.querySelector<HTMLElement>('.wb-float-tip')!;
    expect(floatTip).not.toBeNull();
    expect(floatTip.style.display).toBe('block');
    expect(floatTip.textContent).toBe(MODEL_SWITCH_TIMELINE_TOOLTIP);

    // Expanding intermediate process steps renders the mid-run divider inside process steps without duplicating it
    const procToggle = root.querySelector<HTMLButtonElement>('[data-testid="wb-process-toggle"]')!;
    procToggle.click();
    const expandedDividers = Array.from(
      root.querySelectorAll<HTMLElement>('[data-testid="wb-model-switch-divider"]'),
    );
    expect(expandedDividers).toHaveLength(2);
    expect(
      root
        .querySelector('[data-testid="wb-process-steps"]')
        ?.querySelector('[data-testid="wb-model-switch-divider"]')
        ?.textContent?.trim(),
    ).toBe('模型已从 DeepSeek-V4.1-Flash 更改为 MiniMax-M4');

    root.remove();
  });

  it('records model switches in AgentRuntime across live switch, continueUserConversation, editAndRerunMessage, and DOM sync', async () => {
    const store = new MemoryStore();
    const fake = makeFakeAdapter();
    const runtime = new AgentRuntime(fake.adapter, makeFakeHost(), store, {
      aiPollIntervalMs: 60_000,
    });

    await runtime.startTask({
      tabId: 1,
      workspaceId: 'ws-1',
      userTask: '实现登录接口',
      mode: 'agent',
      autoSend: false,
      platform: 'gemini',
    });
    const started = runtime.getCheckpoint()!;
    initializeCheckpointStartAndModel(started, { modelLabel: 'Fast' });
    expect(started.activeModelLabel).toBe('Fast');
    expect(typeof started.startedAtMs).toBe('number');
    expect(started.startedAtMs).toBeGreaterThan(0);

    // 1. Live picker switch records inline divider
    const { messageMutated: changed } = recordModelSwitchOnCheckpoint(runtime.getCheckpoint(), {
      fromModel: 'Fast',
      toModel: 'Thinking',
    });
    expect(changed).toBe(true);
    expect(runtime.getCheckpoint()?.activeModelLabel).toBe('Thinking');
    expect(runtime.getCheckpoint()?.messages?.map((m) => m.role)).toEqual(['user', 'system']);

    // Simulate assistant finishing R1 and then continuing with a new modelLabel ("Pro")
    fake.setSnapshot({
      userTurnCount: 1,
      assistantTurnCount: 1,
      assistantMessageKey: 'a-1',
      text: '登录接口已完成',
    });
    recordModelSwitchOnCheckpoint(runtime.getCheckpoint(), { toModel: 'Pro' });
    await runtime.continueUserConversation({
      userMessage: '补充单元测试',
      sendImmediately: false,
    });

    const cpAfterCont = runtime.getCheckpoint()!;
    expect(cpAfterCont.activeModelLabel).toBe('Pro');
    const switchMsgs = (cpAfterCont.messages ?? []).filter((m) => m.role === 'system');
    // Note: trailing `Fast -> Thinking` before R2 user message coalesced cleanly with `Thinking -> Pro` into `Fast -> Pro`!
    expect(switchMsgs).toHaveLength(1);
    expect(switchMsgs[0]?.parts[0]).toEqual({
      kind: 'model_switch',
      fromModel: 'Fast',
      toModel: 'Pro',
    });

    // DOM reconciliation preserves system model_switch messages in place
    const reconciled = reconcileCheckpointWithDomTranscript(
      cpAfterCont,
      {
        documentId: 'doc-1',
        conversationKey: 'conv:ms-1',
        route: '/app/ms-1',
        generating: false,
        turns: [
          {
            index: 0,
            messageKey: 'dom-u-1',
            role: 'user',
            rawText: '实现登录接口',
          },
          {
            index: 1,
            messageKey: 'dom-u-2',
            role: 'user',
            rawText: '补充单元测试',
          },
        ],
      },
      {
        platform: 'gemini',
        tabId: 1,
        workspaceId: 'ws-1',
        projectName: 'gemini-coding-bridge',
        os: 'windows',
        mode: 'agent',
        autoSend: false,
      },
    );
    expect(
      reconciled.checkpoint?.messages?.some(
        (m) =>
          m.role === 'system' &&
          m.parts[0]?.kind === 'model_switch' &&
          m.parts[0].fromModel === 'Fast' &&
          m.parts[0].toModel === 'Pro',
      ),
    ).toBe(true);

    // Edit-and-rerun on Turn 2 (index 1) with a new model updates the divider right before Turn 2
    fake.setSnapshot({ userTurnCount: 2 });
    const desiredModel = { currentLabel: 'Ultra', primaryLabel: 'Ultra', updatedAtMs: Date.now() };
    const rerunRes = await runtime.editAndRerunMessage({
      originalText: '补充单元测试',
      newText: '补充完整的集成测试',
      userTurnIndex: 1,
      desiredModel,
      modelChanged: true,
    });
    applyEditRerunModelSwitchOnCheckpoint(runtime.getCheckpoint(), {
      desiredModel,
      modelChanged: true,
      previousModelLabel: 'Pro',
    });
    const msgsAfterEdit = runtime.getCheckpoint()?.messages ?? rerunRes.checkpoint.messages ?? [];
    expect(msgsAfterEdit.map((m) => m.role)).toEqual(['user', 'system', 'user']);
    expect(msgsAfterEdit[1]?.parts[0]).toEqual({
      kind: 'model_switch',
      fromModel: 'Fast',
      toModel: 'Ultra',
    });
  });

  it('emits onModelSwitched from mountWorkbenchModelPicker on user & in-page changes without false positives across tab switches', async () => {
    const root = document.createElement('div');
    const compRight = document.createElement('div');
    compRight.className = 'wb-composer-right';
    root.appendChild(compRight);
    document.body.appendChild(root);

    const options: ModelPickerOptionInfo[] = [
      { label: 'Fast', description: 'Fast', selected: true },
      { label: 'Pro', description: 'Pro', selected: false },
    ];
    const onModelSwitched = vi.fn();
    const picker = mountWorkbenchModelPicker(
      root,
      {
        fetchModelPicker: vi.fn(async () => ({ currentLabel: 'Fast', options })),
        selectModel: vi.fn(async (label: string) => ({
          currentLabel: label,
          options: options.map((o) => ({ ...o, selected: o.label === label })),
          applied: true,
        })),
        onModelSwitched,
      },
      document,
      {
        initialSelection: { currentLabel: 'Fast', primaryLabel: 'Fast', updatedAtMs: 1 },
        initialOptions: options,
      },
    );

    picker.setTaskRunning(false, 'gemini:1:conv:a');
    expect(picker.getCurrentDisplayLabel()).toBe('Fast');

    const btn = root.querySelector<HTMLButtonElement>('[data-testid="wb-composer-model-btn"]')!;
    btn.click();
    await vi.waitFor(() => {
      expect(document.querySelectorAll('[data-testid="wb-composer-model-option"]').length).toBe(2);
    });
    Array.from(document.querySelectorAll<HTMLButtonElement>('[data-testid="wb-composer-model-option"]'))
      .find((el) => el.textContent?.includes('Pro'))!
      .click();

    expect(onModelSwitched).toHaveBeenCalledTimes(1);
    expect(onModelSwitched).toHaveBeenLastCalledWith({
      fromModel: 'Fast',
      toModel: 'Pro',
      source: 'user',
    });

    // Switching context to a different tab ('gemini:2:conv:b') whose baseline model is 'Fast' must NOT fire a false page switch
    picker.setTaskRunning(false, 'gemini:2:conv:b');
    picker.updateSnapshot({ currentLabel: 'Fast', options });
    expect(onModelSwitched).toHaveBeenCalledTimes(1);

    // Subsequent genuine in-page model change on tab 2 DOES fire onModelSwitched with source: 'page'
    picker.updateSnapshot({
      currentLabel: 'Pro',
      options: options.map((o) => ({ ...o, selected: o.label === 'Pro' })),
    });
    expect(onModelSwitched).toHaveBeenCalledTimes(2);
    expect(onModelSwitched).toHaveBeenLastCalledWith({
      fromModel: 'Fast',
      toModel: 'Pro',
      source: 'page',
    });

    // Preserves DOM-backfilled turn grouping when a model_switch trails a historical report
    const segs = groupChatTimelineSegments([
      {
        id: 'u1',
        role: 'user',
        round: 1,
        timestampMs: 100,
        parts: [{ kind: 'text', text: '检查构建' }],
      },
      {
        id: 'a1',
        role: 'assistant',
        round: 1,
        timestampMs: 200,
        parts: [
          {
            kind: 'tool_card',
            item: { id: 'c1', toolName: 'run_command', summary: 'npm test', status: 'ok' },
          },
        ],
      },
      {
        id: 'a2',
        role: 'assistant',
        round: 2,
        timestampMs: 300,
        parts: [{ kind: 'text', text: '构建与测试全部通过。' }],
      },
      {
        id: 'ms1',
        role: 'system',
        round: 2,
        timestampMs: 350,
        parts: [{ kind: 'model_switch', fromModel: 'Fast', toModel: 'Pro' }],
      },
      {
        id: 'u2',
        role: 'user',
        round: 3,
        timestampMs: 400,
        parts: [{ kind: 'text', text: '继续部署' }],
      },
    ]);
    expect(segs[0]?.completed).toBe(true);
    expect(segs[0]?.trailingMessages).toHaveLength(1);
    expect(segs[0]?.trailingMessages[0]?.id).toBe('ms1');

    picker.dispose();
    root.remove();
  });

  it('prevents stale restores, in-flight refresh races, and silent host rejections from reverting a switched model', async () => {
    const root = document.createElement('div');
    const compRight = document.createElement('div');
    compRight.className = 'wb-composer-right';
    root.appendChild(compRight);
    document.body.appendChild(root);

    const options: ModelPickerOptionInfo[] = [
      { label: 'Code and complex work', description: '4 Carbon', selected: true },
      { label: 'Deeper analysis', description: '4 Neon', selected: false },
      { label: 'High', description: 'Extra thorough', submenuParent: 'Thinking level', selected: true },
    ];

    let resolveSlowFetch: ((v: { currentLabel: string; options: ModelPickerOptionInfo[] }) => void) | null =
      null;
    const fetchModelPicker = vi.fn(
      () =>
        new Promise<{ currentLabel: string; options: ModelPickerOptionInfo[] }>((resolve) => {
          resolveSlowFetch = resolve;
        }),
    );
    const applyModelSelection = vi.fn(async () => ({
      currentLabel: 'Neon High',
      options: options.map((o) =>
        o.submenuParent ? o : { ...o, selected: o.label === 'Deeper analysis' },
      ),
      applied: true,
    }));
    const onSelectionChanged = vi.fn();
    const onModelSwitched = vi.fn();

    // 1. Boot with initialRestoreOnSync: false on an existing conversation whose page is already Neon High
    const picker1 = mountWorkbenchModelPicker(
      root,
      {
        fetchModelPicker: vi.fn(async () => ({
          currentLabel: 'Neon High',
          options: options.map((o) =>
            o.submenuParent ? o : { ...o, selected: o.label === 'Deeper analysis' },
          ),
        })),
        selectModel: vi.fn(async () => null),
        applyModelSelection,
        onSelectionChanged,
        onModelSwitched,
      },
      document,
      {
        initialSelection: {
          currentLabel: 'Carbon High',
          primaryLabel: 'Code and complex work',
          submenuParent: 'Thinking level',
          submenuLabel: 'High',
          updatedAtMs: 1,
        },
        initialRestoreOnSync: false,
        initialOptions: options,
      },
    );

    picker1.setPersistedContext({ readOnly: false, selection: null, restoreOnNextSync: false });
    picker1.refreshNow({ restoreSaved: false });
    await vi.waitFor(() => {
      expect(picker1.getCurrentDisplayLabel()).toBe('Neon High');
    });
    expect(applyModelSelection).not.toHaveBeenCalled();
    expect(onSelectionChanged).toHaveBeenCalledWith(
      expect.objectContaining({ currentLabel: 'Neon High' }),
      'baseline',
    );
    picker1.dispose();
    compRight.innerHTML = '';

    // 2. Stale in-flight refreshNow must NOT overwrite a user's newer model switch
    onSelectionChanged.mockClear();
    onModelSwitched.mockClear();
    let silentReject = false;
    const selectModel = vi.fn(async () => ({
      currentLabel: silentReject ? 'Carbon High' : 'Neon High',
      options: options.map((o) =>
        o.submenuParent
          ? o
          : { ...o, selected: o.label === (silentReject ? 'Code and complex work' : 'Deeper analysis') },
      ),
      applied: true,
    }));
    const picker2 = mountWorkbenchModelPicker(
      root,
      {
        fetchModelPicker,
        selectModel,
        applyModelSelection,
        onSelectionChanged,
        onModelSwitched,
      },
      document,
      {
        initialSelection: {
          currentLabel: 'Carbon High',
          primaryLabel: 'Code and complex work',
          submenuParent: 'Thinking level',
          submenuLabel: 'High',
          updatedAtMs: 1,
        },
        initialRestoreOnSync: false,
        initialOptions: options,
      },
    );
    picker2.setTaskRunning(false, 'gemini:1:conv:race');
    picker2.refreshNow({ restoreSaved: false });
    expect(resolveSlowFetch).not.toBeNull();

    // User switches to Neon High before the earlier refreshNow finishes
    const btn2 = root.querySelector<HTMLButtonElement>('[data-testid="wb-composer-model-btn"]')!;
    btn2.click();
    await vi.waitFor(() => {
      expect(document.querySelectorAll('[data-testid="wb-composer-model-option"]').length).toBe(2);
    });
    Array.from(document.querySelectorAll<HTMLButtonElement>('[data-testid="wb-composer-model-option"]'))
      .find((el) => el.textContent?.includes('4 Neon'))!
      .click();
    await vi.waitFor(() => {
      expect(selectModel).toHaveBeenCalledTimes(1);
    });

    // Now the stale refreshNow resolves with Carbon High -> must be ignored!
    resolveSlowFetch!({ currentLabel: 'Carbon High', options });
    await Promise.resolve();
    await Promise.resolve();
    expect(picker2.getCurrentDisplayLabel()).toBe('Neon High');
    expect(picker2.getDesiredSelection()?.currentLabel).toBe('Neon High');

    // 3. Switching context clears needsInitialRestore and records incoming snapshot as baseline, not page
    picker2.setPersistedContext({
      readOnly: false,
      selection: {
        currentLabel: 'Carbon High',
        primaryLabel: 'Code and complex work',
        submenuParent: 'Thinking level',
        submenuLabel: 'High',
      },
      restoreOnNextSync: true,
    });
    onSelectionChanged.mockClear();
    onModelSwitched.mockClear();
    picker2.setTaskRunning(false, 'gemini:2:conv:other');
    picker2.updateSnapshot({
      currentLabel: 'Neon High',
      options: options.map((o) =>
        o.submenuParent ? o : { ...o, selected: o.label === 'Deeper analysis' },
      ),
    });
    expect(applyModelSelection).not.toHaveBeenCalled();
    expect(onModelSwitched).not.toHaveBeenCalled();
    expect(onSelectionChanged).toHaveBeenCalledWith(
      expect.objectContaining({ currentLabel: 'Neon High' }),
      'baseline',
    );
    picker2.dispose();
    compRight.innerHTML = '';

    // 4. Silent mid-run host rejection (applied: true but page stayed on previous model) queues pending instead of reverting
    silentReject = true;
    applyModelSelection.mockClear();
    const picker3 = mountWorkbenchModelPicker(
      root,
      {
        fetchModelPicker: vi.fn(async () => ({ currentLabel: 'Carbon High', options })),
        selectModel,
        applyModelSelection,
        onSelectionChanged,
      },
      document,
      {
        initialSelection: {
          currentLabel: 'Carbon High',
          primaryLabel: 'Code and complex work',
          submenuParent: 'Thinking level',
          submenuLabel: 'High',
        },
        initialRestoreOnSync: false,
        initialOptions: options,
      },
    );
    picker3.setTaskRunning(true, 'gemini:1:conv:midrun');
    const btn3 = root.querySelector<HTMLButtonElement>('[data-testid="wb-composer-model-btn"]')!;
    btn3.click();
    await vi.waitFor(() => {
      expect(document.querySelectorAll('[data-testid="wb-composer-model-option"]').length).toBe(2);
    });
    Array.from(document.querySelectorAll<HTMLButtonElement>('[data-testid="wb-composer-model-option"]'))
      .find((el) => el.textContent?.includes('4 Neon'))!
      .click();
    await vi.waitFor(() => {
      expect(btn3.classList.contains('has-pending-model')).toBe(true);
    });
    expect(picker3.getCurrentDisplayLabel()).toBe('Neon High');
    expect(picker3.getDesiredSelection()?.currentLabel).toBe('Neon High');

    picker3.flushPendingSelection();
    await vi.waitFor(() => {
      expect(applyModelSelection).toHaveBeenCalledWith(
        expect.objectContaining({ currentLabel: 'Neon High', primaryLabel: 'Deeper analysis' }),
      );
      expect(btn3.classList.contains('has-pending-model')).toBe(false);
    });

    picker3.dispose();
    root.remove();
  });

  it('reconstructs persisted selection from checkpoint activeModelLabel and resets conv:new restore when switching to an existing conversation', async () => {
    const options: ModelPickerOptionInfo[] = [
      { label: 'Auto', description: 'Adapts to your needs', selected: false },
      { label: 'Deeper analysis', description: '4 Neon', selected: false },
      { label: 'Code and complex work', description: '4 Carbon', selected: false },
      { label: 'Low', description: 'Fast and efficient', submenuParent: 'Thinking level', selected: false },
      { label: 'High', description: 'Extra thorough', submenuParent: 'Thinking level', selected: false },
    ];

    expect(buildPersistedSelectionFromModelLabel('Neon High', options)).toEqual(
      expect.objectContaining({
        currentLabel: 'Neon High',
        primaryLabel: 'Deeper analysis',
        submenuParent: 'Thinking level',
        submenuLabel: 'High',
      }),
    );
    expect(buildPersistedSelectionFromModelLabel('Auto', options)).toEqual(
      expect.objectContaining({
        currentLabel: 'Auto',
        primaryLabel: 'Auto',
      }),
    );
    expect(buildPersistedSelectionFromModelLabel('Auto', options)?.submenuLabel).toBeUndefined();

    const root = document.createElement('div');
    const compRight = document.createElement('div');
    compRight.className = 'wb-composer-right';
    root.appendChild(compRight);
    document.body.appendChild(root);

    const applyModelSelection = vi.fn(async (sel: { currentLabel: string }) => ({
      currentLabel: sel.currentLabel,
      options,
      applied: true,
    }));
    const onSelectionChanged = vi.fn();
    const picker = mountWorkbenchModelPicker(
      root,
      {
        fetchModelPicker: vi.fn(async () => ({ currentLabel: 'Neon High', options })),
        selectModel: vi.fn(async () => null),
        applyModelSelection,
        onSelectionChanged,
      },
      document,
      {
        initialSelection: null,
        initialRestoreOnSync: false,
        initialOptions: options,
      },
    );

    // 1. Start on blank conv:new with global model = Neon High
    picker.setTaskRunning(false, 'gemini:1:conv:new');
    picker.setPersistedContext({
      readOnly: false,
      selection: {
        currentLabel: 'Neon High',
        primaryLabel: 'Deeper analysis',
        submenuParent: 'Thinking level',
        submenuLabel: 'High',
      },
      restoreOnNextSync: true,
    });
    expect(picker.getCurrentDisplayLabel()).toBe('Neon High');

    // 2. Click existing conversation conv:existing in sidebar on the same tab (isRouteUpgrade: false!)
    // Must clear conv:new's pending restore and apply conv:existing's own Carbon High model.
    picker.setTaskRunning(false, 'gemini:1:conv:existing', { isRouteUpgrade: false });
    const ownedCarbon = buildPersistedSelectionFromModelLabel('Carbon High', options)!;
    picker.setPersistedContext({
      readOnly: false,
      selection: ownedCarbon,
      restoreOnNextSync: true,
    });
    picker.refreshNow({ restoreSaved: true });

    await vi.waitFor(() => {
      expect(applyModelSelection).toHaveBeenCalledWith(
        expect.objectContaining({
          currentLabel: 'Carbon High',
          primaryLabel: 'Code and complex work',
          submenuParent: 'Thinking level',
          submenuLabel: 'High',
        }),
      );
    });
    expect(picker.getCurrentDisplayLabel()).toBe('Carbon High');

    picker.dispose();
    root.remove();
  });
});

describe('2. Left Sidebar Task List Tooltip Start Time ("Started ...")', () => {
  it('formats same-day, same-year, and cross-year Started & Updated labels consistently', () => {
    const now = new Date(2026, 11, 14, 15, 30, 0).getTime();
    const sameDay = new Date(2026, 11, 14, 8, 5, 0).getTime();
    const sameYear = new Date(2026, 10, 3, 19, 42, 0).getTime();
    const prevYear = new Date(2025, 4, 9, 7, 18, 0).getTime();

    expect(formatSessionStartedLabel(sameDay, now)).toBe('Started 08:05');
    expect(formatSessionUpdatedLabel(sameDay, now)).toBe('Updated 08:05');
    expect(formatSessionStartedLabel(sameYear, now)).toBe('Started 11-03 19:42');
    expect(formatSessionStartedLabel(prevYear, now)).toBe('Started 2025-05-09 07:18');
  });

  it('derives earliest task start time from explicit startedAtMs, messages, logs, base36 sessionId, and merged chains', () => {
    const encodedTs = new Date(2026, 11, 14, 9, 12, 0).getTime();
    const realSessionId = `s-${encodedTs.toString(36)}-k9p2`;
    expect(parseSessionIdStartedAtMs(realSessionId)).toBe(encodedTs);
    expect(parseSessionIdStartedAtMs('s-foundry')).toBeUndefined();

    const cpOld: TaskCheckpoint = {
      sessionId: realSessionId,
      projectName: 'gcb',
      os: 'windows',
      platform: 'gemini',
      binding: {
        tabId: 1,
        documentId: 'd1',
        conversationKey: 'conv:chain-1',
        workspaceId: 'ws-1',
      },
      mode: 'agent',
      autoSend: true,
      state: 'COMPLETED',
      round: 1,
      maxRounds: 24,
      requestId: 'r1',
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
      finalSummary: 'ok',
      logs: [],
      messages: [
        {
          id: 'u1',
          role: 'user',
          round: 1,
          timestampMs: encodedTs + 5_000,
          parts: [{ kind: 'text', text: 'first' }],
        },
      ],
      updatedAtMs: encodedTs + 60_000,
    };

    const cpNew: TaskCheckpoint = {
      ...structuredClone(cpOld),
      sessionId: `s-${(encodedTs + 120_000).toString(36)}-z1x2`,
      round: 2,
      messages: [
        {
          id: 'u2',
          role: 'user',
          round: 2,
          timestampMs: encodedTs + 120_000,
          parts: [{ kind: 'text', text: 'second' }],
        },
      ],
      updatedAtMs: encodedTs + 180_000,
    };

    expect(resolveCheckpointStartedAtMs(cpOld)).toBe(encodedTs);
    const merged = mergeConversationCheckpoints([cpOld, cpNew])!;
    expect(merged.checkpoint.startedAtMs).toBe(encodedTs);

    const summaries = summarizeRecentSessions([cpOld, cpNew]);
    expect(summaries).toHaveLength(1);
    expect(summaries[0]?.startedAtMs).toBe(encodedTs);
    expect(summaries[0]?.updatedAtMs).toBe(encodedTs + 180_000);

    const tree = buildSidebarTreeModel({
      workspaces: [{ workspaceId: 'ws-1', name: 'gcb', displayHint: 'E:\\gcb', allowSendToGemini: true, lastUsedAtMs: 1 }],
      selectedWorkspaceId: 'ws-1',
      checkpoint: null,
      recentSessions: summaries,
      nativeConversations: [],
      pinnedProjects: new Set(),
      collapsedProjects: new Set(),
      expandedMoreProjects: new Set(),
      pinnedOverrides: {},
      unreadOverrides: {},
      archivedSessions: new Set(),
      customTitles: {},
      showArchivedSessions: false,
      sortMode: 'recent',
      nowMs: encodedTs + 300_000,
    });
    expect(tree.projects[0]?.items[0]?.startedAtMs).toBe(encodedTs);
  });

  it('augments sidebar session hover tooltip with Started row above Updated row', () => {
    const now = new Date(2026, 11, 14, 10, 30, 0).getTime();
    const startedAt = new Date(2026, 11, 14, 8, 12, 0).getTime();
    const updatedAt = new Date(2026, 11, 14, 9, 48, 0).getTime();
    vi.useFakeTimers();
    vi.setSystemTime(now);
    try {
      const root = document.createElement('div');
      document.body.appendChild(root);
      const ui = enhanceWorkbenchTimelineAndTooltips(
        root,
        mountWorkbenchApp(root, makeWorkbenchController()),
      );
      ui.updateState(
        makeBaseState({
          recentSessions: [
            {
              sessionId: `s-${startedAt.toString(36)}-k1m2`,
              platform: 'gemini',
              conversationKey: 'conv:tip-start-1',
              route: '/app/tip-start-1',
              workspaceId: 'ws-1',
              projectName: 'gemini-coding-bridge',
              title: '实现工作台开始时间悬浮提示',
              round: 2,
              state: 'COMPLETED',
              summary: '已完成',
              startedAtMs: startedAt,
              updatedAtMs: updatedAt,
            },
          ],
        }),
      );

      const mainBtn = root.querySelector<HTMLButtonElement>(
        '.wb-sidebar-item[data-session-key="gemini::conv:tip-start-1"] .wb-sidebar-item-btn',
      )!;
      mainBtn.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      const tip = document.querySelector<HTMLElement>('[data-testid="wb-sidebar-session-tooltip"]')!;
      expect(tip.style.display).toBe('block');
      const rows = Array.from(tip.querySelectorAll('.wb-sidebar-session-tip-row')).map((n) =>
        n.textContent?.trim(),
      );
      expect(rows).toEqual(['gemini-coding-bridge', 'Started 08:12', 'Updated 09:48']);
      root.remove();
    } finally {
      vi.useRealTimers();
    }
  });
});
