import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { encodeResultsEnvelope, utf8ByteLength } from '../src/protocol/encoder';
import { parseGcbMessage } from '../src/protocol/parser';
import { buildInitialTaskPrompt, buildTurnProtocolFooter } from '../src/protocol/prompt';
import { AutonomousLoopGuard } from '../src/agent/loop-guard';
import {
  MAX_CALLS_PER_ROUND,
  MAX_EDIT_FILES_BATCH,
  MAX_READ_FILES_BATCH,
  MAX_TURN_PAYLOAD_BYTES,
  MAX_TURN_PAYLOAD_BYTES_AISTUDIO,
  ResultsEnvelopeSchema,
} from '../src/protocol/schemas';
import { detectSameRoundPathDependency } from '../src/agent/turn-gate';
import { compactPersistedOperations } from '../src/storage/indexeddb';

interface SharedContractFixtures {
  protocolVersion: number;
  maxFrameBytes: number;
  maxCallsPerRound: number;
  errorCodes: string[];
  validEnvelopes: Array<{
    name: string;
    expectedSession: string;
    expectedRequest: string;
    expectedRound: number;
    markdown: string;
    expectedType: 'calls' | 'done' | 'ask';
  }>;
  invalidEnvelopes: Array<{
    name: string;
    expectedSession: string;
    expectedRequest: string;
    expectedRound: number;
    markdown: string;
    expectedErrorCode?: string;
    expectedPlainText?: boolean;
  }>;
}

describe('GCB/1 Protocol Parser & Shared Contract Fixtures', () => {
  const fixturePath = resolve(__dirname, '../../shared/fixtures/contract-cases.json');
  const fixtures = JSON.parse(readFileSync(fixturePath, 'utf-8')) as SharedContractFixtures;

  it('passes all shared valid envelope cases identically to Rust contract', () => {
    for (const tc of fixtures.validEnvelopes) {
      const res = parseGcbMessage(tc.markdown, {
        session: tc.expectedSession,
        request: tc.expectedRequest,
        round: tc.expectedRound,
      });
      expect(res.kind, `case ${tc.name}`).toBe('envelope');
      if (res.kind === 'envelope') {
        expect(res.envelope.type).toBe(tc.expectedType);
      }
    }
  });

  it('rejects or safely classifies all shared invalid envelope cases', () => {
    for (const tc of fixtures.invalidEnvelopes) {
      const res = parseGcbMessage(tc.markdown, {
        session: tc.expectedSession,
        request: tc.expectedRequest,
        round: tc.expectedRound,
      });

      if (tc.expectedPlainText) {
        expect(res.kind, `case ${tc.name} should not execute`).toBe('plain_text');
      } else {
        expect(res.kind, `case ${tc.name} should fail validation`).toBe('error');
        if (res.kind === 'error') {
          expect(res.error.code).toBe(tc.expectedErrorCode);
        }
      }
    }
  });

  it('never executes raw JSON embedded in ordinary text without a standalone gcb fence', () => {
    const proseWithJson =
      '你可以参考下面的结构： {"v":1,"type":"calls","session":"s1","request":"r1","round":1,"calls":[{"id":"c1","name":"project_info","args":{}}]}';
    const res = parseGcbMessage(proseWithJson, { session: 's1', request: 'r1', round: 1 });
    expect(res.kind).toBe('plain_text');
  });

  it('parses optional ask choices and preserves their recommended-first order', () => {
    const res = parseGcbMessage(
      '```gcb\n' +
        JSON.stringify({
          v: 1,
          type: 'ask',
          session: 's1',
          request: 'r1',
          round: 1,
          question: '请选择实现方向',
          options: ['推荐方案：增量修复', '方案 B：重构迁移'],
        }) +
        '\n```',
      { session: 's1', request: 'r1', round: 1 },
    );
    expect(res.kind).toBe('envelope');
    if (res.kind === 'envelope' && res.envelope.type === 'ask') {
      expect(res.envelope.options).toEqual(['推荐方案：增量修复', '方案 B：重构迁移']);
    }
  });

  it('rejects ask choices outside the 2-4 item range', () => {
    const res = parseGcbMessage(
      '```gcb\n' +
        JSON.stringify({
          v: 1,
          type: 'ask',
          session: 's1',
          request: 'r1',
          round: 1,
          question: '请选择',
          options: ['仅一个选项'],
        }) +
        '\n```',
      { session: 's1', request: 'r1', round: 1 },
    );
    expect(res.kind).toBe('error');
  });

  it('enforces the single-turn budget with water-filling compaction and high utilization without truncating JSON syntax', () => {
    const hugeLines = Array.from({ length: 4500 }, (_, i) => `const line_${i} = "${'x'.repeat(40)}";`).join('\n');
    const smallFileText = 'export const small = true;\nexport const intact = 42;';
    const { formattedMessage, envelope } = encodeResultsEnvelope({
      session: 's1',
      request: 'r1',
      round: 1,
      nextRequest: 'r2',
      nextRound: 2,
      results: [
        {
          id: 'c1',
          ok: true,
          data: {
            files: [
              {
                path: 'src/small.ts',
                text: smallFileText,
                hash: 'sha256:small',
                startLine: 1,
                endLine: 2,
                totalLines: 2,
                truncated: false,
              },
              {
                path: 'src/large.ts',
                text: hugeLines,
                hash: 'sha256:123',
                startLine: 1,
                endLine: 4500,
                totalLines: 4500,
                truncated: false,
              },
            ],
          },
        },
      ],
    });

    const match = formattedMessage.match(/```gcb\n([\s\S]+)\n```/);
    expect(match).not.toBeNull();
    const rawJson = match![1]!;
    const bytes = utf8ByteLength(rawJson);
    expect(bytes).toBeLessThanOrEqual(MAX_TURN_PAYLOAD_BYTES);
    // Water-filling utilizes >85% of the turn budget instead of collapsing to 8 KiB!
    expect(bytes).toBeGreaterThan(Math.floor(MAX_TURN_PAYLOAD_BYTES * 0.85));

    const reparsed = JSON.parse(rawJson);
    expect(ResultsEnvelopeSchema.safeParse(reparsed).success).toBe(true);
    const outFiles = envelope.results[0]?.data?.files as Array<{
      path: string;
      text: string;
      truncated: boolean;
      endLine: number;
      nextStartLine?: number;
    }>;
    // Small sibling file stays 100% intact
    expect(outFiles[0]?.text).toBe(smallFileText);
    expect(outFiles[0]?.truncated).toBe(false);
    // Oversized file is cleanly line-trimmed with exact nextStartLine
    expect(outFiles[1]?.truncated).toBe(true);
    expect(outFiles[1]?.nextStartLine).toBe((outFiles[1]?.endLine ?? 0) + 1);
  });

  it('grants Google AI Studio a higher 320 KiB turn payload budget than Gemini Web', () => {
    const mediumLarge = Array.from({ length: 3400 }, (_, i) => `const row_${i} = "${'y'.repeat(40)}";`).join('\n');
    const makeRes = () => [
      {
        id: 'c1',
        ok: true,
        data: {
          files: [
            {
              path: 'src/big.ts',
              text: mediumLarge,
              hash: 'sha256:big',
              startLine: 1,
              endLine: 3400,
              totalLines: 3400,
              truncated: false,
            },
          ],
        },
      },
    ];
    const geminiOut = encodeResultsEnvelope({
      session: 's1',
      request: 'r1',
      round: 1,
      nextRequest: 'r2',
      nextRound: 2,
      platform: 'gemini',
      results: makeRes(),
    });
    const aiStudioOut = encodeResultsEnvelope({
      session: 's1',
      request: 'r1',
      round: 1,
      nextRequest: 'r2',
      nextRound: 2,
      platform: 'aistudio',
      results: makeRes(),
    });

    const geminiFile = (geminiOut.envelope.results[0]?.data?.files as Array<{ truncated: boolean }>)[0]!;
    const aiStudioFile = (aiStudioOut.envelope.results[0]?.data?.files as Array<{ truncated: boolean }>)[0]!;
    expect(geminiFile.truncated).toBe(true);
    expect(aiStudioFile.truncated).toBe(false);
    expect(utf8ByteLength(JSON.stringify(aiStudioOut.envelope))).toBeLessThanOrEqual(
      MAX_TURN_PAYLOAD_BYTES_AISTUDIO,
    );
  });

  it('supports expanded batch caps, search path/contextLines, multi-hunk same-file edits, round > 100, and compact persisted ops', () => {
    expect(MAX_CALLS_PER_ROUND).toBe(8);
    expect(MAX_READ_FILES_BATCH).toBe(12);
    expect(MAX_EDIT_FILES_BATCH).toBe(16);

    const files = Array.from({ length: 12 }, (_, i) => ({ path: `src/file_${i}.ts` }));
    const edits = [
      { path: 'src/a.ts', oldText: 'one', newText: 'ONE', expectedHash: 'sha256:aaa' },
      { path: 'src/a.ts', oldText: 'two', newText: 'TWO', expectedHash: 'sha256:aaa' },
    ];
    const msg = [
      '```gcb',
      JSON.stringify({
        v: 1,
        type: 'calls',
        session: 's1',
        request: 'r120',
        round: 120,
        calls: [
          { id: 'c1', name: 'read_files', args: { files } },
          { id: 'c2', name: 'search', args: { query: 'foo', path: 'extension/src', contextLines: 3 } },
          { id: 'c3', name: 'edit_files', args: { edits } },
        ],
      }),
      '```',
    ].join('\n');
    const parsed = parseGcbMessage(msg, { session: 's1', request: 'r120', round: 120 });
    expect(parsed.kind).toBe('envelope');
    if (parsed.kind === 'envelope' && parsed.envelope.type === 'calls') {
      // Multi-hunk edits inside ONE edit_files call are permitted
      expect(detectSameRoundPathDependency([parsed.envelope.calls[2]!])).toBeNull();
      // Two SEPARATE mutating calls targeting the same file are still blocked
      expect(
        detectSameRoundPathDependency([
          parsed.envelope.calls[2]!,
          { id: 'c4', name: 'write_file', args: { path: 'src/a.ts', content: 'x' } },
        ]),
      ).toContain('Multiple mutations');
    }

    const compacted = compactPersistedOperations([
      {
        operationId: 'op-1',
        callId: 'c1',
        toolName: 'read_files',
        status: 'SUCCEEDED',
        summary: 'read_files',
        result: { id: 'c1', ok: true, data: { files: [{ path: 'a.ts', text: 'x'.repeat(50_000) }] } },
      },
      {
        operationId: 'op-2',
        callId: 'c2',
        toolName: 'edit_files',
        status: 'IN_FLIGHT',
        summary: 'edit_files',
      },
    ]);
    expect(compacted.find((o) => o.operationId === 'op-1')?.result?.data).toBeUndefined();
    expect(compacted.find((o) => o.operationId === 'op-2')?.status).toBe('IN_FLIGHT');
  });

  it('prunes mutating tools in ask mode, tailors run_command by OS, and includes ask envelope example', () => {
    const askPrompt = buildInitialTaskPrompt({
      session: 's-ask',
      request: 'r1',
      round: 1,
      projectName: 'demo',
      os: 'darwin',
      mode: 'ask',
      userTask: '分析代码结构',
    });
    expect(askPrompt).toContain('你是当前用户授权本地项目「demo」的主控编程助手。');
    expect(askPrompt).toContain('[本轮标识] v=1 | session="s-ask" | request="r1" | round=1');
    expect(askPrompt).toContain('[内置本地工具签名]');
    expect(askPrompt).toContain('[用户需求]');
    expect(askPrompt).toContain('"type":"ask"');
    expect(askPrompt).not.toContain('- edit_files(');
    expect(askPrompt).not.toContain('- write_file(');
    expect(askPrompt).not.toContain('- run_command(');

    const linuxAgentPrompt = buildInitialTaskPrompt({
      session: 's-linux',
      request: 'r1',
      round: 1,
      projectName: 'demo',
      os: 'linux',
      mode: 'agent',
      userTask: '修复测试',
    });
    expect(linuxAgentPrompt).toContain('- edit_files(');
    expect(linuxAgentPrompt).toContain('expectedHash须原样复用最近一次read_files返回的hash');
    expect(linuxAgentPrompt).not.toContain('shell:"powershell"|"cmd"');

    const footer = buildTurnProtocolFooter({
      session: 's-linux',
      request: 'r2',
      round: 2,
      label: '下轮回显标识',
    });
    expect(footer).toContain('[下轮回显标识] v=1 | session="s-linux" | request="r2" | round=2');
  });

  it('preserves healthy sibling results when only one item exceeds the turn budget', () => {
    const hugeBlob = 'x'.repeat(MAX_TURN_PAYLOAD_BYTES + 20_000);
    const { envelope } = encodeResultsEnvelope({
      session: 's1',
      request: 'r1',
      round: 1,
      nextRequest: 'r2',
      nextRound: 2,
      results: [
        { id: 'c1', ok: true, data: { summary: 'small healthy result' } },
        { id: 'c2', ok: true, data: { customHugePayload: hugeBlob } },
      ],
    });
    expect(envelope.results[0]?.ok).toBe(true);
    expect(envelope.results[0]?.data?.summary).toBe('small healthy result');
    expect(envelope.results[1]?.ok).toBe(false);
    expect(envelope.results[1]?.error?.code).toBe('OUTPUT_LIMIT');
  });

  it('includes modified file paths in evaluateDoneGate rejection feedback', () => {
    const guard = new AutonomousLoopGuard();
    const verdict = guard.evaluateDoneGate(2, 'pending_retest', true, [
      'extension/src/protocol/prompt.ts',
      'extension/src/protocol/encoder.ts',
    ]);
    expect(verdict.allowDone).toBe(false);
    expect(verdict.rejectionFeedback).toContain('extension/src/protocol/prompt.ts');
    expect(verdict.rejectionFeedback).toContain('extension/src/protocol/encoder.ts');
  });
});
