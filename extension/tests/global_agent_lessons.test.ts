import { describe, expect, it } from 'vitest';
import { parseGcbMessage } from '../src/protocol/parser';
import { buildInitialTaskPrompt } from '../src/protocol/prompt';
import { READ_ONLY_TOOLS, MUTATING_TOOLS, TOOL_NAMES } from '../src/protocol/schemas';
import { describeToolCallActivity } from '../src/sidepanel/feedback-model';
import { intersectSubagentAllowedTools } from '../src/subagent/roles';
import type { WorkspaceBootstrapSnapshot } from '../src/native/client';

describe('Global Agent Lessons (L1 Prompt Injection & L3 Protocol Tools)', () => {
  it('injects [全局错题集] section in Round-1 prompt and respects includeGlobalLessons toggle', () => {
    const bootstrap: WorkspaceBootstrapSnapshot = {
      projectName: 'foundry-demo',
      os: 'windows',
      languages: ['Rust (Cargo)', 'TypeScript'],
      instructions: {
        path: 'AGENTS.md',
        content: '# Project Specific Rules\nUse clean commits.',
        truncated: false,
      },
      globalLessons: {
        path: '~/.gcb/lessons/AGENTS.md',
        content:
          '# 全局错题集与执行基线\n- **[L001]** Windows git push hang → 调用 `~/.gcb/lessons/scripts/git-push-safe.ps1`',
        truncated: false,
      },
    };

    const fullPrompt = buildInitialTaskPrompt({
      session: 's-lessons',
      request: 'r1',
      round: 1,
      projectName: 'foundry-demo',
      os: 'windows',
      userTask: '推送当前分支并打 v0.2.4 tag',
      bootstrap,
    });

    expect(fullPrompt).toContain('[项目规范 AGENTS.md]');
    expect(fullPrompt).toContain('[全局错题集 ~/.gcb/lessons/AGENTS.md]');
    expect(fullPrompt).toContain('git-push-safe.ps1');
    expect(fullPrompt).toContain('lesson_search(');
    expect(fullPrompt).toContain('lesson_record(');

    // Ask (read-only) mode exposes lesson_search but omits mutating lesson_record
    const askPrompt = buildInitialTaskPrompt({
      session: 's-lessons-ask',
      request: 'r1',
      round: 1,
      projectName: 'foundry-demo',
      os: 'windows',
      mode: 'ask',
      userTask: '分析为什么之前 push 会卡住',
      bootstrap,
    });
    expect(askPrompt).toContain('lesson_search(');
    expect(askPrompt).not.toContain('lesson_record(');

    // Turning includeGlobalLessons off suppresses [全局错题集] while keeping project instructions
    const withoutGlobalLessons = buildInitialTaskPrompt({
      session: 's-lessons-off',
      request: 'r1',
      round: 1,
      projectName: 'foundry-demo',
      os: 'windows',
      userTask: 'Fix typo',
      bootstrap,
      bootstrapOptions: {
        includeTree: true,
        includeGitStatus: true,
        includeProjectInstructions: true,
        includeGlobalLessons: false,
        includeMcpTools: true,
      },
    });
    expect(withoutGlobalLessons).toContain('[项目规范 AGENTS.md]');
    expect(withoutGlobalLessons).not.toContain('[全局错题集');
  });

  it('validates lesson_search and lesson_record GCB/1 tool calls and classifies permissions cleanly', () => {
    expect(TOOL_NAMES).toContain('lesson_search');
    expect(TOOL_NAMES).toContain('lesson_record');
    expect(READ_ONLY_TOOLS.has('lesson_search')).toBe(true);
    expect(READ_ONLY_TOOLS.has('lesson_record')).toBe(false);
    expect(MUTATING_TOOLS.has('lesson_record')).toBe(false);

    // Subagent roles: explore gets lesson_search; coder & verifier get both lesson_search and lesson_record
    const exploreTools = intersectSubagentAllowedTools('ask', 'explore');
    expect(exploreTools.has('lesson_search')).toBe(true);
    expect(exploreTools.has('lesson_record')).toBe(false);

    const coderTools = intersectSubagentAllowedTools('edit', 'coder');
    expect(coderTools.has('lesson_search')).toBe(true);
    expect(coderTools.has('lesson_record')).toBe(true);

    // Valid calls envelope with lesson_search and lesson_record
    const validMd = [
      '记录本次排查出的 SSH 经验。',
      '```gcb',
      JSON.stringify({
        v: 1,
        type: 'calls',
        session: 's1',
        request: 'r2',
        round: 2,
        calls: [
          { id: 'c1', name: 'lesson_search', args: { query: 'SSH_EXIT=255', limit: 3 } },
          {
            id: 'c2',
            name: 'lesson_record',
            args: {
              title: 'Windows SSH push hang',
              commands: ['git push'],
              fingerprints: ['SSH_EXIT=255'],
              rootCause: 'System32 OpenSSH hang',
              rootCauseConfirmed: true,
              solution: 'Use git-push-safe.ps1',
              tags: ['windows', 'git'],
            },
          },
        ],
      }),
      '```',
    ].join('\n');

    const parsed = parseGcbMessage(validMd, { session: 's1', request: 'r2', round: 2 });
    expect(parsed.kind).toBe('envelope');
    if (parsed.kind === 'envelope' && parsed.envelope.type === 'calls') {
      expect(parsed.envelope.calls).toHaveLength(2);
      expect(describeToolCallActivity(parsed.envelope.calls[0]!)).toContain('正在检索全局错题集');
      expect(describeToolCallActivity(parsed.envelope.calls[1]!)).toContain('正在记录经验到全局错题集');
    }

    // Rejects incomplete lesson_record without id or fingerprints
    const invalidRecordMd = [
      '```gcb',
      JSON.stringify({
        v: 1,
        type: 'calls',
        session: 's1',
        request: 'r2',
        round: 2,
        calls: [
          {
            id: 'c1',
            name: 'lesson_record',
            args: {
              title: 'Missing fingerprints and solution',
            },
          },
        ],
      }),
      '```',
    ].join('\n');
    const invalidParsed = parseGcbMessage(invalidRecordMd, { session: 's1', request: 'r2', round: 2 });
    expect(invalidParsed.kind).toBe('error');
  });
});
