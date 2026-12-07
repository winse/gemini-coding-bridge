import { describe, expect, it, vi } from 'vitest';
import { mountWorkbenchApp } from '../entrypoints/workbench/ui';
import { AutonomousLoopGuard } from '../src/agent/loop-guard';
import { filterStreamingGcbFence } from '../src/protocol/streaming-filter';
import { renderSafeMarkdown } from '../src/workbench/markdown';

describe('V2 Streaming GCB Fence Filter', () => {
  it('strips both unclosed streaming fences and completed fences while preserving clean prose', () => {
    const midStream = filterStreamingGcbFence(
      '我先读取 `src/calculator.ts` 来排查减法错误。\n```gcb\n{"v":1,"type":"calls"',
    );
    expect(midStream.visibleProse).toBe('我先读取 `src/calculator.ts` 来排查减法错误。');
    expect(midStream.inGcbFence).toBe(true);
    expect(midStream.hasCompletedFence).toBe(false);

    const completed = filterStreamingGcbFence(
      '已定位问题，准备修复。\n```gcb\n{"v":1,"type":"calls","calls":[]}\n```\n等待执行结果。',
    );
    expect(completed.visibleProse).toContain('已定位问题，准备修复。');
    expect(completed.visibleProse).not.toContain('"type":"calls"');
    expect(completed.inGcbFence).toBe(false);
    expect(completed.hasCompletedFence).toBe(true);
  });
});

describe('V2 Autonomous Loop Guard (Doom-Loop, No-Progress & Verification Gate)', () => {
  it('trips Doom-Loop after 3 identical consecutive tool call batches', () => {
    const guard = new AutonomousLoopGuard(3, 3, 6, 2);
    const call = [{ id: 'c1', name: 'read_files' as const, args: { files: [{ path: 'a.ts' }] } }];

    expect(guard.recordToolBatch(call, false, []).tripped).toBe(false);
    expect(guard.recordToolBatch(call, false, []).tripped).toBe(false);
    const third = guard.recordToolBatch(call, false, []);
    expect(third.tripped).toBe(true);
    expect(third.kind).toBe('identical_calls');
  });

  it('rejects premature done when files were modified without passing tests (up to 2 times)', () => {
    const guard = new AutonomousLoopGuard();
    const first = guard.evaluateDoneGate(1, 'pending_retest', true);
    expect(first.allowDone).toBe(false);
    expect(first.rejectionFeedback).toContain('尚未运行构建或测试验证');

    const second = guard.evaluateDoneGate(1, 'failed', true);
    expect(second.allowDone).toBe(false);

    // 3rd time releases to avoid infinite block
    expect(guard.evaluateDoneGate(1, 'failed', true).allowDone).toBe(true);
    // Passed always allowed
    expect(new AutonomousLoopGuard().evaluateDoneGate(2, 'passed', true).allowDone).toBe(true);
  });
});

describe('V2 Pure Native DOM Safe Markdown Renderer (Zero XSS)', () => {
  it('renders headings, bold, inline code, @file chips, and fenced code blocks without innerHTML XSS', () => {
    const host = document.createElement('div');
    renderSafeMarkdown(
      host,
      '# 修复计划\n检查 @src/calc.ts 中的 **核心逻辑** 与 `add()`。\n```ts\nconst x = "<img src=x onerror=alert(1)>";\n```',
    );
    expect(host.querySelector('img')).toBeNull();
    expect(host.querySelector('script')).toBeNull();
    expect(host.querySelector('.md-file-mention')?.textContent).toBe('@src/calc.ts');
    expect(host.querySelector('.md-code-lang')?.textContent).toBe('ts');
    expect(host.querySelector('code')?.textContent).toContain('add()');
  });
});

describe('V2 Primary 3-Pane Workbench UI', () => {
  it('supports Chain Fold toggle, IME composition Enter guard, mid-flight steering, and /compact slash command', async () => {
    const root = document.createElement('div');
    document.body.appendChild(root);

    const enqueueSteering = vi.fn(async () => undefined);
    const requestCompaction = vi.fn(async () => '# 会话交接摘要\n- 已修改 src/calc.ts');
    const restoreLatestCheckpoint = vi.fn(async () => ['src/calc.ts']);

    const ui = mountWorkbenchApp(root, {
      openSetupPage: vi.fn(async () => undefined),
      openActivityPage: vi.fn(async () => undefined),
      focusGeminiTab: vi.fn(async () => undefined),
      pickWorkspace: vi.fn(async () => undefined),
      selectWorkspace: vi.fn(async () => undefined),
      updatePreferences: vi.fn(async () => undefined),
      startTask: vi.fn(async () => undefined),
      enqueueSteering,
      confirmSend: vi.fn(async () => undefined),
      decideApproval: vi.fn(async () => undefined),
      pause: vi.fn(async () => undefined),
      resume: vi.fn(async () => undefined),
      stop: vi.fn(async () => undefined),
      requestCompaction,
      restoreLatestCheckpoint,
    });

    ui.updateState({
      hostConnected: true,
      hostError: null,
      hostInfo: {
        hostName: 'com.geminicoding.bridge',
        hostVersion: '0.1.0',
        protocolVersion: 1,
        os: 'windows',
        arch: 'x86_64',
        maxFrameBytes: 262144,
        capabilities: ['fs', 'jobs'],
        privilegeNotice: 'Current user',
      },
      workspaces: [
        {
          workspaceId: 'ws-1',
          name: 'conjure',
          displayHint: 'D:\\workspace\\conjure',
          allowSendToGemini: true,
          lastUsedAtMs: Date.now(),
        },
      ],
      preferences: { mode: 'edit', autoSend: true, selectedWorkspaceId: 'ws-1', agentAllowedCommands: [] },
      activeTabGemini: { tabId: 1, conversationKey: 'conv:1', documentId: 'd1', generating: true, hasDraft: false },
      checkpoint: {
        sessionId: 's-v2',
        projectName: 'conjure',
        os: 'windows',
        binding: { tabId: 1, documentId: 'd1', conversationKey: 'conv:1', workspaceId: 'ws-1' },
        mode: 'edit',
        autoSend: true,
        state: 'WAIT_AI',
        round: 2,
        maxRounds: 30,
        requestId: 'r2',
        pendingOutboundText: null,
        pendingNextRequestId: null,
        pendingNextRound: null,
        pendingApproval: null,
        activeJobId: null,
        operations: [],
        recentSummary: '读取 2 个文件',
        modifiedFiles: ['src/calc.ts'],
        testStatus: 'pending_retest',
        pauseReason: null,
        aiQuestion: null,
        finalSummary: null,
        logs: [
          {
            id: 'l1',
            timestampMs: Date.now(),
            round: 1,
            kind: 'tool',
            toolName: 'edit_files',
            status: 'ok',
            durationMs: 14,
            summary: '修改 src/calc.ts',
            targetPaths: ['src/calc.ts'],
            diff: '--- a/src/calc.ts\n+++ b/src/calc.ts\n-return a - b;\n+return a + b;',
          },
        ],
        messages: [
          {
            id: 'm1',
            role: 'user',
            round: 1,
            timestampMs: Date.now(),
            parts: [{ kind: 'text', text: '修复 @src/calc.ts 的减法 Bug' }],
          },
          {
            id: 'm2',
            role: 'assistant',
            round: 1,
            timestampMs: Date.now(),
            parts: [
              { kind: 'text', text: '我先读取相关文件排查原因。' },
              {
                kind: 'tool_chain',
                items: [
                  { id: 'c1', toolName: 'read_files', summary: '读取 src/calc.ts', status: 'ok', durationMs: 12 },
                ],
              },
            ],
          },
        ],
        streamingText: '正在准备运行单元测试...',
        streamingInFence: true,
        steeringQueue: [],
        updatedAtMs: Date.now(),
      },
    });

    // Chain fold is collapsed by default; clicking expands it
    expect(root.querySelector('[data-testid="wb-tool-card-read_files"]')).toBeNull();
    root.querySelector<HTMLButtonElement>('.wb-chain-toggle')!.click();
    expect(root.querySelector('[data-testid="wb-tool-card-read_files"]')).not.toBeNull();

    // Streaming fence indicator visible & raw JSON hidden
    expect(root.querySelector('[data-testid="wb-live-streaming"]')!.textContent).toContain(
      '正在组装本地工具调用指令',
    );

    // IME composition Enter MUST NOT submit!
    const input = root.querySelector<HTMLTextAreaElement>('[data-testid="wb-composer-input"]')!;
    input.value = '优先修测试';
    input.dispatchEvent(new Event('input'));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true }));
    expect(enqueueSteering).not.toHaveBeenCalled();

    // Non-IME Enter submits mid-flight steering
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: false }));
    expect(enqueueSteering).toHaveBeenCalledWith('优先修测试');

    // /compact slash command invokes compaction handoff
    const input2 = root.querySelector<HTMLTextAreaElement>('[data-testid="wb-composer-input"]')!;
    input2.value = '/compact';
    input2.dispatchEvent(new Event('input'));
    root.querySelector<HTMLButtonElement>('[data-testid="wb-composer-submit"]')!.click();
    await vi.waitFor(() => {
      expect(requestCompaction).toHaveBeenCalledTimes(1);
    });

    root.remove();
  });
});
