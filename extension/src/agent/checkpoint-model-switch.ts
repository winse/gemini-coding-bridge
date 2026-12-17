import { formatModelDisplayLabel, resolveModelDisplayLabel } from '../adapter/common/model-picker-labels';
import { resolveCheckpointStartedAtMs } from '../storage/history-sync';
import { ChatMessage, TaskCheckpoint } from '../storage/indexeddb';
import { PersistedModelSelection } from '../storage/preferences';
import { appendOrCoalesceModelSwitchMessage } from '../workbench/timeline';

export function initializeCheckpointStartAndModel(
  cp: TaskCheckpoint | null | undefined,
  opts: { modelLabel?: string | null; startedAtMs?: number },
): boolean {
  if (!cp) return false;
  let mutated = false;
  const resolvedStart =
    typeof opts.startedAtMs === 'number' && opts.startedAtMs > 0
      ? opts.startedAtMs
      : resolveCheckpointStartedAtMs(cp);
  if (resolvedStart > 0 && cp.startedAtMs !== resolvedStart) {
    cp.startedAtMs = resolvedStart;
    mutated = true;
  }
  const cleanModel = (opts.modelLabel ?? '').replace(/\s+/g, ' ').trim();
  if (cleanModel && cp.activeModelLabel !== cleanModel) {
    cp.activeModelLabel = cleanModel;
    mutated = true;
  }
  return mutated;
}

/**
 * Records or coalesces an inline `model_switch` system message at the tail of `cp.messages`
 * (`模型已从 X 更改为 Y`) and updates `cp.activeModelLabel`.
 * Returns `true` when `cp.messages` or `cp.activeModelLabel` changed.
 */
export function recordModelSwitchOnCheckpoint(
  cp: TaskCheckpoint | null | undefined,
  params: {
    fromModel?: string | null;
    toModel?: string | null;
    timestampMs?: number;
  },
): { messageMutated: boolean; labelMutated: boolean } {
  if (!cp) return { messageMutated: false, labelMutated: false };
  const toClean = (params.toModel ?? '').replace(/\s+/g, ' ').trim();
  if (!toClean) return { messageMutated: false, labelMutated: false };

  const explicitFrom = (params.fromModel ?? '').replace(/\s+/g, ' ').trim();
  const effectiveFrom = (cp.activeModelLabel ?? '').replace(/\s+/g, ' ').trim() || explicitFrom;
  const prevActive = cp.activeModelLabel;
  cp.activeModelLabel = toClean;
  const labelMutated = prevActive !== toClean;

  let messageMutated = false;
  if (cp.messages && cp.messages.length > 0 && effectiveFrom) {
    messageMutated = appendOrCoalesceModelSwitchMessage(cp.messages, {
      fromModel: effectiveFrom,
      toModel: toClean,
      round: cp.round,
      sessionId: cp.sessionId,
      timestampMs: params.timestampMs,
    });
  }

  return { messageMutated, labelMutated };
}

/**
 * After `editAndRerunMessage` truncates `cp.messages` to `[...keptPrefix, editedUserMsg]`,
 * ensures any model change on Turn 2+ inserts/coalesces `model_switch` right before `editedUserMsg`
 * (while Turn 0 edits start cleanly on the new model without a leading divider).
 */
export function applyEditRerunModelSwitchOnCheckpoint(
  cp: TaskCheckpoint | null | undefined,
  params: {
    desiredModel?: PersistedModelSelection | null;
    modelChanged?: boolean;
    previousModelLabel?: string | null;
    timestampMs?: number;
  },
): boolean {
  if (!cp || !params.desiredModel?.currentLabel) return false;
  const resolved = resolveModelDisplayLabel(
    params.desiredModel.currentLabel,
    [],
    params.desiredModel.submenuLabel,
  );
  const nextModel = (
    formatModelDisplayLabel(resolved) || params.desiredModel.currentLabel
  )
    .replace(/\s+/g, ' ')
    .trim();
  if (!nextModel) return false;

  const msgs = cp.messages ?? [];
  let mutated = false;

  if (msgs.length > 1) {
    const editedMsg = msgs[msgs.length - 1]!;
    const keptPrefix = msgs.slice(0, -1);

    let prevAtPrefix = '';
    for (let i = keptPrefix.length - 1; i >= 0; i -= 1) {
      const m = keptPrefix[i]!;
      for (let p = m.parts.length - 1; p >= 0; p -= 1) {
        const part = m.parts[p]!;
        if (part.kind === 'model_switch' && part.toModel.trim()) {
          prevAtPrefix = part.toModel.replace(/\s+/g, ' ').trim();
          break;
        }
      }
      if (prevAtPrefix) break;
    }
    if (!prevAtPrefix) {
      prevAtPrefix = (params.previousModelLabel ?? cp.activeModelLabel ?? '')
        .replace(/\s+/g, ' ')
        .trim();
    }

    if (
      prevAtPrefix &&
      (params.modelChanged || prevAtPrefix.toLowerCase() !== nextModel.toLowerCase())
    ) {
      if (
        appendOrCoalesceModelSwitchMessage(keptPrefix, {
          fromModel: prevAtPrefix,
          toModel: nextModel,
          round: Math.max(1, editedMsg.round - 1),
          sessionId: cp.sessionId,
          timestampMs: params.timestampMs,
        })
      ) {
        cp.messages = [...keptPrefix, editedMsg];
        mutated = true;
      }
    }
  }

  if (cp.activeModelLabel !== nextModel) {
    cp.activeModelLabel = nextModel;
    mutated = true;
  }
  return mutated;
}
