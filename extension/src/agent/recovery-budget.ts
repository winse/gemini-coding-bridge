import { META_TOOLS } from '../protocol/schemas';

export const MAX_DRIFT_RECOVERY_PER_CHAIN = 1;
export const MAX_MISSING_ENVELOPE_AUTO_REMINDS = 2;
export const MAX_CAPABILITY_REFUSAL_AUTO_RETRIES = 2;

/**
 * Tracks bounded automatic reminders when the web model returns an empty reply, plain-text
 * message without any ` ```gcb ` envelope, or transient capability refusal/disclaimer (up to 2
 * consecutive retries: attempt 1 sends a concise targeted reminder; attempt 2 escalates or
 * reframes cleanly; capped at 1 if a prior protocol-drift recovery already fired in the chain).
 * Resets ONLY on substantive non-meta tool progress or explicit user action.
 */
export class MissingEnvelopeReminderBudget {
  private usedInChain = 0;

  constructor(private readonly maxPerChain = MAX_MISSING_ENVELOPE_AUTO_REMINDS) {}

  reset(): void {
    this.usedInChain = 0;
  }

  getMax(priorDriftConsumed = false): number {
    // Prevent alternating `Type B/C/D/E -> Empty/PlainText -> ...` from exceeding 2 total auto-sends.
    return priorDriftConsumed ? Math.max(1, this.maxPerChain - 1) : this.maxPerChain;
  }

  getUsed(): number {
    return this.usedInChain;
  }

  getRemaining(priorDriftConsumed = false): number {
    return Math.max(0, this.getMax(priorDriftConsumed) - this.usedInChain);
  }

  canAutoRemind(opts: {
    autoSend: boolean;
    hasComposerDraft: boolean;
    uiAvailable: boolean;
    priorDriftConsumed?: boolean;
  }): boolean {
    return (
      opts.autoSend &&
      !opts.hasComposerDraft &&
      opts.uiAvailable &&
      this.getRemaining(Boolean(opts.priorDriftConsumed)) > 0
    );
  }

  consume(priorDriftConsumed = false): { attempt: number; max: number } | null {
    const max = this.getMax(priorDriftConsumed);
    if (this.usedInChain >= max) {
      return null;
    }
    this.usedInChain += 1;
    return { attempt: this.usedInChain, max };
  }

  noteToolBatchOutcome(succeededToolNames: readonly string[]): void {
    if (succeededToolNames.some((name) => !META_TOOLS.has(name))) {
      this.usedInChain = 0;
    }
  }

  noteExplicitUserAction(): void {
    this.usedInChain = 0;
  }
}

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
