import { getPlatformDescriptor, listPlatformDescriptors } from '../../platform/registry';
import { ChatMessage, SubagentSummaryRecord } from '../../storage/indexeddb';
import { el } from '../inspector';
import { buildOptimisticChatMessage } from '../optimistic-send';
import {
  hashChatMessage,
  hashStringFast,
  KeyedChildDescriptor,
  KeyedNodeEntry,
  reconcileKeyedChildren,
} from '../stream-reconcile';
import { groupChatTimelineSegments } from '../timeline';
import { buildCompletedTurnDescriptor } from './completed-turn';
import { extractPureFoldedReply, renderCollapsedDriftReplyGroup } from './drift-folding';
import { appendLiveStreamingTailDescriptor } from './live-streaming';
import {
  getActiveMsgExpansionBits,
  getUserMsgExpansionBits,
  renderActiveChatMessage,
  renderUserMessageBlock,
} from './message-blocks';
import { ChatStreamRenderContext, CollapsedDriftFoldEntry } from './types';

const EMPTY_HERO_QUICK_PROMPTS = [
  '并行检索鉴权、路由与数据库模块的核心调用链并输出架构小结',
  '后台启动全量测试，同时定位并修复最近改动引发的边界异常',
  '审查最近修改的代码，检查潜在并发竞争或资源泄漏隐患',
  '在独立 Worktree 中为工具函数补充单元测试并验证通过',
] as const;

export function appendChatTimelineDescriptors(
  streamDescriptors: KeyedChildDescriptor[],
  ctx: ChatStreamRenderContext,
): void {
  const { store, streamInner, checkpoint: cp, subagents, currentPlatform, optimisticSends } = ctx;
  const seenStreamKeys = new Map<string, number>();
  const uniqueKey = (base: string, seen: Map<string, number> = seenStreamKeys): string => {
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    return count === 0 ? base : `${base}#${count}`;
  };

  const subagentsById = new Map<string, SubagentSummaryRecord>(
    subagents.map((s) => [s.subagentId, s]),
  );
  const messages = cp?.messages ?? [];
  const nextOptimisticRound = Math.max(1, (cp?.round ?? 0) + 1);
  const optimisticStreamMessages: ChatMessage[] = optimisticSends
    .filter((item) => item.kind !== 'followup' && !item.opensNewTab)
    .map((item) => buildOptimisticChatMessage(item, nextOptimisticRound));
  const effectiveMessages =
    optimisticStreamMessages.length > 0 ? [...messages, ...optimisticStreamMessages] : messages;
  const optimisticPrimaryEntry =
    optimisticSends.find((item) => item.kind === 'message') ?? null;

  if (
    effectiveMessages.length === 0 &&
    !optimisticPrimaryEntry &&
    !cp?.streamingText &&
    !cp?.streamingThought &&
    !cp?.streamingInFence
  ) {
    streamInner.dataset.promptTurnTotal = '0';
    streamDescriptors.push({
      key: '__empty_hero__',
      sig: 'empty-hero-v1',
      build: () => {
        const hero = el('div', 'wb-empty-hero');
        const heroDesc = getPlatformDescriptor(currentPlatform);
        const allPlatforms = listPlatformDescriptors();
        const heroSubtitle =
          allPlatforms.length > 1
            ? `支持 ${allPlatforms.map((d) => d.displayName).join(' ⇄ ')} ${allPlatforms.length === 2 ? '双' : '多'}平台热备接力、终端长日志语义降噪与 RTK 压缩、以及协议漂移自动自愈；在这里专注干净对话、统一审批与 Worktree 变更合入。`
            : `当前已接入 ${heroDesc.displayName}，支持本地代码检索编辑、终端长日志语义降噪与 RTK 压缩、以及协议漂移自动自愈；在这里专注干净对话、统一审批与 Worktree 变更合入。`;
        hero.append(
          el('h2', undefined, '以工作台为主界面的多代理并行编程闭环'),
          el('p', undefined, heroSubtitle),
        );
        const quickGrid = el('div', 'wb-quick-prompts');
        for (const sample of EMPTY_HERO_QUICK_PROMPTS) {
          const chip = el('button', 'wb-prompt-chip', sample);
          chip.type = 'button';
          chip.addEventListener('click', () => {
            ctx.onSelectQuickPrompt(sample);
          });
          quickGrid.appendChild(chip);
        }
        hero.appendChild(quickGrid);
        return hero;
      },
    });
  } else {
    const msgPlatformShort = getPlatformDescriptor(cp?.platform ?? currentPlatform).shortLabel;
    const isRunInFlight =
      Boolean(cp) &&
      (['WAIT_AI', 'PARSE', 'EXECUTE', 'WAIT_SUBAGENTS', 'WAIT_JOBS'].includes(cp!.state) ||
        ctx.isAutoSending ||
        cp!.state === 'COMPLETED');
    const renderOneActive = (msg: ChatMessage, isRecovered = false) =>
      renderActiveChatMessage(ctx, msg, isRecovered);

    const segments = groupChatTimelineSegments(effectiveMessages);
    let promptTurnTotal = 0;
    for (let i = 0; i < segments.length; i += 1) {
      if (segments[i]!.userMessage) promptTurnTotal += 1;
    }
    streamInner.dataset.promptTurnTotal = String(promptTurnTotal);
    let promptTurnCursor = 0;
    for (let sIdx = 0; sIdx < segments.length; sIdx += 1) {
      const seg = segments[sIdx]!;
      const segPromptTurnIndex = seg.userMessage ? (promptTurnCursor += 1) : 0;
      const isLastSegment = sIdx === segments.length - 1;
      const turnKey = uniqueKey(`turn:${seg.key}`);

      if (seg.completed) {
        streamDescriptors.push(
          buildCompletedTurnDescriptor({
            turnKey,
            seg,
            segPromptTurnIndex,
            isLastSegment,
            isRunInFlight,
            msgPlatformShort,
            subagentsById,
            ctx,
          }),
        );
      } else {
        const activeChildDescriptors: KeyedChildDescriptor[] = [];
        const seenActiveKeys = new Map<string, number>();

        if (seg.userMessage) {
          const uMsg = seg.userMessage;
          activeChildDescriptors.push({
            key: uniqueKey(`user:${uMsg.id}`, seenActiveKeys),
            sig: `${hashChatMessage(uMsg)}:${getUserMsgExpansionBits(store, uMsg)}`,
            build: () => renderUserMessageBlock(ctx, uMsg, undefined, true),
          });
        }

        const activeCombined = [...seg.finalMessages, ...seg.trailingMessages];
        let pendingFolded: CollapsedDriftFoldEntry[] = [];
        const flushFoldedDescriptor = () => {
          if (pendingFolded.length === 0) return;
          const entries = pendingFolded;
          pendingFolded = [];
          const first = entries[0]!;
          const groupExpandKey =
            entries.length === 1 ? first.foldKey : `group:${first.foldKey}:${entries.length}`;
          const foldSig = hashStringFast(
            [
              String(entries.length),
              store.expandedDriftReplies.has(groupExpandKey) ? '1' : '0',
              ...entries.map(
                (e) =>
                  `${e.foldKey}:${e.round}:${e.timestampMs}:${e.info.category}:${e.info.tone}:${hashStringFast(e.sanitizedText)}`,
              ),
            ].join('\u001e'),
          );
          activeChildDescriptors.push({
            key: uniqueKey(`drift:${first.foldKey}`, seenActiveKeys),
            sig: foldSig,
            build: () => {
              const wrap = el('div', 'wb-msg wb-msg-assistant wb-msg-live-step is-drift-folded');
              const body = el('div', 'wb-assistant-body');
              body.appendChild(renderCollapsedDriftReplyGroup(store, entries, ctx.render));
              wrap.appendChild(body);
              return wrap;
            },
          });
        };

        for (let idx = 0; idx < activeCombined.length; idx += 1) {
          const msg = activeCombined[idx]!;
          const recovered = idx < activeCombined.length - 1 || (isLastSegment && isRunInFlight);
          const folded = extractPureFoldedReply(store, msg, recovered);
          if (folded) {
            pendingFolded.push(folded);
            continue;
          }
          flushFoldedDescriptor();
          const msgSig = `${hashChatMessage(msg, subagentsById)}:${recovered ? '1' : '0'}:${getActiveMsgExpansionBits(store, msg)}`;
          activeChildDescriptors.push({
            key: uniqueKey(`msg:${msg.id}`, seenActiveKeys),
            sig: msgSig,
            build: () => renderOneActive(msg, recovered),
          });
        }
        flushFoldedDescriptor();

        streamDescriptors.push({
          key: turnKey,
          sig: `active:${seg.key}`,
          build: () => {
            const turnEl = el('section', 'wb-turn wb-turn-active');
            turnEl.dataset.testid = 'wb-turn';
            turnEl.dataset.turnKey = seg.key;
            if (segPromptTurnIndex > 0) {
              turnEl.dataset.promptTurnIndex = String(segPromptTurnIndex);
            }
            return turnEl;
          },
          patchInPlace: (entry) => {
            if (segPromptTurnIndex > 0) {
              entry.el.dataset.promptTurnIndex = String(segPromptTurnIndex);
            } else {
              delete entry.el.dataset.promptTurnIndex;
            }
            if (!entry.childCache) entry.childCache = new Map<string, KeyedNodeEntry>();
            return reconcileKeyedChildren(entry.el, activeChildDescriptors, entry.childCache);
          },
        });
      }
    }
  }

  appendLiveStreamingTailDescriptor(streamDescriptors, ctx, optimisticPrimaryEntry);
}
