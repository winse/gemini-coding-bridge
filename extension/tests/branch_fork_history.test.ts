import { describe, expect, it } from 'vitest';
import {
  extractGcbSessionRefs,
  forkCheckpointForBranchedConversation,
} from '../src/storage/history-sync';
import { ChatMessage, TaskCheckpoint } from '../src/storage/indexeddb';
import {
  canContinueConversationThread,
  isCheckpointMatchingTabConversation,
} from '../src/workbench/timeline';

const SRC_SESSION = 's-mxzoeonb-3e3a';

function msg(role: 'user' | 'assistant', round: number, text: string): ChatMessage {
  return {
    id: `m-${role}-${round}`,
    role,
    round,
    timestampMs: 1_700_000_000_000 + round * 1000 + (role === 'assistant' ? 500 : 0),
    parts: [{ kind: 'text', text }],
  };
}

function buildSource(rounds: number): TaskCheckpoint {
  const messages: ChatMessage[] = [];
  for (let r = 1; r <= rounds; r += 1) {
    messages.push(msg('user', r, `user ${r}`), msg('assistant', r, `assistant ${r}`));
  }
  return {
    sessionId: SRC_SESSION,
    projectName: 'gemini-coding-bridge',
    os: 'windows',
    platform: 'gemini',
    binding: {
      tabId: 11,
      documentId: 'doc-src',
      conversationKey: 'conv:aaaa1111',
      workspaceId: 'ws-1',
    },
    mode: 'agent',
    autoSend: true,
    state: 'WAIT_JOBS',
    round: rounds,
    maxRounds: 0,
    requestId: `r${rounds}`,
    pendingOutboundText: 'pending',
    pendingNextRequestId: `r${rounds + 1}`,
    pendingNextRound: rounds + 1,
    pendingApproval: null,
    activeJobId: 'job-1',
    operations: [],
    recentSummary: '',
    modifiedFiles: ['host/src/lib.rs'],
    testStatus: 'not_run',
    pauseReason: null,
    aiQuestion: null,
    finalSummary: null,
    logs: Array.from({ length: rounds }, (_, i) => ({
      timestampMs: 1_700_000_000_000 + i,
      round: i + 1,
      kind: 'info' as const,
      summary: `log ${i + 1}`,
    })),
    messages,
    backgroundJobs: [
      {
        jobId: 'job-1',
        sessionId: SRC_SESSION,
        workspaceId: 'ws-1',
        commandLine: 'rg foo',
        status: 'running',
        exitCode: null,
        startedAtMs: 0,
        durationMs: 0,
        stdout: '',
        stderr: '',
        stdoutCursor: 0,
        stderrCursor: 0,
      },
    ],
    protocolBootstrapped: true,
    updatedAtMs: 1_700_000_100_000,
  } as TaskCheckpoint;
}

describe('native branch conversation fork', () => {
  it('extracts GCB session identities from envelopes and round footers', () => {
    const refs = extractGcbSessionRefs([
      `以下为本地工具执行结果：\`\`\`gcb{"v":1,"type":"results","session":"${SRC_SESSION}","request":"r77","round":77}`,
      `{"v":1,"type":"calls","session":"${SRC_SESSION}","request":"r78","round":78,"calls":[]}`,
      `[本轮标识] v=1 | session="s-other1234-ab" | request="r3" | round=3`,
      'plain external chat text',
      null,
    ]);
    expect(refs[0]).toEqual({ session: SRC_SESSION, round: 78 });
    expect(refs).toContainEqual({ session: 's-other1234-ab', round: 3 });
    expect(refs).toHaveLength(2);
  });

  it('inherits source history up to the branch point instead of restarting at round 1', () => {
    const source = buildSource(80);
    const fork = forkCheckpointForBranchedConversation(source, {
      refs: [{ session: SRC_SESSION, round: 78 }],
      platform: 'gemini',
      tabId: 22,
      conversationKey: 'conv:0359adb2',
      documentId: 'doc-branch',
      assistantTurnCount: 78,
      assistantMessageKey: 'a-78',
      newSessionId: 's-mxzzzzzz-beef',
      nowMs: 1_700_000_200_000,
    });

    expect(fork.sessionId).toBe('s-mxzzzzzz-beef');
    expect(fork.forkedFromSessionId).toBe(SRC_SESSION);
    expect(fork.forkedFromConversationKey).toBe('conv:aaaa1111');
    expect(fork.round).toBe(78);
    expect(fork.requestId).toBe('r78');
    expect(fork.state).toBe('COMPLETED');
    expect(fork.messages).toHaveLength(78 * 2);
    expect(fork.messages!.at(-1)!.round).toBe(78);
    expect(fork.messages!.every((m) => m.originSessionId === SRC_SESSION)).toBe(true);
    expect(fork.logs.every((l) => l.round <= 78)).toBe(true);
    expect(fork.binding).toMatchObject({
      tabId: 22,
      documentId: 'doc-branch',
      conversationKey: 'conv:0359adb2',
      workspaceId: 'ws-1',
    });
    expect(fork.pendingOutboundText).toBeNull();
    expect(fork.activeJobId).toBeNull();
    expect(fork.backgroundJobs).toEqual([]);
    expect(fork.modifiedFiles).toEqual(['host/src/lib.rs']);
    expect(fork.waitBaselineCount).toBe(78);
    // Source checkpoint must be untouched.
    expect(source.messages).toHaveLength(160);
    expect(source.sessionId).toBe(SRC_SESSION);

    const activeTab = {
      tabId: 22,
      platform: 'gemini' as const,
      conversationKey: 'conv:0359adb2',
      documentId: 'doc-branch',
    };
    expect(isCheckpointMatchingTabConversation(fork, activeTab)).toBe(true);
    expect(
      canContinueConversationThread({
        checkpoint: fork,
        isActiveRun: false,
        hasContinueHandler: true,
        selectedWorkspaceId: 'ws-other',
        activeTab,
      }),
    ).toBe(true);
  });

  it('keeps the full history when the branch point cannot be located', () => {
    const fork = forkCheckpointForBranchedConversation(buildSource(5), {
      refs: [{ session: SRC_SESSION, round: null }],
      platform: 'gemini',
      tabId: 3,
      conversationKey: 'conv:new',
      documentId: 'doc-new',
    });
    expect(fork.round).toBe(5);
    expect(fork.messages).toHaveLength(10);
    expect(fork.binding.conversationKey).toBe('conv:new');
  });
});
