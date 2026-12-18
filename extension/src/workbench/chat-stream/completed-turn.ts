import { ChatMessage, SubagentSummaryRecord } from '../../storage/indexeddb';
import { createWorkbenchIcon } from '../icons';
import { el } from '../inspector';
import { renderSafeMarkdown } from '../markdown';
import { hashChatMessage, hashStringFast, KeyedChildDescriptor } from '../stream-reconcile';
import {
  buildProcessNarrativeUnits,
  ChatTimelineSegment,
  classifyCollapsedAssistantReply,
  extractTurnArtifactLinks,
  formatActivityGroupSummary,
  formatWorkedToggleLabel,
  getTurnWalkthroughMeta,
  isCompactReceiptText,
} from '../timeline';
import {
  createCopyActionButton,
  createShareActionButton,
  renderActivityGroup,
  renderActivityItemRow,
  renderArtifactFooter,
} from './activity-cards';
import {
  appendActiveMessagesCoalesced,
  renderCollapsedDriftReply,
  renderCollapsedDriftReplyGroup,
} from './drift-folding';
import {
  getSetKeysMatchingIds,
  getUserMsgExpansionBits,
  renderActiveChatMessage,
  renderUserMessageBlock,
} from './message-blocks';
import { renderSubagentInlineRow } from './subagent-cards';
import {
  ChatStreamRenderContext,
  CollapsedDriftFoldEntry,
  formatShortTime,
  sanitizeAssistantProse,
} from './types';

export function buildCompletedTurnDescriptor(params: {
  turnKey: string;
  seg: ChatTimelineSegment;
  segPromptTurnIndex: number;
  isLastSegment: boolean;
  isRunInFlight: boolean;
  msgPlatformShort: string;
  subagentsById: ReadonlyMap<string, SubagentSummaryRecord>;
  ctx: ChatStreamRenderContext;
}): KeyedChildDescriptor {
  const {
    turnKey,
    seg,
    segPromptTurnIndex,
    isLastSegment,
    isRunInFlight,
    msgPlatformShort,
    subagentsById,
    ctx,
  } = params;
  const { store, checkpoint: cp, subagents } = ctx;
  const sanitize = (raw: string) => sanitizeAssistantProse(store, raw);
  const activityCallbacks = {
    render: ctx.render,
    onInspectToolItem: ctx.onInspectToolItem,
  };
  const subagentCallbacks = {
    render: ctx.render,
    onSelectSubagentInFleet: ctx.onSelectSubagentInFleet,
  };
  const renderOneActive = (msg: ChatMessage, isRecovered = false) =>
    renderActiveChatMessage(ctx, msg, isRecovered);

  const isProcExpanded = store.expandedProcessGroups.has(seg.key);
  const turnMsgIds: string[] = [];
  if (seg.userMessage) turnMsgIds.push(seg.userMessage.id);
  if (isProcExpanded) {
    for (const m of seg.intermediateMessages) turnMsgIds.push(m.id);
  }
  for (const m of seg.finalMessages) turnMsgIds.push(m.id);
  for (const m of seg.trailingMessages) turnMsgIds.push(m.id);

  const completedSigParts: string[] = [
    'done',
    seg.key,
    String(segPromptTurnIndex),
    msgPlatformShort,
    isLastSegment && isRunInFlight ? '1' : '0',
    seg.userMessage
      ? `${hashChatMessage(seg.userMessage)}:${getUserMsgExpansionBits(store, seg.userMessage)}`
      : '',
    String(seg.intermediateMessages.length),
    `${seg.summary.roundCount}:${seg.summary.readToolCount}:${seg.summary.editToolCount}:${seg.summary.cmdToolCount}:${seg.summary.otherToolCount}:${seg.summary.subagentCount}:${seg.summary.steeringCount}:${seg.summary.elapsedMs ?? ''}`,
    isProcExpanded ? '1' : '0',
  ];
  if (isProcExpanded) {
    for (const m of seg.intermediateMessages) {
      completedSigParts.push(hashChatMessage(m, subagentsById));
    }
  }
  for (const m of seg.finalMessages) {
    completedSigParts.push(hashChatMessage(m, subagentsById));
  }
  for (const m of seg.trailingMessages) {
    completedSigParts.push(hashChatMessage(m, subagentsById));
  }
  completedSigParts.push(
    getSetKeysMatchingIds(store.expandedChains, turnMsgIds),
    getSetKeysMatchingIds(store.expandedDriftReplies, turnMsgIds),
    getSetKeysMatchingIds(store.expandedSubagentInline, turnMsgIds),
    getSetKeysMatchingIds(store.collapsedSubagentGroups, turnMsgIds),
    getSetKeysMatchingIds(store.expandedUserMsgs, turnMsgIds),
  );
  const completedTurnSig = hashStringFast(completedSigParts.join('\u001e'));

  return {
    key: turnKey,
    sig: completedTurnSig,
    build: () => {
      const turnEl = el('section', 'wb-turn wb-turn-completed');
      turnEl.dataset.testid = 'wb-turn';
      turnEl.dataset.turnKey = seg.key;
      if (segPromptTurnIndex > 0) {
        turnEl.dataset.promptTurnIndex = String(segPromptTurnIndex);
      }

      if (seg.userMessage) {
        turnEl.appendChild(renderUserMessageBlock(ctx, seg.userMessage, undefined, true));
      }

      if (seg.intermediateMessages.length > 0) {
        const procBox = el('div', `wb-process-group ${isProcExpanded ? 'expanded' : ''}`.trim());
        procBox.dataset.testid = 'wb-process-group';

        const worked = formatWorkedToggleLabel(seg.summary);
        const toggle = el('button', 'wb-process-toggle');
        toggle.type = 'button';
        toggle.dataset.testid = 'wb-process-toggle';
        toggle.setAttribute('aria-expanded', String(isProcExpanded));
        toggle.title = worked.tooltip;
        toggle.setAttribute('aria-label', worked.tooltip);

        toggle.append(
          el('span', 'wb-process-primary', worked.primary),
          createWorkbenchIcon('chevron-right', 'wb-svg-icon wb-process-chevron'),
        );
        if (worked.hoverMeta) {
          toggle.appendChild(el('span', 'wb-process-hover-meta', worked.hoverMeta));
        }
        toggle.addEventListener('click', () => {
          if (store.expandedProcessGroups.has(seg.key)) {
            store.expandedProcessGroups.delete(seg.key);
          } else {
            store.expandedProcessGroups.add(seg.key);
          }
          ctx.render();
        });
        procBox.appendChild(toggle);

        if (isProcExpanded) {
          const stepsWrap = el('div', 'wb-process-steps');
          stepsWrap.dataset.testid = 'wb-process-steps';
          const units = buildProcessNarrativeUnits(seg.intermediateMessages, sanitize);
          let pendingUnitFolds: CollapsedDriftFoldEntry[] = [];
          const flushUnitFolds = () => {
            if (pendingUnitFolds.length === 0) return;
            stepsWrap.appendChild(
              renderCollapsedDriftReplyGroup(store, pendingUnitFolds, ctx.render),
            );
            pendingUnitFolds = [];
          };
          for (const unit of units) {
            if (unit.kind === 'collapsed_reply') {
              pendingUnitFolds.push({
                foldKey: unit.key,
                round: unit.round,
                timestampMs: unit.timestampMs,
                sanitizedText: unit.text,
                info: unit.info,
              });
              continue;
            }
            flushUnitFolds();
            if (unit.kind === 'commentary') {
              const commentEl = el('div', 'wb-narrative-commentary md-body');
              const unitTime = formatShortTime(unit.timestampMs);
              commentEl.title = unitTime
                ? `第 ${unit.round} 轮 · ${unitTime}`
                : `第 ${unit.round} 轮`;
              renderSafeMarkdown(commentEl, unit.text);
              stepsWrap.appendChild(commentEl);
            } else if (unit.kind === 'activity_group') {
              stepsWrap.appendChild(
                renderActivityGroup(
                  store,
                  unit.key,
                  unit.items,
                  unit.hasReadChain,
                  cp?.logs ?? [],
                  activityCallbacks,
                ),
              );
            } else if (unit.kind === 'subagent_summary') {
              stepsWrap.appendChild(
                renderSubagentInlineRow(
                  store,
                  unit.key,
                  unit.subagentIds,
                  subagents,
                  subagentCallbacks,
                ),
              );
            } else if (unit.kind === 'steering') {
              const steerWrap = el('div', 'wb-msg wb-msg-user');
              steerWrap.appendChild(el('div', 'wb-steer-bubble', `↳ 纠偏：${unit.text}`));
              stepsWrap.appendChild(steerWrap);
            }
          }
          flushUnitFolds();
          procBox.appendChild(stepsWrap);
        }
        turnEl.appendChild(procBox);
      }

      const finalWrap = el('div', 'wb-msg wb-msg-assistant wb-msg-final');
      const finalBody = el('div', 'wb-assistant-body');
      const hasPromotedReport = seg.finalMessages.length > 1;
      const copyChunks: string[] = [];
      let renderedProseCount = 0;

      for (let fIdx = 0; fIdx < seg.finalMessages.length; fIdx += 1) {
        const finalMsg = seg.finalMessages[fIdx]!;
        const isDoneReceiptAfterReport =
          hasPromotedReport && fIdx === seg.finalMessages.length - 1;

        for (let pIdx = 0; pIdx < finalMsg.parts.length; pIdx += 1) {
          const part = finalMsg.parts[pIdx]!;
          if (part.kind === 'text') {
            const sanitized = sanitize(part.text);
            if (sanitized && !(isDoneReceiptAfterReport && isCompactReceiptText(sanitized))) {
              const collapsedInfo = classifyCollapsedAssistantReply(finalMsg, sanitized, {
                isRecovered: fIdx < seg.finalMessages.length - 1,
              });
              if (collapsedInfo) {
                finalBody.appendChild(
                  renderCollapsedDriftReply(
                    store,
                    `${finalMsg.id}-drift-${pIdx}`,
                    finalMsg.timestampMs,
                    sanitized,
                    collapsedInfo,
                    ctx.render,
                  ),
                );
              } else {
                const mdHost = el('div', 'md-body');
                renderSafeMarkdown(mdHost, sanitized);
                finalBody.appendChild(mdHost);
                copyChunks.push(sanitized);
                renderedProseCount += 1;
              }
            }
          } else if (part.kind === 'tool_chain') {
            finalBody.appendChild(
              renderActivityGroup(
                store,
                `${finalMsg.id}-chain-${pIdx}`,
                part.items,
                true,
                cp?.logs ?? [],
                activityCallbacks,
              ),
            );
          } else if (part.kind === 'tool_card') {
            const singleInfo = formatActivityGroupSummary([part.item]);
            finalBody.appendChild(
              renderActivityItemRow(part.item, cp?.logs ?? [], ctx.onInspectToolItem, {
                standalone: true,
                leadingVerb: singleInfo.label,
              }),
            );
          } else if (part.kind === 'subagent_group') {
            finalBody.appendChild(
              renderSubagentInlineRow(
                store,
                `${finalMsg.id}-sg-${pIdx}`,
                part.subagentIds,
                subagents,
                subagentCallbacks,
              ),
            );
          }
        }
      }

      const wtMeta = getTurnWalkthroughMeta(seg.finalMessages);
      if (renderedProseCount === 0 && wtMeta?.summary.trim()) {
        const wtProse = el('div', 'md-body wb-walkthrough-prose');
        wtProse.dataset.testid = 'wb-walkthrough-card';
        renderSafeMarkdown(wtProse, wtMeta.summary.trim());
        finalBody.appendChild(wtProse);
        copyChunks.push(wtMeta.summary.trim());
      }

      const artifacts = extractTurnArtifactLinks(seg);
      const artifactBar = renderArtifactFooter(
        artifacts,
        wtMeta?.testStatus,
        ctx.onOpenDiffInspector,
      );
      if (artifactBar) {
        finalBody.appendChild(artifactBar);
      }

      finalWrap.appendChild(finalBody);

      const fullReplyText = copyChunks.join('\n\n').trim();
      const lastFinalMsg = seg.finalMessages[seg.finalMessages.length - 1];
      if (fullReplyText || lastFinalMsg) {
        const actions = el('div', 'wb-msg-actions assistant');
        if (fullReplyText) {
          const copyBtn = createCopyActionButton(() => fullReplyText, '复制');
          copyBtn.dataset.testid = 'wb-copy-reply-btn';
          actions.appendChild(copyBtn);
        }
        actions.appendChild(createShareActionButton(turnEl, msgPlatformShort, ctx.onShareTurn));
        const metaBits: string[] = [];
        if (lastFinalMsg) {
          const tStr = formatShortTime(lastFinalMsg.timestampMs);
          if (tStr) metaBits.push(tStr);
        }
        metaBits.push(msgPlatformShort);
        if (seg.intermediateMessages.length > 0 && seg.summary.roundCount > 0) {
          metaBits.push(`共 ${seg.summary.roundCount + 1} 轮`);
        }
        if (metaBits.length > 0) {
          actions.appendChild(el('span', 'wb-msg-meta-time', metaBits.join(' · ')));
        }
        finalWrap.appendChild(actions);
      }

      if (finalBody.childNodes.length > 0) {
        turnEl.appendChild(finalWrap);
      }

      appendActiveMessagesCoalesced(
        store,
        turnEl,
        seg.trailingMessages,
        (tIdx) => tIdx < seg.trailingMessages.length - 1 || (isLastSegment && isRunInFlight),
        renderOneActive,
        ctx.render,
      );
      return turnEl;
    },
  };
}
