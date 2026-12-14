// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { buildUpdatedPromptText } from '../src/adapter/common/turn-editor';
import { compactNativePageHistoryOnce } from '../src/adapter/common/native-dom-compactor';
import {
  GCB_MENTION_CONTEXT_END,
  GCB_MENTION_CONTEXT_START,
  hydrateEditedUserTurnMentions,
  hydrateOutboundPromptMentions,
} from '../src/protocol/mention-hydration';
import { buildInitialTaskPrompt } from '../src/protocol/prompt';
import { classifyDomUserTurn } from '../src/storage/history-sync';

describe('V9 JIT mention hydration, history-sync clean unwrapping, Edit & Rerun replacement, and DOM compaction', () => {
  it('hydrates Round-1 & follow-up @mentions with sha256 expectedHash while keeping classifyDomUserTurn 100% clean', async () => {
    const resolveSpy = vi.fn(async () => ({
      usedInlineBytes: 120,
      items: [
        {
          rawToken: '@host/src/rpc.rs:180-185',
          kind: 'line_slice' as const,
          workspaceId: 'ws-1',
          folderName: 'gcb',
          isPrimaryWorkspace: true,
          relativePath: 'host/src/rpc.rs',
          startLine: 180,
          endLine: 185,
          totalLines: 1580,
          sizeBytes: 67600,
          truncated: false,
          hash: 'sha256:abcdef0123456789',
          text: '180 | "hello" => self.handle_hello(params),',
        },
      ],
    }));

    // 1. Round-1 initial prompt
    const rawInitial = buildInitialTaskPrompt({
      session: 'sess-v9',
      request: 'req-1',
      round: 1,
      projectName: 'gcb',
      os: 'windows',
      userTask: '请检查 @host/src/rpc.rs:180-185 的参数分发',
    });

    const hydratedInitial = await hydrateOutboundPromptMentions(rawInitial, {
      hostClient: { resolveWorkspaceMentions: resolveSpy },
      workspaceIds: ['ws-1'],
    });

    expect(hydratedInitial.text).toContain(GCB_MENTION_CONTEXT_START);
    expect(hydratedInitial.text).toContain('expectedHash="sha256:abcdef0123456789"');
    // Must sit BEFORE `[用户需求]` so `[用户需求]` tail remains pure
    expect(hydratedInitial.text.indexOf(GCB_MENTION_CONTEXT_END)).toBeLessThan(
      hydratedInitial.text.lastIndexOf('[用户需求]'),
    );

    const classifiedR1 = classifyDomUserTurn(hydratedInitial.text);
    expect(classifiedR1.isInternalGcbEnvelope).toBe(false);
    expect(classifiedR1.extractedUserPrompt).toBe('请检查 @host/src/rpc.rs:180-185 的参数分发');
    expect(classifiedR1.extractedUserPrompt).not.toContain('handle_hello');

    // 2. Follow-up / JIT dequeued prompt (`[用户追问 · 第 2 轮]`)
    const rawFollowup = [
      '[用户追问 · 第 2 轮]',
      '顺便也看下 @host/src/rpc.rs:180-185',
      '',
      '[本轮标识] v=1 | session="sess-v9" | request="req-2" | round=2',
      '请继续在同一条回复末尾输出唯一 1 个完整闭合的 ```gcb 代码块。',
    ].join('\n');

    const hydratedFollowup = await hydrateOutboundPromptMentions(rawFollowup, {
      hostClient: { resolveWorkspaceMentions: resolveSpy },
      workspaceIds: ['ws-1'],
    });
    expect(hydratedFollowup.text).toContain(GCB_MENTION_CONTEXT_START);

    const classifiedR2 = classifyDomUserTurn(hydratedFollowup.text);
    expect(classifiedR2.isInternalGcbEnvelope).toBe(false);
    expect(classifiedR2.extractedUserPrompt).toBe('顺便也看下 @host/src/rpc.rs:180-185');
  });

  it('replaces stale [GCB_MENTION_CONTEXT] cleanly when editing and rerunning a historical message', async () => {
    const oldPromptWithStaleA = [
      '你是当前用户授权本地项目「gcb」的主控编程助手。',
      '[本轮标识] v=1 | session="sess-1" | request="req-1" | round=1',
      '[内置本地工具签名]',
      '- read_files',
      '',
      GCB_MENTION_CONTEXT_START,
      '--- @src/old_a.ts (path="src/old_a.ts", expectedHash="sha256:old") ---',
      'export const OLD_A = 1;',
      GCB_MENTION_CONTEXT_END,
      '',
      '[用户需求]',
      '请重构 @src/old_a.ts',
    ].join('\n');

    const editHydrated = await hydrateEditedUserTurnMentions('请改为重构 @src/new_b.ts', {
      hostClient: {
        resolveWorkspaceMentions: async () => ({
          usedInlineBytes: 40,
          items: [
            {
              rawToken: '@src/new_b.ts',
              kind: 'inline_text',
              workspaceId: 'ws-1',
              folderName: 'gcb',
              isPrimaryWorkspace: true,
              relativePath: 'src/new_b.ts',
              totalLines: 1,
              sizeBytes: 24,
              hash: 'sha256:new_b_hash',
              text: 'export const NEW_B = 2;',
            },
          ],
        }),
      },
      workspaceIds: ['ws-1'],
    });

    const rebuilt = buildUpdatedPromptText(
      oldPromptWithStaleA,
      '请重构 @src/old_a.ts',
      '请改为重构 @src/new_b.ts',
      { hydratedMentionContext: editHydrated.contextBlock },
    );

    expect(rebuilt).not.toContain('OLD_A');
    expect(rebuilt).not.toContain('sha256:old');
    expect(rebuilt).toContain('export const NEW_B = 2;');
    expect(rebuilt).toContain('expectedHash="sha256:new_b_hash"');
    expect(classifyDomUserTurn(rebuilt).extractedUserPrompt).toBe('请改为重构 @src/new_b.ts');
  });

  it('compacts historical [GCB_MENTION_CONTEXT] paragraph spans on native page while keeping user prompt visible', () => {
    document.body.innerHTML = `
      <div class="conversation-container">
        <user-query>
          <div class="query-text">
            <p>[用户追问 · 第 1 轮]</p>
            <p>请检查 @src/new_b.ts</p>
            <p>[GCB_MENTION_CONTEXT_START]\nexport const NEW_B = 2;\n[GCB_MENTION_CONTEXT_END]</p>
            <p>[本轮标识] v=1 | session="s1" | request="r1" | round=1</p>
          </div>
        </user-query>
        <model-response><p>好的，已检查。</p></model-response>
      </div>
      <div class="conversation-container">
        <user-query><p>最新一轮消息不折叠</p></user-query>
        <model-response><p>最新回复</p></model-response>
      </div>
    `;

    const stats = compactNativePageHistoryOnce(document, 'gemini', { generating: false });
    expect(stats.compactedUserEnvelopes).toBe(1);
    const firstTurn = document.querySelectorAll('user-query')[0]!;
    const pill = firstTurn.querySelector('[data-gcb-compactor-pill="true"]');
    expect(pill).not.toBeNull();
    expect(pill?.getAttribute('data-gcb-pill-label')).toContain('GCB @提及预加载上下文');
    // User prose paragraph stays uncollapsed!
    const userProseP = firstTurn.querySelectorAll('p')[1]!;
    expect(userProseP.classList.contains('gcb-collapsed-payload')).toBe(false);
  });
});
