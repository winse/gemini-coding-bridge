import { ToolCallItem } from '../protocol/schemas';

export interface DoomLoopVerdict {
  tripped: boolean;
  kind?: 'identical_calls' | 'identical_error' | 'no_progress';
  reason?: string;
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

/**
 * OpenCode-inspired Doom-Loop & No-Progress Circuit Breaker ("知进退").
 * Detects:
 * 1. 3 consecutive identical tool call batches (exact same tool + args)
 * 2. 3 consecutive rounds hitting the exact same error signature (e.g. same failing test/compile error)
 * 3. N consecutive rounds (default 6) with zero file modifications and zero task completion
 */
export class AutonomousLoopGuard {
  private lastCallSignature: string | null = null;
  private identicalCallStreak = 0;

  private lastErrorSignature: string | null = null;
  private identicalErrorStreak = 0;

  private roundsWithoutEdit = 0;
  private verificationRejectionCount = 0;

  constructor(
    private readonly maxIdenticalCalls = 3,
    private readonly maxIdenticalErrors = 3,
    private readonly maxRoundsWithoutEdit = 6,
    private readonly maxVerificationRejections = 2,
  ) {}

  reset(): void {
    this.lastCallSignature = null;
    this.identicalCallStreak = 0;
    this.lastErrorSignature = null;
    this.identicalErrorStreak = 0;
    this.roundsWithoutEdit = 0;
    this.verificationRejectionCount = 0;
  }

  recordToolBatch(
    calls: ToolCallItem[],
    hadEffectiveEdit: boolean,
    errorSignatures: string[],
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
      this.roundsWithoutEdit = 0;
    } else {
      this.roundsWithoutEdit += 1;
      if (this.roundsWithoutEdit >= this.maxRoundsWithoutEdit) {
        return {
          tripped: true,
          kind: 'no_progress',
          reason: `连续 ${this.roundsWithoutEdit} 轮未产生有效代码修改，已暂停避免空转；你可以用 @文件 直接指明修改位置`,
        };
      }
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
      const reason =
        testStatus === 'failed'
          ? '最近一次测试/验证尚未通过（exitCode != 0）'
          : `你已修改 ${modifiedFileCount} 个文件，但修改后尚未运行构建或测试验证`;
      return {
        allowDone: false,
        rejectionFeedback: `[系统完工门禁拦截 · 第 ${this.verificationRejectionCount}/${this.maxVerificationRejections} 次] ${reason}。请先通过 run_command 运行对应测试或构建确认通过，再输出 done。`,
      };
    }
    return { allowDone: true };
  }
}
