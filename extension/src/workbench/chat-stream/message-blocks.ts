import { ChatMessage } from '../../storage/indexeddb';
import { createWorkbenchIcon } from '../icons';
import { el } from '../inspector';
import { renderSafeMarkdown } from '../markdown';
import { isOptimisticChatMessageId } from '../optimistic-send';
import {
  classifyCollapsedAssistantReply,
  formatActivityGroupSummary,
  isLongUserPrompt,
} from '../timeline';
import {
  createCopyActionButton,
  renderActivityGroup,
  renderActivityItemRow,
} from './activity-cards';
import { renderCollapsedDriftReply } from './drift-folding';
import { renderSubagentGroupCard } from './subagent-cards';
import {
  ChatStreamRenderContext,
  ChatStreamStore,
  formatShortTime,
  sanitizeAssistantProse,
} from './types';

export function getUserMsgExpansionBits(store: ChatStreamStore, msg: ChatMessage): string {
  if (store.expandedUserMsgs.size === 0) return '';
  const bits: string[] = [];
  for (let pIdx = 0; pIdx < msg.parts.length; pIdx += 1) {
    if (msg.parts[pIdx]!.kind === 'text') {
      const k = `${msg.id}-u-${pIdx}`;
      if (store.expandedUserMsgs.has(k)) bits.push(String(pIdx));
    }
  }
  return bits.join(',');
}

export function getActiveMsgExpansionBits(store: ChatStreamStore, msg: ChatMessage): string {
  if (msg.role === 'user') return getUserMsgExpansionBits(store, msg);
  const bits: string[] = [];
  for (let pIdx = 0; pIdx < msg.parts.length; pIdx += 1) {
    const part = msg.parts[pIdx]!;
    if (part.kind === 'text' && store.expandedDriftReplies.has(`${msg.id}-drift-${pIdx}`)) {
      bits.push(`d${pIdx}`);
    } else if (
      part.kind === 'tool_chain' &&
      store.expandedChains.has(`${msg.id}-chain-${pIdx}`)
    ) {
      bits.push(`c${pIdx}`);
    } else if (
      part.kind === 'subagent_group' &&
      store.collapsedSubagentGroups.has(`${msg.id}-sg-${pIdx}`)
    ) {
      bits.push(`sg${pIdx}`);
    }
  }
  return bits.join(',');
}

export function getSetKeysMatchingIds(
  set: ReadonlySet<string>,
  ids: readonly string[],
): string {
  if (set.size === 0 || ids.length === 0) return '';
  const matched: string[] = [];
  for (const key of set) {
    for (let i = 0; i < ids.length; i += 1) {
      if (key.includes(ids[i]!)) {
        matched.push(key);
        break;
      }
    }
  }
  return matched.length > 1 ? matched.sort().join('\u001f') : (matched[0] ?? '');
}

export function renderUserMessageBlock(
  ctx: ChatStreamRenderContext,
  msg: ChatMessage,
  extraClass?: string,
  isTurnPrompt = false,
): HTMLElement {
  const { store } = ctx;
  const isOptimisticMsg = isOptimisticChatMessageId(msg.id);
  const wrap = el(
    'div',
    `wb-msg wb-msg-user ${isOptimisticMsg ? 'is-optimistic' : ''} ${extraClass ?? ''}`.trim(),
  );
  wrap.dataset.msgId = msg.id;
  wrap.dataset.msgRound = String(msg.round);
  if (isOptimisticMsg) {
    wrap.dataset.optimisticSend = '1';
  }
  if (isTurnPrompt) {
    wrap.dataset.turnPrompt = '1';
  }
  if (msg.domMessageKey) {
    wrap.dataset.domMessageKey = msg.domMessageKey;
  }
  const plainParts: string[] = [];

  for (let pIdx = 0; pIdx < msg.parts.length; pIdx += 1) {
    const part = msg.parts[pIdx]!;
    if (part.kind === 'steering') {
      wrap.appendChild(el('div', 'wb-steer-bubble', `↳ 纠偏：${part.text}`));
    } else if (part.kind === 'text') {
      plainParts.push(part.text);
      const collapsible = isLongUserPrompt(part.text);
      const userMsgKey = `${msg.id}-u-${pIdx}`;
      const isExpanded = !collapsible || store.expandedUserMsgs.has(userMsgKey);

      const bubble = el(
        'div',
        `wb-user-bubble ${collapsible ? 'is-collapsible' : ''} ${isExpanded ? 'is-expanded' : 'is-collapsed'}`.trim(),
      );
      bubble.dataset.rawUserText = part.text;
      const content = el(
        'div',
        `wb-user-bubble-content md-body ${!isExpanded ? 'is-clamped' : ''}`.trim(),
      );
      renderSafeMarkdown(content, part.text);
      bubble.appendChild(content);

      if (collapsible) {
        const toggleBtn = el('button', 'wb-user-bubble-toggle') as HTMLButtonElement;
        toggleBtn.type = 'button';
        toggleBtn.dataset.testid = 'wb-user-msg-toggle';
        toggleBtn.setAttribute('aria-expanded', String(isExpanded));
        toggleBtn.append(
          el('span', undefined, isExpanded ? '收起' : '展开更多'),
          createWorkbenchIcon(
            'chevron-down',
            `wb-svg-icon wb-user-toggle-chevron ${isExpanded ? 'rotated' : ''}`.trim(),
          ),
        );
        toggleBtn.addEventListener('click', () => {
          if (store.expandedUserMsgs.has(userMsgKey)) store.expandedUserMsgs.delete(userMsgKey);
          else store.expandedUserMsgs.add(userMsgKey);
          ctx.render();
        });
        bubble.appendChild(toggleBtn);

        if (!isExpanded) {
          ctx.onScheduleUserBubbleOverflowCheck(content, toggleBtn, bubble);
        }
      }
      wrap.appendChild(bubble);
    }
  }

  const fullUserText = plainParts.join('\n\n').trim();
  if (fullUserText) {
    wrap.dataset.rawUserText = fullUserText;
    if (isOptimisticMsg) {
      const pendingMeta = el('div', 'wb-msg-optimistic-status', '发送中…');
      pendingMeta.dataset.testid = 'wb-optimistic-send-meta';
      wrap.appendChild(pendingMeta);
    } else {
      const actions = el('div', 'wb-msg-actions user');
      const timeText = formatShortTime(msg.timestampMs);
      if (timeText) {
        actions.appendChild(el('span', 'wb-msg-meta-time', timeText));
      }
      actions.appendChild(createCopyActionButton(() => fullUserText, '复制'));
      wrap.appendChild(actions);
    }
  }
  return wrap;
}

export function renderActiveChatMessage(
  ctx: ChatStreamRenderContext,
  msg: ChatMessage,
  isRecovered = false,
): HTMLElement | null {
  if (msg.role === 'user') {
    return renderUserMessageBlock(ctx, msg);
  }
  const { store, checkpoint: cp, subagents } = ctx;
  const wrap = el('div', 'wb-msg wb-msg-assistant wb-msg-live-step');
  const body = el('div', 'wb-assistant-body');
  let renderedCount = 0;
  let foldedCount = 0;
  for (let pIdx = 0; pIdx < msg.parts.length; pIdx += 1) {
    const part = msg.parts[pIdx]!;
    if (part.kind === 'text') {
      const sanitized = sanitizeAssistantProse(store, part.text);
      if (sanitized) {
        const collapsedInfo = classifyCollapsedAssistantReply(msg, sanitized, {
          isRecovered,
        });
        if (collapsedInfo) {
          body.appendChild(
            renderCollapsedDriftReply(
              store,
              `${msg.id}-drift-${pIdx}`,
              msg.timestampMs,
              sanitized,
              collapsedInfo,
              ctx.render,
            ),
          );
          foldedCount += 1;
        } else {
          const mdHost = el('div', 'md-body');
          renderSafeMarkdown(mdHost, sanitized);
          body.appendChild(mdHost);
        }
        renderedCount += 1;
      }
    } else if (part.kind === 'tool_chain') {
      body.appendChild(
        renderActivityGroup(store, `${msg.id}-chain-${pIdx}`, part.items, true, cp?.logs ?? [], {
          render: ctx.render,
          onInspectToolItem: ctx.onInspectToolItem,
        }),
      );
      renderedCount += 1;
    } else if (part.kind === 'subagent_group') {
      body.appendChild(
        renderSubagentGroupCard(
          store,
          `${msg.id}-sg-${pIdx}`,
          part.mode,
          part.subagentIds,
          subagents,
          {
            render: ctx.render,
            onSelectSubagentInFleet: ctx.onSelectSubagentInFleet,
          },
        ),
      );
      renderedCount += 1;
    } else if (part.kind === 'tool_card') {
      const singleInfo = formatActivityGroupSummary([part.item]);
      body.appendChild(
        renderActivityItemRow(part.item, cp?.logs ?? [], ctx.onInspectToolItem, {
          standalone: true,
          leadingVerb: singleInfo.label,
        }),
      );
      renderedCount += 1;
    } else if (part.kind === 'walkthrough') {
      const wtHost = el('div', 'md-body wb-walkthrough-prose');
      wtHost.dataset.testid = 'wb-walkthrough-card';
      renderSafeMarkdown(wtHost, part.summary);
      body.appendChild(wtHost);
      renderedCount += 1;
    }
  }
  if (renderedCount === 0) {
    return null;
  }
  if (renderedCount === foldedCount) {
    wrap.classList.add('is-drift-folded');
  }
  wrap.appendChild(body);
  return wrap;
}
