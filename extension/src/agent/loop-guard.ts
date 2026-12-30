import { LOCAL_MCP_PREFIX, ToolCallItem } from '../protocol/schemas';

let pendingLoopGuardNudge: string | null = null;

export function consumePendingLoopGuardNudge(): string | null {
  const msg = pendingLoopGuardNudge;
  pendingLoopGuardNudge = null;
  return msg;
}

export interface DoomLoopVerdict {
  tripped: boolean;
  kind?: 'identical_calls' | 'identical_error' | 'no_progress';
  reason?: string;
  /** Soft non-blocking system reminder injected into next round's tool results to help the AI converge without pausing. */
  nudgeMessage?: string;
}

export interface ToolBatchProgressContext {
  /** True for Ask mode, explore/reviewer subagents, or pure read-only code analysis tasks. */
  readOnlyContext?: boolean;
  /** Call IDs that failed (tool error or non-zero command exit code). */
  failedCallIds?: ReadonlySet<string>;
  /** Call IDs that succeeded with empty output (e.g. search with 0 hits, empty list_files). */
  emptyResultCallIds?: ReadonlySet<string>;
  /** Relative paths modified in this round so subsequent re-reads count as fresh evidence. */
  editedPaths?: readonly string[];
}

const READ_ONLY_INTENT_RE =
  /分析|了解|熟悉|梳理|总结|汇总|概括|概览|介绍|解释|说明|查看|阅读|读一下|读代码|浏览|巡检|审查|评审|复盘|架构|结构|原理|流程|调用链|依赖关系|对比|检索|查找|搜索|排查|诊断|看看.*代码|analyze|analyse|explain|review|inspect|explore|summarize|summarise|overview|understand|audit|architecture|walkthrough|investigate|diagnose|read\s+(?:the\s+)?code/i;

const NON_MUTATING_REFERENCE_RE =
  /(?:最近|已|刚|历史|上次|之前|本次|git\s*)(?:修改|改动|更改|变更|提交|新增|删除)(?:的|过|记录|历史|文件|内容|代码)?|(?:修改|改动|变更)(?:记录|历史|摘要|说明|建议)|(?:优化|改进|重构|修复)(?:建议|方案|思路|方向|计划)|(?:recent|existing|last|previous)\s+(?:changes?|edits?|modifications?)/gi;

const MUTATION_INTENT_RE =
  /修复|修一下|修改|改动|更改|改造|改一下|实现|新增|添加|加上|创建|编写|写一个|写单测|补测试|重构|删除|删掉|移除|清理|替换|重命名|升级|迁移|格式化|优化(?:代码|性能|实现|逻辑)|\b(?:fix|edit|modify|implement|add|create|write|refactor|delete|remove|rename|replace|migrate|upgrade|patch)\b/i;

/**
 * Classifies whether a user task prompt expresses a pure read-only exploration / analysis /
 * code-review intent (without asking to modify files).
 */
export function isReadOnlyAnalysisTask(taskText: string | null | undefined): boolean {
  const trimmed = (taskText ?? '').trim();
  if (!trimmed) return false;
  if (!READ_ONLY_INTENT_RE.test(trimmed)) return false;
  const withoutPastRefs = trimmed.replace(NON_MUTATING_REFERENCE_RE, ' ');
  return !MUTATION_INTENT_RE.test(withoutPastRefs);
}

function normalizePath(raw: unknown): string {
  return String(raw ?? '')
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .trim();
}

function stableStringify(val: unknown): string {
  if (val === null || typeof val !== 'object') {
    return JSON.stringify(val);
  }
  if (Array.isArray(val)) {
    return `[${val.map(stableStringify).join(',')}]`;
  }
  const keys = Object.keys(val as Record<string, unknown>).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify((val as Record<string, unknown>)[k])}`).join(',')}}`;
}

function extractExplorationKeys(call: ToolCallItem): string[] {
  const args = call.args ?? {};
  const folder = normalizePath(args.folder ?? '');
  switch (call.name) {
    case 'read_files': {
      if (!Array.isArray(args.files)) return [];
      const keys: string[] = [];
      for (const item of args.files) {
        if (!item || typeof item !== 'object') continue;
        const rec = item as {
          path?: unknown;
          startLine?: unknown;
          endLine?: unknown;
          outlineOnly?: unknown;
        };
        const p = normalizePath(rec.path);
        if (!p) continue;
        const start = typeof rec.startLine === 'number' ? rec.startLine : '';
        const end = typeof rec.endLine === 'number' ? rec.endLine : '';
        const outline = rec.outlineOnly === true ? 'outline' : 'full';
        keys.push(`read:${folder}\0${p}\0${start}\0${end}\0${outline}`);
      }
      return keys;
    }
    case 'list_files': {
      const p = normalizePath(args.path ?? '.');
      const depth = args.depth ?? '';
      const limit = args.limit ?? '';
      const cursor = args.cursor ?? '';
      return [`list:${folder}\0${p}\0${depth}\0${limit}\0${cursor}`];
    }
    case 'search': {
      const queries: string[] = [];
      if (Array.isArray(args.queries)) {
        for (const item of args.queries) {
          const q = String(item ?? '').trim();
          if (q) queries.push(q);
        }
      }
      if (queries.length === 0) {
        const single = String(args.query ?? '').trim();
        if (single) queries.push(single);
      }
      if (queries.length === 0) return [];
      const mode = String(args.mode ?? 'literal');
      const caseSensitive =
        typeof args.caseSensitive === 'boolean' ? String(args.caseSensitive) : '';
      const path = normalizePath(args.path ?? '');
      const glob = String(args.glob ?? '');
      const contextLines = typeof args.contextLines === 'number' ? args.contextLines : '';
      const limit = typeof args.limit === 'number' ? args.limit : '';
      const cursor = String(args.cursor ?? '');
      return queries.map(
        (q) =>
          `search:${folder}\0${mode}\0${caseSensitive}\0${path}\0${glob}\0${contextLines}\0${limit}\0${q}\0${cursor}`,
      );
    }
    case 'project_info':
      return [`project_info:${folder}`];
    case 'run_command':
    case 'start_job':
      return [`cmd:${call.name}:${stableStringify(args)}`];
    case 'poll_job':
      return [`job:poll:${stableStringify(args)}`];
    case 'stop_job': {
      const jobId = String(args.jobId ?? '').trim();
      return jobId ? [`job:stop:${jobId}`] : [];
    }
    case 'stop_subagent': {
      const id = String(args.id ?? '').trim();
      return id ? [`sub:stop:${id}`] : [];
    }
    case 'tool_lookup':
    case 'get_tool_schema':
    case 'lesson_search':
    case 'lesson_record':
      return [`meta:${call.name}:${stableStringify(args)}`];
    default:
      // New project, stage, selection or assembly parameters advance a Flow
      // workflow. Repeated polls and previews keep the same key.
      if (call.name.startsWith('flow_')) {
        return [`flow:${call.name}:${stableStringify(args)}`];
      }
      if (call.name.startsWith('browser_')) {
        return [`browser:${call.name}:${stableStringify(args)}`];
      }
      if (call.name.startsWith(LOCAL_MCP_PREFIX)) {
        return [`mcp:${call.name}:${stableStringify(args)}`];
      }
      return [];
  }
}

/**
 * OpenCode-inspired Doom-Loop & No-Progress Circuit Breaker ("知进退").
 * Distinguishes productive forward exploration (reading new files/ranges/outlines, searching unseen
 * queries, listing new directories, running passing diagnostic commands, advancing job polls) from
 * genuine repetition/spinning:
 * 1. 3 consecutive identical tool call batches (exact same tool + args)
 * 2. 3 consecutive rounds hitting the exact same error signature
 * 3. N consecutive stagnant rounds (default 6) with zero edits AND zero novel successful progress
 *    (catches A->B->A->B re-read loops, repeated empty searches, or failing retries)
 * 4. Continuous non-repeating exploration/execution is NEVER paused for manual confirmation. For
 *    mutation tasks only, an optional soft non-blocking rhythm nudge may be appended every M rounds
 *    (default 12, 0 disables) to encourage batching/convergence while letting the run keep going.
 */
export class AutonomousLoopGuard {
  private lastCallSignature: string | null = null;
  private identicalCallStreak = 0;

  private lastErrorSignature: string | null = null;
  private identicalErrorStreak = 0;

  private stagnantRounds = 0;
  private novelExplorationStreak = 0;
  private readonly seenExplorationKeys = new Set<string>();
  private verificationRejectionCount = 0;

  constructor(
    private readonly maxIdenticalCalls = 3,
    private readonly maxIdenticalErrors = 3,
    private readonly maxStagnantRounds = 6,
    private readonly maxVerificationRejections = 2,
    private readonly novelExplorationNudgeInterval = 12,
  ) {}

  reset(): void {
    this.lastCallSignature = null;
    this.identicalCallStreak = 0;
    this.lastErrorSignature = null;
    this.identicalErrorStreak = 0;
    this.stagnantRounds = 0;
    this.novelExplorationStreak = 0;
    this.seenExplorationKeys.clear();
    this.verificationRejectionCount = 0;
    pendingLoopGuardNudge = null;
  }

  /**
   * Resets consecutive pause streak counters after explicit user confirmation to continue,
   * while keeping `seenExplorationKeys` so already-read files are still recognized as duplicates.
   */
  acknowledgeUserContinue(): void {
    this.identicalCallStreak = 0;
    this.identicalErrorStreak = 0;
    this.stagnantRounds = 0;
    this.novelExplorationStreak = 0;
    pendingLoopGuardNudge = null;
  }

  private invalidateAfterEdit(editedPaths?: readonly string[]): void {
    const normalizedEdited = editedPaths
      ? new Set(editedPaths.map(normalizePath).filter(Boolean))
      : null;

    for (const key of Array.from(this.seenExplorationKeys)) {
      if (key.startsWith('cmd:') || key.startsWith('job:poll:')) {
        this.seenExplorationKeys.delete(key);
        continue;
      }
      if (normalizedEdited && normalizedEdited.size > 0 && key.startsWith('read:')) {
        const parts = key.slice('read:'.length).split('\0');
        const folder = parts[0] ?? '';
        const filePath = parts[1] ?? '';
        const qualified = folder ? `${folder}/${filePath}` : filePath;
        if (normalizedEdited.has(filePath) || normalizedEdited.has(qualified)) {
          this.seenExplorationKeys.delete(key);
        }
      }
    }
  }

  recordToolBatch(
    calls: ToolCallItem[],
    hadEffectiveEdit: boolean,
    errorSignatures: string[],
    context?: ToolBatchProgressContext,
  ): DoomLoopVerdict {
    const batchSig = calls
      .map((c) => `${c.name}:${stableStringify(c.args)}`)
      .join('|');

    if (batchSig && batchSig === this.lastCallSignature) {
      this.identicalCallStreak += 1;
    } else {
      this.lastCallSignature = batchSig;
      this.identicalCallStreak = 1;
    }

    if (this.identicalCallStreak >= this.maxIdenticalCalls) {
      return {
        tripped: true,
        kind: 'identical_calls',
        reason: `疑似陷入死循环：连续 ${this.identicalCallStreak} 轮发出了完全相同的工具调用 (${calls.map((c) => c.name).join(', ')})，已暂停等待你指路或回滚`,
      };
    }

    if (errorSignatures.length > 0) {
      const normalizedErr = errorSignatures.map((s) => s.trim().slice(0, 140)).sort().join('|');
      if (normalizedErr === this.lastErrorSignature) {
        this.identicalErrorStreak += 1;
      } else {
        this.lastErrorSignature = normalizedErr;
        this.identicalErrorStreak = 1;
      }
      if (this.identicalErrorStreak >= this.maxIdenticalErrors) {
        return {
          tripped: true,
          kind: 'identical_error',
          reason: `疑似陷入修复死胡同：连续 ${this.identicalErrorStreak} 轮触发相同错误 (${errorSignatures[0]!.slice(0, 80)})，建议人工查看报错或补充线索`,
        };
      }
    } else {
      this.lastErrorSignature = null;
      this.identicalErrorStreak = 0;
    }

    if (hadEffectiveEdit) {
      this.stagnantRounds = 0;
      this.novelExplorationStreak = 0;
      this.invalidateAfterEdit(context?.editedPaths);
      return { tripped: false };
    }

    let novelCount = 0;
    const assumeAllFailed = !context?.failedCallIds && errorSignatures.length > 0;
    if (!assumeAllFailed) {
      for (const call of calls) {
        if (context?.failedCallIds?.has(call.id)) continue;
        if (context?.emptyResultCallIds?.has(call.id)) continue;
        for (const key of extractExplorationKeys(call)) {
          if (!this.seenExplorationKeys.has(key)) {
            this.seenExplorationKeys.add(key);
            novelCount += 1;
          }
        }
      }
    }

    if (novelCount > 0) {
      this.stagnantRounds = 0;
      this.novelExplorationStreak += 1;
      if (
        !context?.readOnlyContext &&
        this.novelExplorationNudgeInterval > 0 &&
        this.novelExplorationStreak % this.novelExplorationNudgeInterval === 0
      ) {
        const nudgeMessage = `[系统节奏提醒] 本次任务已连续只读探索 ${this.novelExplorationStreak} 轮（累计 ${this.seenExplorationKeys.size} 项）。若仍需调研可继续，建议优先用单次 read_files 合并整读（最多 12 个文件、省略 startLine/endLine，每轮最多 8 个调用）；若已具备最小可行信息，请简明列出改动计划与假设，直接通过 \`\`\`gcb 代码块（type="calls"）输出 edit_files（支持同文件多段与最多 16 处合并修改）/ write_file 交由用户本机扩展执行；仅存在关键歧义时输出 type="ask" 向用户确认。`;
        pendingLoopGuardNudge = nudgeMessage;
        return { tripped: false, nudgeMessage };
      }
      return { tripped: false };
    }

    this.stagnantRounds += 1;
    if (this.stagnantRounds >= this.maxStagnantRounds) {
      return {
        tripped: true,
        kind: 'no_progress',
        reason: context?.readOnlyContext
          ? `连续 ${this.stagnantRounds} 轮未获取到新的代码或检索进展（重复读取/空检索/报错），已暂停避免空转；你可以指定重点文件或让 AI 先汇总当前结论`
          : `连续 ${this.stagnantRounds} 轮未产生有效代码修改或新的有效探索进展，已暂停避免空转；你可以用 @文件 直接指明目标位置`,
      };
    }

    return { tripped: false };
  }

  /**
   * Verification-Driven Completion Gate ("干到死"):
   * Rejects premature `done` when files were modified but tests/builds are still `pending_retest` or `failed`.
   */
  evaluateDoneGate(
    modifiedFileCount: number,
    testStatus: 'not_run' | 'pending_retest' | 'passed' | 'failed' | 'unknown',
    enforceVerification: boolean,
    modifiedFiles?: readonly string[],
  ): { allowDone: boolean; rejectionFeedback?: string } {
    if (!enforceVerification || modifiedFileCount === 0) {
      return { allowDone: true };
    }
    if (testStatus === 'passed') {
      return { allowDone: true };
    }
    if (this.verificationRejectionCount >= this.maxVerificationRejections) {
      return { allowDone: true };
    }
    if (testStatus === 'pending_retest' || testStatus === 'failed') {
      this.verificationRejectionCount += 1;
      const previewFiles =
        modifiedFiles && modifiedFiles.length > 0
          ? `（涉及：${modifiedFiles.slice(0, 5).join(', ')}${modifiedFiles.length > 5 ? ` 等 ${modifiedFiles.length} 个文件` : ''}）`
          : '';
      const reason =
        testStatus === 'failed'
          ? `最近一次测试/验证尚未通过（exitCode != 0）${previewFiles}`
          : `你已修改 ${modifiedFileCount} 个文件${previewFiles}，但修改后尚未运行构建或测试验证`;
      return {
        allowDone: false,
        rejectionFeedback: `[系统完工门禁拦截 · 第 ${this.verificationRejectionCount}/${this.maxVerificationRejections} 次] ${reason}。请先通过 run_command 运行对应定向测试或构建确认通过，再输出 done。`,
      };
    }
    return { allowDone: true };
  }
}
