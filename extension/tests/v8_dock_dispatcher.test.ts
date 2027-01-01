import { describe, expect, it, vi } from 'vitest';
import {
  AdapterEvent,
  ConversationBinding,
  ConversationSnapshot,
  PlatformAdapter,
  SendMessageOptions,
  SendReceipt,
} from '../src/adapter/common/types';
import {
  HostHelloInfo,
  OperationStatusInfo,
  PermissionMode,
  SessionExportInfo,
  ToolClient,
  ToolPreviewInfo,
  WorkspaceSummary,
} from '../src/native/client';
import { HostCommandEnvelope, NativeTransport } from '../src/native/transport';
import { ToolName } from '../src/protocol/schemas';
import { BridgeDashboardState } from '../src/runtime-messages';
import { DEFAULT_PREFERENCES } from '../src/storage/preferences';
import { DockDispatcher, formatCallerAgentBadge } from '../src/subagent/dock-dispatcher';
import { ManagedWorkerTabPool } from '../src/subagent/tab-pool';
import { enhanceWorkbenchWithDockUi, DockUiController } from '../src/workbench/dock-workbench-ui';
import { buildSidebarTreeModel } from '../src/workbench/sidebar-model';
import { mountWorkbenchApp, WorkbenchController } from '../entrypoints/workbench/ui';

class ScriptedWorkerTabAdapter implements PlatformAdapter {
  private readonly listeners = new Set<(ev: AdapterEvent) => void>();
  private turnCount = 0;
  public readonly sentPrompts: string[] = [];
  public readonly sendOptions: Array<SendMessageOptions | undefined> = [];
  public stopCalledCount = 0;
  public autoRespond = true;

  constructor(
    public readonly tabId: number,
    public readonly initialUrl: string,
    private readonly responder: (
      promptText: string,
      hdr: { session: string; request: string; round: number },
    ) => Promise<string> | string,
  ) {}

  private extractHeader(text: string): { session: string; request: string; round: number } {
    const m1 = text.match(/session="([^"]+)"\s*\|\s*request="([^"]+)"\s*\|\s*round=(\d+)/);
    if (m1) {
      return { session: m1[1]!, request: m1[2]!, round: Number(m1[3]!) };
    }
    const nextMatch = text.match(
      /"session"\s*:\s*"([^"]+)"[\s\S]*?"next"\s*:\s*\{\s*"request"\s*:\s*"([^"]+)"\s*,\s*"round"\s*:\s*(\d+)/,
    );
    if (nextMatch) {
      return {
        session: nextMatch[1]!,
        request: nextMatch[2]!,
        round: Number(nextMatch[3]!),
      };
    }
    const fuMatch = text.match(/session="([^"]+)",\s*request="([^"]+)",\s*round=(\d+)/);
    if (fuMatch) {
      return { session: fuMatch[1]!, request: fuMatch[2]!, round: Number(fuMatch[3]!) };
    }
    return { session: 'unknown', request: 'r1', round: 1 };
  }

  async snapshot(): Promise<ConversationSnapshot> {
    return {
      route: `/app/dock-conv-${this.tabId}`,
      conversationKey: `conv:dock-conv-${this.tabId}`,
      assistantMessageKey: `a-${this.turnCount}`,
      userMessageKey: `u-${this.turnCount}`,
      assistantTurnCount: this.turnCount,
      userTurnCount: this.turnCount,
      text: '',
      gcbCodeBlocks: [],
      generating: !this.autoRespond,
      draft: '',
      error: null,
      platformBlocked: false,
      documentId: `doc-${this.tabId}`,
    };
  }

  markTurnBaseline(): void {}

  async send(
    text: string,
    _expected: Pick<ConversationBinding, 'documentId' | 'conversationKey'>,
    options?: SendMessageOptions,
  ): Promise<SendReceipt> {
    this.sentPrompts.push(text);
    this.sendOptions.push(options);
    const baseline = this.turnCount;
    const hdr = this.extractHeader(text);

    if (this.autoRespond) {
      setTimeout(async () => {
        const reply = await this.responder(text, hdr);
        this.turnCount += 1;
        const snap: ConversationSnapshot = {
          route: `/app/dock-conv-${this.tabId}`,
          conversationKey: `conv:dock-conv-${this.tabId}`,
          assistantMessageKey: `a-${this.turnCount}`,
          userMessageKey: `u-${this.turnCount}`,
          assistantTurnCount: this.turnCount,
          userTurnCount: this.turnCount,
          text: reply,
          gcbCodeBlocks: [],
          generating: false,
          draft: '',
          error: null,
          platformBlocked: false,
          documentId: `doc-${this.tabId}`,
        };
        for (const cb of this.listeners) {
          cb({ type: 'turn_completed', snapshot: snap });
        }
      }, 10);
    }

    return {
      ok: true,
      submittedAtMs: Date.now(),
      userMessageKey: `u-${baseline + 1}`,
      assistantBaselineKey: `a-${baseline}`,
      assistantBaselineCount: baseline,
    };
  }

  observe(listener: (event: AdapterEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async stopGeneration(): Promise<void> {
    this.stopCalledCount += 1;
  }
}

class DockMockHost implements ToolClient {
  private readonly cmdListeners = new Set<(cmd: HostCommandEnvelope) => void>();
  public readonly acks: Array<Record<string, unknown>> = [];
  public readonly progresses: Array<Record<string, unknown>> = [];
  public readonly finishes: Array<Record<string, unknown>> = [];
  public readonly executedTools: Array<{ tool: string; args: Record<string, unknown> }> = [];
  public readonly boundModes = new Map<string, PermissionMode>();

  onDisconnect(): () => void {
    return () => {};
  }

  onHostCommand(listener: (cmd: HostCommandEnvelope) => void): () => void {
    this.cmdListeners.add(listener);
    return () => this.cmdListeners.delete(listener);
  }

  async dockTaskAck(params: Record<string, unknown>): Promise<void> {
    this.acks.push(params);
  }

  async dockTaskProgress(params: Record<string, unknown>): Promise<void> {
    this.progresses.push(params);
  }

  async dockTaskFinish(params: Record<string, unknown>): Promise<void> {
    this.finishes.push(params);
  }

  async hello(): Promise<HostHelloInfo> {
    return {
      hostName: 'com.geminicoding.bridge',
      hostVersion: '0.2.2',
      protocolVersion: 1,
      os: 'linux',
      arch: 'x86_64',
      maxFrameBytes: 262144,
      privilegeNotice: 'Current user',
      capabilities: ['rpc.asyncMultiplexed', 'dock.reverseControl'],
    };
  }

  async health(): Promise<Record<string, unknown>> {
    return { status: 'ok' };
  }

  async pickWorkspace(): Promise<WorkspaceSummary> {
    return {
      workspaceId: 'ws-alpha',
      name: 'project-alpha',
      displayHint: '/repos/project-alpha',
      allowSendToGemini: true,
      lastUsedAtMs: Date.now(),
    };
  }

  async listWorkspaces(): Promise<WorkspaceSummary[]> {
    return [await this.pickWorkspace()];
  }

  async revokeWorkspace(): Promise<void> {}

  async bindSession(params: {
    sessionId: string;
    parentSessionId?: string;
    workspaceId: string;
    mode: PermissionMode;
  }): Promise<{ projectName: string }> {
    this.boundModes.set(params.sessionId, params.mode);
    return { projectName: 'project-alpha' };
  }

  async closeSession(): Promise<void> {}

  async previewTool(params: {
    sessionId: string;
    workspaceId: string;
    operationId: string;
    name: ToolName;
    args: Record<string, unknown>;
  }): Promise<ToolPreviewInfo> {
    return {
      operationId: params.operationId,
      tool: params.name,
      requiresApproval: false,
      summary: `allow ${params.name}`,
      expectedHashes: [],
      risks: [],
    };
  }

  async approveTool(): Promise<{ approvalId: string; expiresAtMs: number }> {
    return { approvalId: 'apr-dock-1', expiresAtMs: Date.now() + 60_000 };
  }

  async callTool(params: {
    sessionId: string;
    workspaceId: string;
    operationId: string;
    name: ToolName;
    args: Record<string, unknown>;
  }): Promise<Record<string, unknown>> {
    this.executedTools.push({ tool: params.name, args: params.args });
    if (params.name === 'read_files') {
      return { files: [{ path: '.gcb-task/t1/brief.md', text: '# Goal\nFix parser', hash: 'sha256:1' }] };
    }
    if (params.name === 'write_file') {
      return { files: [{ path: String(params.args.path ?? 'result.md') }] };
    }
    return { ok: true };
  }

  async pollJob(params: { jobId: string }): Promise<Record<string, unknown>> {
    return { jobId: params.jobId, running: false, exitCode: 0, stdout: '', stderr: '' };
  }

  async stopJob(): Promise<Record<string, unknown>> {
    return { stopped: true };
  }

  async operationStatus(operationId: string): Promise<OperationStatusInfo> {
    return { operationId, found: false, state: 'NOT_FOUND' };
  }

  async listCheckpoints(): Promise<[]> {
    return [];
  }

  async restoreCheckpoint(): Promise<{ restoredFiles: string[] }> {
    return { restoredFiles: [] };
  }

  async exportLogs(sessionId?: string): Promise<SessionExportInfo> {
    return {
      dataDirHint: 'test',
      session: {
        sessionId: sessionId ?? 's1',
        workspaceId: 'ws-alpha',
        mode: 'agent',
        modifiedFiles: [],
        lastTestStatus: 'passed',
      },
      operations: [],
    };
  }

  async clearLogs(): Promise<Record<string, unknown>> {
    return {};
  }
}

describe('V8 External Agent Dock & Reverse Native Messaging', () => {
  it('routes reverse host_command frames cleanly without interfering with forward RPC responses', async () => {
    const portListeners: Array<(msg: unknown) => void> = [];
    const postedMessages: Array<{ id: string; method: string }> = [];

    const transport = new NativeTransport(() => ({
      postMessage: (msg: unknown) => {
        postedMessages.push(msg as { id: string; method: string });
      },
      disconnect: () => {},
      onMessage: {
        addListener: (cb: (msg: unknown) => void) => {
          portListeners.push(cb);
        },
      },
      onDisconnect: {
        addListener: () => {},
      },
    }));

    const receivedCommands: HostCommandEnvelope[] = [];
    transport.onHostCommand((cmd) => receivedCommands.push(cmd));

    const helloPromise = transport.request('host.hello', {});
    expect(postedMessages).toHaveLength(1);
    const reqId = postedMessages[0]!.id;

    // Interleave a reverse `host_command` BEFORE the `host.hello` response arrives
    for (const l of portListeners) {
      l({
        v: 1,
        kind: 'host_command',
        cmdId: 'hcmd-1',
        method: 'dock.dispatch',
        params: { taskId: 'task-01', convId: 'conv-01' },
      });
    }

    expect(receivedCommands).toHaveLength(1);
    expect(receivedCommands[0]!.method).toBe('dock.dispatch');
    expect(receivedCommands[0]!.params?.taskId).toBe('task-01');

    // Now deliver the forward RPC response
    for (const l of portListeners) {
      l({
        v: 1,
        id: reqId,
        ok: true,
        result: { hostVersion: '0.2.2' },
      });
    }

    const helloRes = await helloPromise;
    expect(helloRes.hostVersion).toBe('0.2.2');
  });

  it('dispatches background worker tabs without hijacking foreground tabs, reuses parked convId on followup, and recovers via resumeUrl if tab closes', async () => {
    const host = new DockMockHost();
    const createdWorkerTabs: Array<{
      tabId: number;
      url: string;
      adapter: ScriptedWorkerTabAdapter;
      destroyed: boolean;
    }> = [];
    const foregroundUserTabAdapter = new ScriptedWorkerTabAdapter(
      10,
      'https://gemini.google.com/app/user-foreground',
      () => 'foreground',
    );
    let nextWorkerTabId = 200;

    const pool = new ManagedWorkerTabPool(async (_slotId, _subagentId, context) => {
      const tabId = ++nextWorkerTabId;
      const url = context?.resumeUrl ?? 'https://gemini.google.com/app';
      const adapter = new ScriptedWorkerTabAdapter(tabId, url, async (_prompt, hdr) => {
        if (hdr.round === 1) {
          return [
            '读取任务简报并写入结果。',
            '```gcb',
            JSON.stringify({
              v: 1,
              type: 'calls',
              session: hdr.session,
              request: hdr.request,
              round: hdr.round,
              calls: [
                {
                  id: 'c1',
                  name: 'write_file',
                  args: {
                    path: '.gcb-task/task-100/result.md',
                    content: '# Summary\nAll checks green.\nDONE\n',
                  },
                },
              ],
            }),
            '```',
          ].join('\n');
        }
        return [
          '任务已完成。',
          '```gcb',
          JSON.stringify({
            v: 1,
            type: 'done',
            session: hdr.session,
            request: hdr.request,
            round: hdr.round,
            summary: 'Implemented parser fix and verified tests.',
          }),
          '```',
        ].join('\n');
      });
      const record = { tabId, url, adapter, destroyed: false };
      createdWorkerTabs.push(record);
      return {
        tabId,
        adapter,
        destroy: async () => {
          record.destroyed = true;
        },
      };
    }, 2);

    const dispatcher = new DockDispatcher({
      host,
      pool,
      getPreferences: async () => ({
        dockEnabled: true,
        dockDefaultPlatform: 'gemini',
        dockMaxConcurrentSlots: 2,
        dockAutoApproveSafeEdits: true,
      }),
      buildConversationUrl: (_platform, convKey) =>
        `https://gemini.google.com/app/${convKey.replace(/^conv:/, '')}`,
    });

    try {
      const neon = {
        currentLabel: 'Neon High', primaryLabel: 'Deeper analysis',
        submenuParent: 'Thinking level', submenuLabel: 'High',
      };
      const carbon = {
        currentLabel: 'Carbon Low', primaryLabel: 'Carbon',
        submenuParent: 'Thinking level', submenuLabel: 'Low',
      };
      // 1. Dispatch initial task
      await dispatcher.handleHostCommand({
        v: 1,
        kind: 'host_command',
        cmdId: 'hc-1',
        method: 'dock.dispatch',
        params: {
          taskId: 'task-100',
          convId: 'conv-100',
          sessionId: 'dock-sess-100',
          workspaceId: 'ws-alpha',
          workspaceRoot: '/repos/project-alpha',
          effectiveRoot: '/repos/project-alpha',
          callerAgent: 'antigravity-client',
          target: 'gemini-web',
          model: 'Neon',
          modelSelection: neon,
          mode: 'edit',
          autoApproveSafeEdits: true,
        },
      });

      // Foreground user tab was NEVER touched
      expect(foregroundUserTabAdapter.sentPrompts).toHaveLength(0);
      expect(createdWorkerTabs).toHaveLength(1);
      const firstWorkerTabId = createdWorkerTabs[0]!.tabId;
      expect(host.acks[0]?.tabId).toBe(firstWorkerTabId);
      expect(host.boundModes.get('dock-sess-100')).toBe('agent');
      expect(host.executedTools.some((t) => t.tool === 'write_file')).toBe(true);
      const sent = createdWorkerTabs[0]!.adapter.sendOptions;
      expect(sent.length).toBeGreaterThanOrEqual(2);
      for (const opts of sent) expect(opts).toMatchObject({ desiredModel: neon, requireModel: true });
      expect(host.finishes).toHaveLength(1);
      expect(host.finishes[0]?.status).toBe('completed');
      expect(dispatcher.getSlotsSnapshot()[0]?.state).toBe('parked');
      expect(dispatcher.getSlotsSnapshot()[0]?.callerAgent).toBe('Antigravity');

      // 2. Follow-up on the SAME parked `conv-100` reuses the exact same worker tab (no new tab created!)
      await dispatcher.handleHostCommand({
        v: 1,
        kind: 'host_command',
        cmdId: 'hc-2',
        method: 'dock.followup',
        params: {
          taskId: 'task-100',
          convId: 'conv-100',
          triggerPrompt: '请继续补充边界测试并写入 result-r2.md，最后一行写 DONE。',
          modelSelection: carbon,
        },
      });

      expect(createdWorkerTabs).toHaveLength(1);
      expect(host.finishes).toHaveLength(2);
      expect(host.finishes[1]?.status).toBe('completed');
      expect(dispatcher.getSlotsSnapshot()[0]?.turnsUsed).toBe(2);
      expect(sent[sent.length - 1]).toMatchObject({ desiredModel: carbon, requireModel: true });

      // 3. Simulate user accidentally closing the parked background tab, then issuing another follow-up:
      // DockDispatcher must reopen using the saved `conversationUrl` via `resumeUrl`!
      await dispatcher.handleWorkerTabClosed(firstWorkerTabId);
      await dispatcher.handleHostCommand({
        v: 1,
        kind: 'host_command',
        cmdId: 'hc-3',
        method: 'dock.followup',
        params: {
          taskId: 'task-100',
          convId: 'conv-100',
          triggerPrompt: '恢复上下文后继续收尾。',
        },
      });

      expect(createdWorkerTabs).toHaveLength(2);
      expect(createdWorkerTabs[1]!.url).toBe('https://gemini.google.com/app/dock-conv-201');
      expect(host.finishes).toHaveLength(3);
      expect(host.finishes[2]?.status).toBe('completed');
      expect(createdWorkerTabs[1]!.adapter.sendOptions[0]).toMatchObject({
        desiredModel: carbon, requireModel: true,
      });

      // A rejected selection fails the followup before its round number increments.
      vi.spyOn(createdWorkerTabs[1]!.adapter, 'send').mockResolvedValueOnce({
        ok: false, submittedAtMs: Date.now(), userMessageKey: null,
        assistantBaselineKey: null, assistantBaselineCount: 0,
        error: { code: 'INVALID_PROTOCOL', message: 'Cannot confirm Gemini Web model' },
      });
      await dispatcher.handleHostCommand({
        v: 1, kind: 'host_command', cmdId: 'hc-4', method: 'dock.followup',
        params: { taskId: 'task-100', convId: 'conv-100', modelSelection: neon },
      });
      expect(host.finishes[3]).toMatchObject({
        status: 'failed', error: 'Cannot confirm Gemini Web model',
      });
    } finally {
      dispatcher.dispose();
    }
  });

  it('stops generation, destroys worker slot, and reports cancelled on dock.cancel', async () => {
    const host = new DockMockHost();
    let createdAdapter: ScriptedWorkerTabAdapter | null = null;
    let slotDestroyed = false;

    const pool = new ManagedWorkerTabPool(async () => {
      const adapter = new ScriptedWorkerTabAdapter(301, 'https://gemini.google.com/app', () => '');
      adapter.autoRespond = false; // Keep in-flight waiting on model generation
      createdAdapter = adapter;
      return {
        tabId: 301,
        adapter,
        destroy: async () => {
          slotDestroyed = true;
        },
      };
    }, 2);

    const dispatcher = new DockDispatcher({ host, pool });
    try {
      const dispatchPromise = dispatcher.handleHostCommand({
        v: 1,
        kind: 'host_command',
        cmdId: 'hc-cancel-1',
        method: 'dock.dispatch',
        params: {
          taskId: 'task-cancel',
          convId: 'conv-cancel',
          sessionId: 'dock-sess-cancel',
          workspaceId: 'ws-alpha',
          workspaceRoot: '/repos/project-alpha',
          effectiveRoot: '/repos/project-alpha',
          callerAgent: 'Cursor',
        },
      });

      // Wait until worker tab is acquired and waiting on AI
      await vi.waitFor(() => {
        expect(host.acks).toHaveLength(1);
        expect(createdAdapter?.sentPrompts.length).toBe(1);
      });

      // Live summary exposes caller badge & workspace root while running
      const liveSummaries = dispatcher.listLiveDockTaskSummaries();
      expect(liveSummaries).toHaveLength(1);
      expect(liveSummaries[0]!.dockCallerAgent).toBe('Cursor');
      expect(liveSummaries[0]!.dockWorkspaceRoot).toBe('/repos/project-alpha');

      // Send reverse `dock.cancel`
      await dispatcher.handleHostCommand({
        v: 1,
        kind: 'host_command',
        cmdId: 'hc-cancel-2',
        method: 'dock.cancel',
        params: {
          taskId: 'task-cancel',
        },
      });

      await dispatchPromise;

      expect(createdAdapter!.stopCalledCount).toBeGreaterThanOrEqual(1);
      expect(slotDestroyed).toBe(true);
      expect(host.finishes.some((f) => f.status === 'cancelled')).toBe(true);
    } finally {
      dispatcher.dispose();
    }
  });

  it('surfaces caller agent badge, stop/takeover controls, and Dock settings card in Workbench UI', async () => {
    expect(formatCallerAgentBadge('antigravity-mcp')).toBe('Antigravity');
    expect(formatCallerAgentBadge('Cursor IDE')).toBe('Cursor');
    expect(formatCallerAgentBadge('openai-codex-cli')).toBe('Codex');
    expect(formatCallerAgentBadge('claude-code')).toBe('Claude Code');

    const tree = buildSidebarTreeModel({
      workspaces: [
        {
          workspaceId: 'ws-alpha',
          name: 'project-alpha',
          displayHint: '/repos/project-alpha',
          allowSendToGemini: true,
          lastUsedAtMs: 1000,
        },
      ],
      selectedWorkspaceId: 'ws-alpha',
      checkpoint: null,
      recentSessions: [],
      activeTasks: [
        {
          tabId: 305,
          sessionId: 'dock-sess-305',
          platform: 'gemini',
          conversationKey: 'conv:dock-305',
          workspaceId: 'ws-alpha',
          projectName: 'project-alpha',
          title: 'Refactor workspace_resolver',
          state: 'WAIT_AI',
          round: 2,
          currentActivity: '正在思考模块拆分...',
          dockCallerAgent: 'Antigravity',
          dockWorkspaceRoot: '/repos/project-alpha',
          dockTaskId: 'task-305',
          dockConvId: 'conv-305',
          updatedAtMs: 2000,
        },
      ],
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
    });

    expect(tree.projects[0]?.items).toHaveLength(1);
    const dockItem = tree.projects[0]!.items[0]!;
    expect(dockItem.dockCallerAgent).toBe('Antigravity');
    expect(dockItem.dockWorkspaceRoot).toBe('/repos/project-alpha');
    expect(dockItem.dockTaskId).toBe('task-305');

    // Mount Workbench UI and verify badge + Stop action + Config tab Dock card
    const root = document.createElement('div');
    document.body.appendChild(root);
    const stoppedDockTasks: string[] = [];
    const prefPatches: Array<Record<string, unknown>> = [];

    const controller: WorkbenchController & DockUiController = {
      openSetupPage: async () => {},
      openActivityPage: async () => {},
      focusGeminiTab: async () => {},
      pickWorkspace: async () => {},
      selectWorkspace: async () => {},
      updatePreferences: async (patch) => {
        prefPatches.push(patch as Record<string, unknown>);
      },
      startTask: async () => {},
      enqueueSteering: async () => {},
      confirmSend: async () => {},
      decideApproval: async () => {},
      pause: async () => {},
      resume: async () => {},
      stop: async () => {},
      stopDockTask: async (taskId) => {
        stoppedDockTasks.push(taskId);
      },
      takeOverDockTask: async () => 305,
      requestCompaction: async () => '',
      restoreLatestCheckpoint: async () => [],
    };

    try {
      const app = enhanceWorkbenchWithDockUi(root, controller, mountWorkbenchApp(root, controller));
      const state: BridgeDashboardState = {
        hostConnected: true,
        hostError: null,
        hostInfo: null,
        workspaces: [
          {
            workspaceId: 'ws-alpha',
            name: 'project-alpha',
            displayHint: '/repos/project-alpha',
            allowSendToGemini: true,
            lastUsedAtMs: 1000,
          },
        ],
        preferences: {
          ...DEFAULT_PREFERENCES,
          selectedWorkspaceId: 'ws-alpha',
          dockEnabled: true,
          dockDefaultPlatform: 'gemini',
          dockMaxConcurrentSlots: 3,
          dockAutoApproveSafeEdits: true,
        },
        activeTabGemini: null,
        checkpoint: null,
        activeTasks: [
          {
            tabId: 305,
            sessionId: 'dock-sess-305',
            platform: 'gemini',
            conversationKey: 'conv:dock-305',
            workspaceId: 'ws-alpha',
            projectName: 'project-alpha',
            title: 'Refactor workspace_resolver',
            state: 'WAIT_AI',
            round: 2,
            dockCallerAgent: 'Antigravity',
            dockWorkspaceRoot: '/repos/project-alpha',
            dockTaskId: 'task-305',
            dockConvId: 'conv-305',
            updatedAtMs: 2000,
          },
        ],
        recentSessions: [],
      };
      app.updateState(state);

      const badge = root.querySelector('[data-testid="wb-dock-caller-badge"]');
      expect(badge?.textContent).toBe('Antigravity');

      const stopBtn = root.querySelector<HTMLButtonElement>('[data-testid="wb-sidebar-dock-stop"]');
      expect(stopBtn).not.toBeNull();
      stopBtn!.click();
      expect(stoppedDockTasks).toEqual(['task-305']);

      // Switch right inspector to Config (`progress`) tab and verify V8 Dock card
      const configTabBtn = root.querySelector<HTMLButtonElement>('[data-testid="wb-rtab-progress"]');
      expect(configTabBtn).not.toBeNull();
      configTabBtn!.click();

      const dockCard = root.querySelector('[data-testid="wb-dock-settings-card"]');
      expect(dockCard).not.toBeNull();
      const slot4Btn = root.querySelector<HTMLButtonElement>('[data-testid="wb-pref-dock-slots-4"]');
      expect(slot4Btn).not.toBeNull();
      slot4Btn!.click();
      expect(prefPatches).toContainEqual({ dockMaxConcurrentSlots: 4 });
    } finally {
      root.remove();
    }
  });
});
