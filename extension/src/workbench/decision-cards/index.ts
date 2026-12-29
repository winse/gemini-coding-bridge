import { KeyedChildDescriptor } from '../stream-reconcile';
import {
  buildCloudConnectorCardDescriptor,
  buildFileLockCardDescriptor,
  buildSafetyApprovalCardDescriptor,
} from './approval-lock-cards';
import {
  buildOutboundConfirmCardDescriptor,
  buildPausedDecisionCardDescriptor,
  type DecisionChoice,
  executeDecisionResume,
  extractDecisionOptions,
  resolveDecisionContinueAction,
  resolveDecisionChoices,
} from './pause-outbound-cards';
import {
  createDecisionCardsStore,
  DecisionCardsControllerCallbacks,
  DecisionCardsRenderContext,
  DecisionCardsStore,
  DecisionContinueAction,
} from './types';

/**
 * Append active stream-tail inline decision card descriptors (`__card_cloud__` and `__card_decision__`)
 * preserving exact precedence:
 * 1. Cloud Connector confirmation card (`__card_cloud__`, independent)
 * 2. Consolidated Safety Approval card (`approval:...`)
 * 3. File-Lock Conflict Decision card (`lock:...`)
 * 4. Outbound Send-Confirm / Mismatch Isolation card (`outbound:...`)
 * 5. Paused / AI Question / Drift / Refusal / Timeout / Failover card (`paused:...`)
 */
export function appendStreamDecisionCardDescriptors(
  streamDescriptors: KeyedChildDescriptor[],
  ctx: DecisionCardsRenderContext,
): void {
  const cloudCard = buildCloudConnectorCardDescriptor(ctx);
  if (cloudCard) {
    streamDescriptors.push(cloudCard);
  }

  const decisionCard =
    buildSafetyApprovalCardDescriptor(ctx) ??
    buildFileLockCardDescriptor(ctx) ??
    buildOutboundConfirmCardDescriptor(ctx) ??
    buildPausedDecisionCardDescriptor(ctx);
  if (decisionCard) {
    streamDescriptors.push(decisionCard);
  }
}

export {
  buildCloudConnectorCardDescriptor,
  buildFileLockCardDescriptor,
  buildOutboundConfirmCardDescriptor,
  buildPausedDecisionCardDescriptor,
  buildSafetyApprovalCardDescriptor,
  createDecisionCardsStore,
  type DecisionCardsControllerCallbacks,
  type DecisionCardsRenderContext,
  type DecisionCardsStore,
  type DecisionChoice,
  type DecisionContinueAction,
  executeDecisionResume,
  extractDecisionOptions,
  resolveDecisionContinueAction,
  resolveDecisionChoices,
};
