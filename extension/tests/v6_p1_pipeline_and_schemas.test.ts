import { describe, expect, it } from 'vitest';
import { ToolArgsSchemas, ToolCallItem } from '../src/protocol/schemas';
import {
  FailureRepeatTracker,
  partitionRoundExecutionPipeline,
} from '../src/agent/turn-gate';

describe('V6 Phase P1: Extended Schemas, Same-Round Pipeline & Differentiated Failure Tracker', () => {
  it('validates P1.1 & P1.2 tool schemas (search.queries, outlineOnly, edit_files optional hash + verify)', () => {
    // search with queries[]
    const s1 = ToolArgsSchemas.search.safeParse({
      queries: ['ScoreEngine', 'WorkerPool'],
      caseSensitive: false,
    });
    expect(s1.success).toBe(true);

    // search with neither query nor queries fails
    const sBad = ToolArgsSchemas.search.safeParse({ mode: 'literal' });
    expect(sBad.success).toBe(false);

    // read_files with outlineOnly
    const r1 = ToolArgsSchemas.read_files.safeParse({
      files: [{ path: 'src/app.ts', outlineOnly: true }],
    });
    expect(r1.success).toBe(true);

    // edit_files without expectedHash + replaceAll + inline verify
    const e1 = ToolArgsSchemas.edit_files.safeParse({
      edits: [
        {
          path: 'src/app.ts',
          oldText: 'foo',
          newText: 'bar',
          replaceAll: true,
        },
      ],
      verify: {
        program: 'npm',
        args: ['test'],
        rollbackOnFail: true,
      },
    });
    expect(e1.success).toBe(true);

    // edit_files line-range without expectedHash fails
    const eBad = ToolArgsSchemas.edit_files.safeParse({
      edits: [
        {
          path: 'src/app.ts',
          startLine: 1,
          endLine: 3,
          newText: 'const x = 1;',
        },
      ],
    });
    expect(eBad.success).toBe(false);

    // edit_files renameTo only succeeds
    const eRename = ToolArgsSchemas.edit_files.safeParse({
      edits: [{ path: 'src/old.ts', renameTo: 'src/new.ts' }],
    });
    expect(eRename.success).toBe(true);
  });

  it('partitions same-round calls into parallel prefix reads and sequential dependent pipeline', () => {
    const calls: ToolCallItem[] = [
      { id: 'c1', name: 'read_files', args: { files: [{ path: 'src/a.ts' }] } },
      { id: 'c2', name: 'search', args: { query: 'foo' } },
      {
        id: 'c3',
        name: 'edit_files',
        args: { edits: [{ path: 'src/a.ts', oldText: '1', newText: '2' }] },
      },
      { id: 'c4', name: 'read_files', args: { files: [{ path: 'src/a.ts' }] } },
      { id: 'c5', name: 'read_files', args: { files: [{ path: 'src/b.ts' }] } },
      { id: 'c6', name: 'run_command', args: { program: 'npm', args: ['test'] } },
      { id: 'c7', name: 'read_files', args: { files: [{ path: 'src/c.ts' }] } },
    ];

    const isReadOnly = (c: ToolCallItem) => c.name === 'read_files' || c.name === 'search';
    const { initialParallelReads, sequentialCalls } = partitionRoundExecutionPipeline(
      calls,
      isReadOnly,
    );

    // c1, c2, and c5 (independent file before shell command) can run in parallel
    expect(initialParallelReads.map((c) => c.id)).toEqual(['c1', 'c2', 'c5']);
    // c3 (edit a.ts), c4 (read a.ts after edit), c6 (run_command), c7 (read after shell) run sequentially
    expect(sequentialCalls.map((c) => c.id)).toEqual(['c3', 'c4', 'c6', 'c7']);
  });

  it('uses argsDigest and threshold=3 for PATCH_CONFLICT/FILE_CHANGED in FailureRepeatTracker', () => {
    const tracker = new FailureRepeatTracker(2);

    // Different argsDigest on PATCH_CONFLICT should NOT trip
    expect(
      tracker.recordBatchFailures([
        {
          toolName: 'edit_files',
          code: 'PATCH_CONFLICT',
          message: 'oldText not found',
          argsDigest: '{"oldText":"v1"}',
        },
      ]),
    ).toBe(false);
    expect(
      tracker.recordBatchFailures([
        {
          toolName: 'edit_files',
          code: 'PATCH_CONFLICT',
          message: 'oldText not found',
          argsDigest: '{"oldText":"v2"}',
        },
      ]),
    ).toBe(false);

    // Identical PATCH_CONFLICT needs 3 consecutive repeats to trip
    expect(
      tracker.recordBatchFailures([
        {
          toolName: 'edit_files',
          code: 'PATCH_CONFLICT',
          message: 'oldText not found',
          argsDigest: '{"oldText":"v2"}',
        },
      ]),
    ).toBe(false);
    expect(
      tracker.recordBatchFailures([
        {
          toolName: 'edit_files',
          code: 'PATCH_CONFLICT',
          message: 'oldText not found',
          argsDigest: '{"oldText":"v2"}',
        },
      ]),
    ).toBe(true);

    // Non-patch errors still trip at threshold=2
    tracker.reset();
    expect(
      tracker.recordBatchFailures([
        { toolName: 'run_command', code: 'TIMEOUT', message: 'timed out', argsDigest: 'npm' },
      ]),
    ).toBe(false);
    expect(
      tracker.recordBatchFailures([
        { toolName: 'run_command', code: 'TIMEOUT', message: 'timed out', argsDigest: 'npm' },
      ]),
    ).toBe(true);
  });
});
