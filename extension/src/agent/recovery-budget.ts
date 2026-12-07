import { META_TOOLS } from '../protocol/schemas';

export const MAX_DRIFT_RECOVERY_PER_CHAIN = 1;

/**
 * V5 Phase 2 Failure-Chain Drift Recovery Budget (inspired by MCP-SuperAssistant-G `geminiRecoveryBudget.ts`).
 * - Allows at most 1 automatic protocol-drift recovery prompt per failure chain.
 * - Never auto-sends if `autoSend` is false, UI is disconnected (for root session), or user has an unsent composer draft!
 * - Resets budget ONLY when:
 *   1) At least 1 genuinely successful non-meta tool (`!META_TOOLS.has(name)`) completed (`noteSubstantiveToolProgress`), OR
 *   2) The human user initiates a new task / manually clicks Resume or Send (`noteExplicitUserAction`).
 * - Prevents infinite `Drift A -> Auto Remind -> Drift B -> Auto Remind` self-chatting loops!
 */
export class DriftRecoveryBudget {
  private remaining = MAX_DRIFT_RECOVERY_PER_CHAIN;
  private autoRecoveriesUsed = 0;

  reset(): void {
    this.remaining = MAX_DRIFT_RECOVERY_PER_CHAIN;
    this.autoRecoveriesUsed = 0;
  }

  getRemaining(): number {
    return this.remaining;
  }

  getTotalUsed(): number {
    return this.autoRecoveriesUsed;
  }

  canAutoRecover(opts: {
    autoSend: boolean;
    hasComposerDraft: boolean;
    uiAvailable: boolean;
  }): boolean {
    return (
      opts.autoSend &&
      !opts.hasComposerDraft &&
      opts.uiAvailable &&
      this.remaining > 0
    );
  }

  consume(): boolean {
    if (this.remaining <= 0) {
      return false;
    }
    this.remaining -= 1;
    this.autoRecoveriesUsed += 1;
    return true;
  }

  /**
   * Resets the 1-retry budget ONLY if at least one non-meta tool succeeded in the batch.
   */
  noteToolBatchOutcome(succeededToolNames: readonly string[]): void {
    const madeSubstantiveProgress = succeededToolNames.some((name) => !META_TOOLS.has(name));
    if (madeSubstantiveProgress) {
      this.remaining = MAX_DRIFT_RECOVERY_PER_CHAIN;
    }
  }

  /**
   * Resets the 1-retry budget when the human user explicitly intervenes (new task, resume, manual confirm).
   */
  noteExplicitUserAction(): void {
    this.remaining = MAX_DRIFT_RECOVERY_PER_CHAIN;
  }
}
