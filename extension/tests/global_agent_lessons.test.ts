import { describe, expect, it } from 'vitest';
import { parseGcbMessage } from '../src/protocol/parser';
import { buildInitialTaskPrompt } from '../src/protocol/prompt';
import { READ_ONLY_TOOLS, MUTATING_TOOLS, TOOL_NAMES } from '../src/protocol/schemas';
import { describeToolCallActivity } from '../src/sidepanel/feedback-model';
import { savePreferences } from '../src/storage/preferences';
import { intersectSubagentAllowedTools } from '../src/subagent/roles';
import {
  buildSaveToGlobalLessonsPrompt,
  buildSaveToProjectAgentsPrompt,
  detectConversationLessonSuggestion,
} from '../src/workbench/lesson-suggestion';
import type { WorkspaceBootstrapSnapshot } from '../src/native/client';

describe('Global Agent Lessons (L1 Prompt Injection & L3 Protocol Tools)', () => {
  it('injects [全局经验库] section in Round-1 prompt and respects includeGlobalLessons toggle', () => {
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
          '# 全局经验库（Agent Lessons）\n- **[L001]** Vitest watch 阻塞 → 执行 `npx vitest run --minWorkers=1 --maxWorkers=2`',
        truncated: false,
      },
    };

    const fullPrompt = buildInitialTaskPrompt({
      session: 's-lessons',
      request: 'r1',
      round: 1,
      projectName: 'foundry-demo',
      os: 'windows',
      userTask: '运行全量前端测试',
      bootstrap,
    });

    expect(fullPrompt).toContain('[项目规范 AGENTS.md]');
    expect(fullPrompt).toContain('[全局经验库 ~/.gcb/lessons/AGENTS.md]');
    expect(fullPrompt).toContain('npx vitest run');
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
      userTask: '分析为什么测试未自动退出',
      bootstrap,
    });
    expect(askPrompt).toContain('lesson_search(');
    expect(askPrompt).not.toContain('lesson_record(');

    // Turning includeGlobalLessons off suppresses [全局经验库] while keeping project instructions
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
    expect(withoutGlobalLessons).not.toContain('[全局经验库');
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
      '记录本次排查出的构建排错经验。',
      '```gcb',
      JSON.stringify({
        v: 1,
        type: 'calls',
        session: 's1',
        request: 'r2',
        round: 2,
        calls: [
          { id: 'c1', name: 'lesson_search', args: { query: 'ENOMEM', limit: 3 } },
          {
            id: 'c2',
            name: 'lesson_record',
            args: {
              title: 'Vitest worker OOM',
              commands: ['npx vitest'],
              fingerprints: ['Worker terminated due to reaching memory limit'],
              rootCause: 'Default worker count exceeds memory limit',
              rootCauseConfirmed: true,
              solution: 'Run npx vitest run --minWorkers=1 --maxWorkers=2',
              tags: ['vitest', 'test'],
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
      expect(describeToolCallActivity(parsed.envelope.calls[0]!)).toContain('正在检索全局经验库');
      expect(describeToolCallActivity(parsed.envelope.calls[1]!)).toContain('正在记录全局经验库');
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

  it('controls persistent Rule 3.1 lesson discipline in Round-1 prompt via bootstrapOptions and preferences', async () => {
    // Cold-start (no ~/.gcb/lessons/AGENTS.md yet): Rule 3.1 is still present by default in Edit/Agent mode
    const coldStartDefault = buildInitialTaskPrompt({
      session: 's-rule31-on',
      request: 'r1',
      round: 1,
      projectName: 'gemini-coding-bridge',
      os: 'windows',
      mode: 'edit',
      userTask: '提交并 push',
    });
    expect(coldStartDefault).toContain('- 经验沉淀：');
    expect(coldStartDefault).toContain('lesson_record');
    expect(coldStartDefault).toContain('AGENTS.md');

    // Ask (read-only) mode omits Rule 3.1 even when enabled
    const askPrompt = buildInitialTaskPrompt({
      session: 's-rule31-ask',
      request: 'r1',
      round: 1,
      projectName: 'gemini-coding-bridge',
      os: 'windows',
      mode: 'ask',
      userTask: '分析代码结构',
      bootstrapOptions: { includeLessonDisciplineRule: true },
    });
    expect(askPrompt).not.toContain('- 经验沉淀：');

    // Explicit bootstrapOptions toggle off removes Rule 3.1
    const ruleOff = buildInitialTaskPrompt({
      session: 's-rule31-off',
      request: 'r1',
      round: 1,
      projectName: 'gemini-coding-bridge',
      os: 'windows',
      mode: 'agent',
      userTask: '提交并 push',
      bootstrapOptions: { includeLessonDisciplineRule: false },
    });
    expect(ruleOff).not.toContain('- 经验沉淀：');

    // Persisted preference syncs active Round-1 bootstrap options automatically
    try {
      await savePreferences({ bootstrapIncludeLessonDisciplineRule: false });
      const fromPrefOff = buildInitialTaskPrompt({
        session: 's-pref-off',
        request: 'r1',
        round: 1,
        projectName: 'gemini-coding-bridge',
        os: 'windows',
        mode: 'edit',
        userTask: '提交并 push',
      });
      expect(fromPrefOff).not.toContain('- 经验沉淀：');

      await savePreferences({ bootstrapIncludeLessonDisciplineRule: true });
      const fromPrefOn = buildInitialTaskPrompt({
        session: 's-pref-on',
        request: 'r1',
        round: 1,
        projectName: 'gemini-coding-bridge',
        os: 'windows',
        mode: 'edit',
        userTask: '提交并 push',
      });
      expect(fromPrefOn).toContain('- 经验沉淀：');
    } finally {
      await savePreferences({ bootstrapIncludeLessonDisciplineRule: true });
    }
  });

  it('detects storable troubleshooting lessons without double-counting and suppresses after saving', () => {
    const clean = detectConversationLessonSuggestion({
      sessionId: 's-clean',
      state: 'COMPLETED',
      testStatus: 'passed',
      logs: [
        {
          timestampMs: 1,
          round: 1,
          kind: 'tool',
          toolName: 'run_command',
          status: 'ok',
          exitCode: 0,
          commandLine: 'git status --short',
          summary: '执行命令 git status --short',
        },
      ],
      messages: [],
    });
    expect(clean.hasCandidate).toBe(false);

    // Failed npm commands in both logs & messages deduplicate cleanly and detect recovery
    const detected = detectConversationLessonSuggestion({
      sessionId: 's-err',
      state: 'COMPLETED',
      testStatus: 'passed',
      logs: [
        {
          timestampMs: 10,
          round: 2,
          kind: 'tool',
          toolName: 'run_command',
          status: 'error',
          exitCode: 1,
          commandLine: 'npm run typecheck',
          summary: '执行命令 npm run typecheck',
        },
        {
          timestampMs: 20,
          round: 2,
          kind: 'tool',
          toolName: 'run_command',
          status: 'error',
          exitCode: 1,
          commandLine: 'npm run test',
          summary: '执行命令 npm run test',
        },
        {
          timestampMs: 30,
          round: 3,
          kind: 'tool',
          toolName: 'run_command',
          status: 'ok',
          exitCode: 0,
          commandLine: 'npm run test',
          summary: '执行命令 npm run test',
        },
      ],
      messages: [
        {
          id: 'm2',
          role: 'assistant',
          round: 2,
          timestampMs: 25,
          parts: [
            {
              kind: 'tool_card',
              item: {
                id: 'c1',
                toolName: 'run_command',
                summary: '执行命令 npm run typecheck',
                commandLine: 'npm run typecheck',
                status: 'error',
                exitCode: 1,
              },
            },
            {
              kind: 'tool_card',
              item: {
                id: 'c2',
                toolName: 'run_command',
                summary: '执行命令 npm run test',
                commandLine: 'npm run test',
                status: 'error',
                exitCode: 1,
              },
            },
          ],
        },
      ],
    });
    expect(detected.hasCandidate).toBe(true);
    expect(detected.alreadySaved).toBe(false);
    expect(detected.failedCount).toBe(2);
    expect(detected.failedLabels).toEqual(['npm run typecheck', 'npm run test']);
    expect(detected.recovered).toBe(true);
    expect(detected.detailText).toContain('npm run typecheck');
    expect(detected.detailText).toContain('npm run test');

    const projPrompt = buildSaveToProjectAgentsPrompt(detected, 'gemini-coding-bridge');
    expect(projPrompt).toContain('AGENTS.md');
    expect(projPrompt).toContain('gemini-coding-bridge');
    expect(projPrompt).toContain('npm run typecheck');

    const globalPrompt = buildSaveToGlobalLessonsPrompt(detected);
    expect(globalPrompt).toContain('lesson_record');
    expect(globalPrompt).toContain('~/.gcb/lessons/');
    expect(globalPrompt).toContain('npm run test');

    // Already saved via lesson_record after latest failure -> suppresses re-prompting
    const savedGlobal = detectConversationLessonSuggestion({
      sessionId: 's-err',
      state: 'COMPLETED',
      testStatus: 'passed',
      logs: [
        {
          timestampMs: 10,
          round: 2,
          kind: 'tool',
          toolName: 'run_command',
          status: 'error',
          exitCode: 1,
          commandLine: 'npm run typecheck',
          summary: '执行命令 npm run typecheck',
        },
        {
          timestampMs: 40,
          round: 4,
          kind: 'tool',
          toolName: 'lesson_record',
          status: 'ok',
          summary: '记录全局经验库',
        },
      ],
    });
    expect(savedGlobal.hasCandidate).toBe(true);
    expect(savedGlobal.alreadySaved).toBe(true);

    // Already saved via AGENTS.md edit after latest failure -> suppresses re-prompting
    const savedProject = detectConversationLessonSuggestion({
      sessionId: 's-err',
      state: 'COMPLETED',
      testStatus: 'passed',
      logs: [
        {
          timestampMs: 10,
          round: 2,
          kind: 'tool',
          toolName: 'run_command',
          status: 'error',
          exitCode: 1,
          commandLine: 'npm run typecheck',
          summary: '执行命令 npm run typecheck',
        },
        {
          timestampMs: 45,
          round: 4,
          kind: 'tool',
          toolName: 'write_file',
          status: 'ok',
          targetPaths: ['AGENTS.md'],
          summary: '写入 AGENTS.md',
        },
      ],
    });
    expect(savedProject.alreadySaved).toBe(true);

    // A newer failure in round 5 after saving in round 4 makes it storable again
    const failedAgain = detectConversationLessonSuggestion({
      sessionId: 's-err',
      state: 'WAIT_AI',
      testStatus: 'failed',
      logs: [
        {
          timestampMs: 10,
          round: 2,
          kind: 'tool',
          toolName: 'run_command',
          status: 'error',
          exitCode: 1,
          commandLine: 'npm run typecheck',
          summary: '执行命令 npm run typecheck',
        },
        {
          timestampMs: 40,
          round: 4,
          kind: 'tool',
          toolName: 'lesson_record',
          status: 'ok',
          summary: '记录全局经验库',
        },
        {
          timestampMs: 55,
          round: 5,
          kind: 'tool',
          toolName: 'run_command',
          status: 'error',
          exitCode: 101,
          commandLine: 'cargo test',
          summary: '执行命令 cargo test',
        },
      ],
    });
    expect(failedAgain.alreadySaved).toBe(false);
    expect(failedAgain.failedCount).toBe(2);
  });
});
