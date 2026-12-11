import { describe, expect, it, vi } from 'vitest';
import {
  buildCheckpointHandoffPrompt,
  isSessionDegraded,
} from '../src/agent/loop';
import { SpeculativePrefetchCache } from '../src/agent/prefetch-cache';
import { encodeResultsEnvelope, utf8ByteLength } from '../src/protocol/encoder';
import {
  SOFT_TURN_PAYLOAD_BYTES,
  SOFT_TURN_PAYLOAD_BYTES_AISTUDIO,
} from '../src/protocol/schemas';
import type { TaskCheckpoint } from '../src/storage/indexeddb';

describe('V6 Phase P2: Soft Turn Budgets, Speculative Prefetch & Long-Session Handoff', () => {
  it('enforces 64 KiB (Gemini) and 128 KiB (AI Studio) soft turn budgets when budgetMode is soft', () => {
    const bigText = Array.from({ length: 2400 }, (_, i) => `const line_${i} = "${'x'.repeat(50)}";`).join('\n');
    const makeResults = () => [
      {
        id: 'c1',
        ok: true,
        data: {
          files: [
            {
              path: 'src/a.ts',
              text: bigText,
              hash: 'sha256:a',
              startLine: 1,
              endLine: 2400,
              totalLines: 2400,
              truncated: false,
            },
          ],
        },
      },
    ];

    const gemSoft = encodeResultsEnvelope({
      session: 's1',
      request: 'r1',
      round: 1,
      nextRequest: 'r2',
      nextRound: 2,
      platform: 'gemini',
      budgetMode: 'soft',
      results: makeResults(),
    });
    expect(utf8ByteLength(JSON.stringify(gemSoft.envelope))).toBeLessThanOrEqual(
      SOFT_TURN_PAYLOAD_BYTES,
    );

    const aistudioSoft = encodeResultsEnvelope({
      session: 's1',
      request: 'r1',
      round: 1,
      nextRequest: 'r2',
      nextRound: 2,
      platform: 'aistudio',
      budgetMode: 'soft',
      results: makeResults(),
    });
    expect(utf8ByteLength(JSON.stringify(aistudioSoft.envelope))).toBeLessThanOrEqual(
      SOFT_TURN_PAYLOAD_BYTES_AISTUDIO,
    );
    expect(utf8ByteLength(JSON.stringify(aistudioSoft.envelope))).toBeGreaterThan(
      SOFT_TURN_PAYLOAD_BYTES,
    );
  });

  it('speculatively prefetches closed read-only gcb calls during streaming and consumes them once', async () => {
    const cache = new SpeculativePrefetchCache(15_000);
    const dispatcher = vi.fn(async (call) => ({
      id: call.id,
      ok: true,
      data: { prefetched: true, tool: call.name },
    }));

    const streamingMsg = [
      '读取目标文件。',
      '```gcb',
      JSON.stringify({
        v: 1,
        type: 'calls',
        session: 's1',
        request: 'r1',
        round: 1,
        calls: [
          { id: 'c1', name: 'read_files', args: { files: [{ path: 'src/app.ts' }] } },
          { id: 'c2', name: 'edit_files', args: { edits: [{ path: 'src/app.ts', oldText: 'a', newText: 'b' }] } },
          { id: 'c3', name: 'read_files', args: { files: [{ path: 'src/app.ts' }] } },
        ],
      }),
      '```',
    ].join('\n');

    // Only c1 (read_files before mutation) should be prefetched; c2 (edit) and c3 (post-edit read) must NOT be prefetched
    const launched = cache.maybePrefetchFromStreamingText(
      streamingMsg,
      { session: 's1', request: 'r1', round: 1 },
      dispatcher,
      1000,
    );
    expect(launched).toBe(1);
    expect(dispatcher).toHaveBeenCalledTimes(1);

    // Repeating with same text deduplicates
    const launchedAgain = cache.maybePrefetchFromStreamingText(
      streamingMsg,
      { session: 's1', request: 'r1', round: 1 },
      dispatcher,
      1200,
    );
    expect(launchedAgain).toBe(0);

    // Consuming c1 returns the prefetched promise once
    const hit = cache.consume(
      's1',
      'r1',
      1,
      { id: 'c1', name: 'read_files', args: { files: [{ path: 'src/app.ts' }] } },
      1500,
    );
    expect(hit).not.toBeNull();
    const res = await hit!;
    expect(res.ok).toBe(true);
    expect(res.data).toEqual({ prefetched: true, tool: 'read_files' });

    // Second consume returns null
    const miss = cache.consume(
      's1',
      'r1',
      1,
      { id: 'c1', name: 'read_files', args: { files: [{ path: 'src/app.ts' }] } },
      1600,
    );
    expect(miss).toBeNull();
  });

  it('detects long-session degradation and builds structured Checkpoint Handoff prompt', () => {
    expect(isSessionDegraded({ round: 5, cumulativeInjectedBytes: 100 * 1024 }).degraded).toBe(false);
    const byRound = isSessionDegraded({ round: 16, cumulativeInjectedBytes: 50 * 1024 });
    expect(byRound.degraded).toBe(true);
    expect(byRound.reason).toContain('16');

    const byBytes = isSessionDegraded({ round: 6, cumulativeInjectedBytes: 500 * 1024, avgTtftMs: 4200 });
    expect(byBytes.degraded).toBe(true);
    expect(byBytes.reason).toContain('500 KiB');

    const mockCp = {
      round: 16,
      title: '重构检索模块',
      recentSummary: '已完成索引构建与单元测试',
      modifiedFiles: ['host/src/filesystem/index.rs', 'host/src/filesystem/read.rs'],
      testStatus: 'passed',
      messages: [
        {
          id: 'u1',
          role: 'user',
          round: 1,
          timestampMs: 1,
          parts: [{ kind: 'text', text: '优化本地文件搜索速度并接入前端 Schema' }],
        },
      ],
    } as unknown as TaskCheckpoint;

    const handoff = buildCheckpointHandoffPrompt(mockCp);
    expect(handoff).toContain('Checkpoint Handoff');
    expect(handoff).toContain('优化本地文件搜索速度并接入前端 Schema');
    expect(handoff).toContain('host/src/filesystem/index.rs');
    expect(handoff).toContain('passed');
  });
});
