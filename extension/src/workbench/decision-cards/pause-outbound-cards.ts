import {
  getPlatformDescriptor,
  listPlatformDescriptors,
} from '../../platform/registry';
import { isRefusalPauseReason } from '../../protocol/prompt';
import { WebModelPlatform } from '../../storage/preferences';
import { el } from '../inspector';
import { hashStringFast, KeyedChildDescriptor } from '../stream-reconcile';
import {
  DecisionCardsRenderContext,
  DecisionContinueAction,
} from './types';

/**
 * 「需要决策」状态下，根据 AI 提问内容推断最后一个按钮的文案与实际发送内容。
 * 普通暂停保持原有「发送「继续」」。
 */
export function resolveDecisionContinueAction(question: string): DecisionContinueAction {
  const q = question.replace(/\s+/g, ' ');
  const hasChoices =
    /选项\s*[A-Da-d1-4]|方案\s*[A-Da-d一二三四1-4]|二选一|多选一|\bA\s*[\/、]\s*B\b|\(\s*[A-C]\s*\)/.test(q);
  if (hasChoices) {
    return {
      label: '按推荐方案继续',
      message: '请按你推荐的方案继续推进，无需再次确认。',
      tip: '采纳 AI 推荐的方案，直接发送确认让模型继续推进（如需指定其他选项，请在输入框手动回复）',
    };
  }
  const isPlanConfirm =
    /(方案|计划|修正|修复|设计|思路|步骤|改动)/.test(q) &&
    /(确认|是否|符合预期|同意|可以吗|行吗|开始|动手|实现|改代码|编码|落地)/.test(q);
  if (isPlanConfirm) {
    return {
      label: '按方案实现',
      message: '确认，请按上述方案开始实现。',
      tip: '确认 AI 提出的方案符合预期，发送确认让模型按该方案开始实现（如需调整，请在输入框手动回复）',
    };
  }
  if (/(是否|可以吗|行吗|同意|确认|需要我)/.test(q)) {
    return {
      label: '确认并继续',
      message: '确认，请继续。',
      tip: '同意 AI 的提议，发送确认让模型继续推进任务',
    };
  }
  return {
    label: '按建议继续',
    message: '请按你的建议继续推进。',
    tip: '采纳 AI 的建议，发送确认让模型继续推进任务',
  };
}

export interface DecisionChoice {
  label: string;
  recommended: boolean;
}

const DECISION_OPTION_MARKER =
  '(?:[①②③④⑤⑥⑦⑧⑨⑩]|\\d{1,2}[.)、．）]|[A-Da-d][.)、．）]|方案\\s*[A-Da-d1-4][：:])';

/**
 * Extract explicit numbered / lettered alternatives from a plain-text ask.
 * Deliberately requires at least two alternatives so ordinary prose is left
 * on the existing single-action path.
 */
export function extractDecisionOptions(question: string): string[] {
  const text = question.replace(/\r/g, '').trim();
  if (!text) return [];
  const optionRe = new RegExp(
    `(?:^|[\\s。；;：:])\\s*${DECISION_OPTION_MARKER}\\s*([\\s\\S]*?)(?=(?:[\\s。；;：:])${DECISION_OPTION_MARKER}\\s*|$)`,
    'gi',
  );
  const values: string[] = [];
  for (const match of text.matchAll(optionRe)) {
    const value = (match[1] ?? '')
      .replace(/^[\s:：、.)）-]+/, '')
      .replace(/[\s]+/g, ' ')
      .trim()
      .replace(/[。；;]+$/, '')
      .trim();
    if (value.length >= 2 && !values.includes(value)) values.push(value);
    if (values.length >= 4) break;
  }
  return values.length >= 2 ? values : [];
}

/** Structured ask options take precedence. The protocol guarantees the first is recommended. */
export function resolveDecisionChoices(
  question: string,
  structuredOptions?: readonly string[] | null,
): DecisionChoice[] {
  const normalized = (structuredOptions ?? [])
    .filter((option): option is string => typeof option === 'string')
    .map((option) => option.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .slice(0, 4);
  const labels = normalized.length >= 2 ? normalized : extractDecisionOptions(question);
  const markedRecommended = labels.findIndex((label) =>
    /推荐|首选|recommended|preferred/i.test(label),
  );
  const orderedLabels =
    markedRecommended > 0
      ? [
          labels[markedRecommended]!,
          ...labels.slice(0, markedRecommended),
          ...labels.slice(markedRecommended + 1),
        ]
      : labels;
  return orderedLabels.map((label, index) => ({ label, recommended: index === 0 }));
}

export async function executeDecisionResume(
  ctx: Pick<
    DecisionCardsRenderContext,
    'store' | 'controller' | 'getState' | 'render' | 'showToast'
  >,
  wasMismatch: boolean,
): Promise<void> {
  if (ctx.store.resumeInFlight) return;
  ctx.store.resumeInFlight = true;
  ctx.render();
  try {
    await ctx.controller.resume();
    const latestCp = ctx.getState()?.checkpoint;
    if (latestCp?.state === 'PAUSED') {
      ctx.showToast(latestCp.pauseReason ?? '任务仍处于暂停状态，请先切回原绑定会话或新建会话。');
    } else if (wasMismatch) {
      ctx.showToast('已切回原绑定会话并恢复任务。');
    } else {
      ctx.showToast('已恢复监听当前会话。');
    }
  } catch (err) {
    ctx.showToast(`继续监听失败：${err instanceof Error ? err.message : String(err)}`);
  } finally {
    ctx.store.resumeInFlight = false;
    ctx.render();
  }
}

export function buildOutboundConfirmCardDescriptor(
  ctx: DecisionCardsRenderContext,
): KeyedChildDescriptor | null {
  const cp = ctx.checkpoint;
  if (
    !cp?.pendingOutboundText ||
    !(
      cp.state === 'PAUSED' ||
      (cp.state === 'SEND_RESULT' && (ctx.isBoundConversationMismatch || !ctx.isAutoSending))
    )
  ) {
    return null;
  }

  const { store, state, controller } = ctx;
  const outboundSig = hashStringFast(
    JSON.stringify({
      platform: cp.platform,
      isBoundConversationMismatch: ctx.isBoundConversationMismatch,
      boundConvKey: ctx.boundConvKey,
      activeConvKey: ctx.activeConvKey,
      viewingSubagentId: ctx.viewingSubagent?.subagentId ?? null,
      pauseReason: cp.pauseReason ?? null,
      currentActivity: cp.currentActivity ?? null,
      resumeInFlight: store.resumeInFlight,
      autoSend: Boolean(state?.preferences.autoSend),
      hasDraft: Boolean(state?.activeTabGemini?.hasDraft),
      hasReset: Boolean(controller.resetSession),
    }),
  );

  return {
    key: '__card_decision__',
    sig: `outbound:${outboundSig}`,
    build: () => {
      const card = el('div', 'wb-decision-card');
      card.dataset.testid = 'wb-inline-confirm-send';
      const targetName = getPlatformDescriptor(cp.platform ?? ctx.currentPlatform).shortLabel;
      if (ctx.isBoundConversationMismatch && ctx.boundConvKey) {
        const boundShort = ctx.formatConvShort(ctx.boundConvKey);
        card.append(
          el(
            'strong',
            undefined,
            ctx.viewingSubagent
              ? `当前为子代理 @${ctx.viewingSubagent.subagentId} 会话 · 主任务待发结果已隔离`
              : `当前不在绑定会话 · 待发送结果已暂存`,
          ),
          el(
            'div',
            'wb-muted',
            cp.pauseReason ??
              `为防止串话，本轮结果不会发送到当前页面 (${ctx.activeConvKey})。请先切回原绑定会话 (${ctx.boundConvKey})。`,
          ),
        );
        const btns = el('div', 'wb-composer-left');
        btns.style.flexWrap = 'wrap';
        const returnBtn = el(
          'button',
          'wb-btn wb-btn-attention',
          store.resumeInFlight ? '正在切回原会话...' : `切回原会话 (${boundShort}) 并继续 →`,
        );
        returnBtn.type = 'button';
        returnBtn.disabled = store.resumeInFlight;
        returnBtn.dataset.testid = 'wb-btn-resume';
        returnBtn.addEventListener('click', () => void executeDecisionResume(ctx, true));
        btns.appendChild(returnBtn);
        if (controller.resetSession) {
          const resetBtn = el('button', 'wb-btn', '在此会话新建任务');
          resetBtn.type = 'button';
          resetBtn.dataset.testid = 'wb-btn-reset-to-current';
          resetBtn.addEventListener('click', () => {
            void controller
              .resetSession!()
              .then(() => ctx.showToast('已清空旧任务，可在当前会话发起新任务。'))
              .catch((err) => ctx.showToast(err instanceof Error ? err.message : String(err)));
          });
          btns.appendChild(resetBtn);
        }
        const stopBtn = el('button', 'wb-btn wb-btn-danger', '停止任务');
        stopBtn.type = 'button';
        stopBtn.addEventListener('click', () => {
          void controller
            .stop()
            .catch((err) => ctx.showToast(err instanceof Error ? err.message : String(err)));
        });
        btns.appendChild(stopBtn);
        card.appendChild(btns);
      } else {
        card.append(
          el('strong', undefined, `需要你确认 · 待发送下一轮至 ${targetName}`),
          el(
            'div',
            'wb-muted',
            cp.currentActivity ?? cp.pauseReason ?? '本地工具已完成，等待确认发送。',
          ),
        );
        const btns = el('div', 'wb-composer-left');
        btns.style.flexWrap = 'wrap';
        const hasPageDraft = Boolean(
          state?.activeTabGemini?.hasDraft ||
            /USER_REJECTED|unsent user draft|未发送草稿/i.test(
              cp.pauseReason ?? cp.currentActivity ?? '',
            ),
        );
        const sendBtn = el('button', 'wb-btn wb-btn-attention', `确认发送到 ${targetName} →`);
        sendBtn.type = 'button';
        sendBtn.dataset.testid = 'wb-btn-confirm-send';
        if (hasPageDraft) {
          sendBtn.title = `点击将清空 ${targetName} 输入框中的现有内容并发送本轮消息`;
        }
        sendBtn.addEventListener('click', () => {
          void controller
            .confirmSend()
            .catch((err) => ctx.showToast(err instanceof Error ? err.message : String(err)));
        });
        btns.appendChild(sendBtn);
        if (!state?.preferences.autoSend) {
          const sendAutoBtn = el('button', 'wb-btn wb-btn-primary', '发送并开启自动续轮 →');
          sendAutoBtn.type = 'button';
          sendAutoBtn.dataset.testid = 'wb-btn-confirm-send-auto';
          sendAutoBtn.addEventListener('click', () => {
            void controller
              .confirmSend({ enableAutoSend: true })
              .catch((err) => ctx.showToast(err instanceof Error ? err.message : String(err)));
          });
          btns.appendChild(sendAutoBtn);
        }
        const stopBtn = el('button', 'wb-btn wb-btn-danger', '停止任务');
        stopBtn.type = 'button';
        stopBtn.addEventListener('click', () => {
          void controller
            .stop()
            .catch((err) => ctx.showToast(err instanceof Error ? err.message : String(err)));
        });
        btns.appendChild(stopBtn);
        card.appendChild(btns);
      }
      return card;
    },
  };
}

export function buildPausedDecisionCardDescriptor(
  ctx: DecisionCardsRenderContext,
): KeyedChildDescriptor | null {
  const cp = ctx.checkpoint;
  if (cp?.state !== 'PAUSED') {
    return null;
  }

  const { store, state, controller } = ctx;
  const pausedSig = hashStringFast(
    JSON.stringify({
      round: cp.round,
      platform: cp.platform ?? ctx.currentPlatform,
      aiQuestion: cp.aiQuestion ?? null,
      aiQuestionOptions: cp.aiQuestionOptions ?? null,
      pauseReason: cp.pauseReason ?? null,
      driftPaused: Boolean(cp.driftPaused),
      refusalPaused: Boolean(cp.refusalPaused),
      consecutiveCapabilityRefusals: cp.consecutiveCapabilityRefusals ?? 0,
      timeoutPaused: Boolean(cp.timeoutPaused),
      platformBlockedPaused: Boolean(cp.platformBlockedPaused),
      platformBlockKind: cp.platformBlockKind ?? null,
      aiTimeoutRetryCount: cp.aiTimeoutRetryCount ?? 0,
      aiTimeoutMaxRetries: cp.aiTimeoutMaxRetries ?? 6,
      hasUnsentDraft: Boolean(state?.activeTabGemini?.hasUnsentCurrentRoundDraft),
      isBoundConversationMismatch: ctx.isBoundConversationMismatch,
      boundConvKey: ctx.boundConvKey,
      viewingSubagentId: ctx.viewingSubagent?.subagentId ?? null,
      resumeInFlight: store.resumeInFlight,
      protocolResetInFlight: store.protocolResetInFlight,
      simpleContinueInFlight: store.simpleContinueInFlight,
      hasReset: Boolean(controller.resetSession),
      hasProtocolReminder: Boolean(controller.sendProtocolReminder),
      hasFailover: Boolean(controller.failoverPlatform),
    }),
  );

  return {
    key: '__card_decision__',
    sig: `paused:${pausedSig}`,
    build: () => {
      const card = el('div', 'wb-decision-card');
      card.dataset.testid = 'wb-inline-paused';
      const timeoutRetryCount = cp.aiTimeoutRetryCount ?? 0;
      const timeoutRetryMax = cp.aiTimeoutMaxRetries ?? 6;
      const hasUnsentDraftForRound = Boolean(
        !ctx.isBoundConversationMismatch && state?.activeTabGemini?.hasUnsentCurrentRoundDraft,
      );
      const isRefusalPaused = Boolean(
        !cp.aiQuestion &&
          !ctx.isBoundConversationMismatch &&
          !cp.platformBlockedPaused &&
          !cp.timeoutPaused &&
          (cp.refusalPaused || isRefusalPauseReason(cp.pauseReason)),
      );
      const refusalStreak = cp.consecutiveCapabilityRefusals ?? 0;
      const isPlainTextMissingToolPause = Boolean(
        !cp.driftPaused &&
          !isRefusalPaused &&
          !cp.aiQuestion &&
          !cp.timeoutPaused &&
          !cp.platformBlockedPaused &&
          !hasUnsentDraftForRound &&
          cp.pauseReason &&
          /未请求工具|未输出\s*gcb|普通文本(?:回复|提问)|空回复/.test(cp.pauseReason),
      );
      const pausedHeadline = cp.aiQuestion
        ? 'AI 向你提问 · 需要决策'
        : ctx.isBoundConversationMismatch
          ? ctx.viewingSubagent
            ? `当前正在查看子代理 @${ctx.viewingSubagent.subagentId} 会话 · 主任务已隔离暂停`
            : '当前不在绑定会话 · 主任务已隔离暂停'
          : cp.platformBlockedPaused
            ? cp.platformBlockKind === 'captcha'
              ? '⚠ 检测到人机验证（Captcha）· 请在网页完成验证后点击继续'
              : cp.platformBlockKind === 'auth_expired'
                ? '⚠ 登录状态已过期 · 请在网页重新登录后点击继续'
                : '⚠ 当前模型通道触发限流或异常 · 可一键热备切换续跑'
            : cp.timeoutPaused
              ? timeoutRetryMax > 0
                ? `⚠ 模型回复连续超时（已自动重试 ${timeoutRetryCount}/${timeoutRetryMax} 次）· 请你确认`
                : '⚠ 模型回复超时 · 请你确认'
              : isRefusalPaused
                ? refusalStreak >= 2
                  ? '⚠ 当前会话已触发模型能力限制循环 · 建议新会话无损接续'
                  : '⚠ 模型触发能力限制/拒答 · 可新会话无损接续或纯文本重试'
                : cp.driftPaused
                  ? '⚠ 协议漂移自动保护已暂停 · 可一键重置协议或切换通道'
                  : isPlainTextMissingToolPause
                    ? '任务已暂停 · 模型未输出工具代码块'
                    : '任务已暂停 · 需要你介入';
      card.append(
        el('strong', undefined, pausedHeadline),
        el('div', 'wb-muted', cp.pauseReason ?? '请查看原因后决定是否继续。'),
      );
      if (hasUnsentDraftForRound && !(cp.pauseReason ?? '').includes('输入框')) {
        card.appendChild(
          el(
            'div',
            'wb-muted',
            `检测到第 ${cp.round} 轮消息仍停留在左侧输入框未发出，点击下方按钮将自动补发并恢复监听。`,
          ),
        );
      }
      const btns = el('div', 'wb-composer-left');
      btns.style.flexWrap = 'wrap';

      const activePlatform: WebModelPlatform = cp.platform ?? ctx.currentPlatform;
      const activePlatformLabel = getPlatformDescriptor(activePlatform).displayName;
      const altPlatformDesc =
        listPlatformDescriptors().find((d) => d.id !== activePlatform) ?? null;
      const altPlatform = altPlatformDesc?.id ?? null;
      const altPlatformLabel = altPlatformDesc?.displayName ?? '';

      if (ctx.isBoundConversationMismatch && ctx.boundConvKey) {
        const boundShort = ctx.formatConvShort(ctx.boundConvKey);
        const returnBtn = el(
          'button',
          'wb-btn wb-btn-attention',
          store.resumeInFlight ? '正在切回原会话...' : `切回原会话 (${boundShort}) 并继续 →`,
        );
        returnBtn.type = 'button';
        returnBtn.disabled = store.resumeInFlight;
        returnBtn.dataset.testid = 'wb-btn-resume';
        returnBtn.addEventListener('click', () => void executeDecisionResume(ctx, true));
        btns.appendChild(returnBtn);

        if (ctx.viewingSubagent) {
          const viewingSubId = ctx.viewingSubagent.subagentId;
          const inspectSubBtn = el('button', 'wb-btn', `查看 @${viewingSubId} 轨迹`);
          inspectSubBtn.type = 'button';
          inspectSubBtn.addEventListener('click', () => {
            ctx.onInspectSubagent(viewingSubId);
          });
          btns.appendChild(inspectSubBtn);
        }

        if (controller.resetSession) {
          const resetBtn = el('button', 'wb-btn', '在此会话新建任务');
          resetBtn.type = 'button';
          resetBtn.dataset.testid = 'wb-btn-reset-to-current';
          resetBtn.addEventListener('click', () => {
            void controller
              .resetSession!()
              .then(() => ctx.showToast('已清空旧任务，可在当前会话发起新任务。'))
              .catch((err) => ctx.showToast(err instanceof Error ? err.message : String(err)));
          });
          btns.appendChild(resetBtn);
        }
      }

      const showCleanHandoffBtn = Boolean(
        isRefusalPaused && !ctx.isBoundConversationMismatch && controller.failoverPlatform,
      );
      if (showCleanHandoffBtn) {
        const cleanHandoffBtn = el(
          'button',
          'wb-btn wb-btn-attention',
          `新会话无损接续（${activePlatformLabel}）→`,
        );
        cleanHandoffBtn.type = 'button';
        cleanHandoffBtn.dataset.testid = 'wb-btn-clean-handoff';
        cleanHandoffBtn.title =
          '打开干净的新对话并自动携带已清理的任务上下文继续执行，彻底摆脱当前会话的拒答历史污染';
        cleanHandoffBtn.addEventListener('click', () => {
          void ctx.onFailoverTo(activePlatform);
        });
        btns.appendChild(cleanHandoffBtn);
      }

      const showProtocolResetBtn = Boolean(
        (cp.driftPaused || isRefusalPaused || isPlainTextMissingToolPause) &&
          !ctx.isBoundConversationMismatch &&
          controller.sendProtocolReminder,
      );
      if (showProtocolResetBtn) {
        const remindLabel = store.protocolResetInFlight
          ? '正在发送协议提醒...'
          : isRefusalPaused
            ? '纯文本格式重试 →'
            : cp.driftPaused
              ? '一键发送完整协议重置 →'
              : '提醒输出工具块并继续 →';
        const remindBtn = el(
          'button',
          showCleanHandoffBtn ? 'wb-btn' : 'wb-btn wb-btn-attention',
          remindLabel,
        );
        remindBtn.type = 'button';
        remindBtn.disabled = store.protocolResetInFlight;
        remindBtn.dataset.testid = 'wb-btn-protocol-reset';
        remindBtn.addEventListener('click', () => {
          if (store.protocolResetInFlight) return;
          store.protocolResetInFlight = true;
          ctx.render();
          void controller
            .sendProtocolReminder!()
            .then(() =>
              ctx.showToast(
                isRefusalPaused
                  ? '已发送纯文本 JSON 格式提醒尝试恢复。'
                  : cp.driftPaused
                    ? '已生成并提交完整 GCB/1 协议重置提醒。'
                    : '已提醒模型补发 gcb 工具代码块并继续。',
              ),
            )
            .catch((err) => ctx.showToast(err instanceof Error ? err.message : String(err)))
            .finally(() => {
              store.protocolResetInFlight = false;
              ctx.render();
            });
        });
        btns.appendChild(remindBtn);
      }

      if (controller.failoverPlatform && altPlatform) {
        const failoverBtn = el(
          'button',
          cp.platformBlockedPaused && !ctx.isBoundConversationMismatch
            ? 'wb-btn wb-btn-attention'
            : 'wb-btn',
          `一键切换至 ${altPlatformLabel} 续跑 →`,
        );
        failoverBtn.type = 'button';
        failoverBtn.dataset.testid = 'wb-btn-failover-platform';
        failoverBtn.addEventListener('click', () => {
          void ctx.onFailoverTo(altPlatform);
        });
        btns.appendChild(failoverBtn);
      }

      if (!ctx.isBoundConversationMismatch) {
        const isTimeoutConfirm = Boolean(cp.timeoutPaused && !hasUnsentDraftForRound);
        const isResumeListeningLabel = !hasUnsentDraftForRound && !isTimeoutConfirm;
        const resumeBtn = el(
          'button',
          hasUnsentDraftForRound || isTimeoutConfirm
            ? 'wb-btn wb-btn-attention'
            : showProtocolResetBtn || showCleanHandoffBtn
              ? 'wb-btn'
              : 'wb-btn wb-btn-primary',
          store.resumeInFlight
            ? hasUnsentDraftForRound
              ? '正在补发...'
              : isTimeoutConfirm
                ? '正在重试...'
                : '正在恢复...'
            : hasUnsentDraftForRound
              ? '补发输入框消息并继续 →'
              : isTimeoutConfirm
                ? timeoutRetryMax > 0
                  ? `确认继续重试（重置 ${timeoutRetryMax} 次）→`
                  : '确认继续重试 →'
                : '继续监听',
        );
        resumeBtn.type = 'button';
        resumeBtn.disabled = store.resumeInFlight;
        resumeBtn.dataset.testid = 'wb-btn-resume';
        if (isResumeListeningLabel) {
          const listenTip =
            '不发送新消息，仅恢复监听左侧网页的新回复（适用于你已在左侧手动回复/重新生成，或模型仍在输出时继续接管）';
          resumeBtn.dataset.tip = listenTip;
          resumeBtn.setAttribute('aria-description', listenTip);
        }
        resumeBtn.addEventListener('click', () => {
          ctx.hideTip();
          void executeDecisionResume(ctx, false);
        });
        btns.appendChild(resumeBtn);
      }

      const compactBtn = el('button', 'wb-btn', '生成 /compact 交接单');
      compactBtn.type = 'button';
      compactBtn.addEventListener('click', () => {
        ctx.onRequestCompact();
      });
      btns.appendChild(compactBtn);

      if (!ctx.isBoundConversationMismatch) {
        const decisionChoices = cp.aiQuestion
          ? resolveDecisionChoices(cp.aiQuestion, cp.aiQuestionOptions)
          : [];
        const inferredDecisionAction = cp.aiQuestion
          ? resolveDecisionContinueAction(cp.aiQuestion)
          : null;
        const decisionAction =
          decisionChoices.length >= 2
            ? {
                label: '按推荐方案继续',
                message: decisionChoices[0]!.label,
                tip: '直接采用选择列表中的推荐方案继续推进任务，也可以打开列表改选其他方案',
              }
            : inferredDecisionAction;
        let decisionPicker: HTMLDivElement | null = null;
        if (decisionChoices.length >= 2) {
          const picker = el('div', 'wb-decision-choice-picker') as HTMLDivElement;
          const choiceBtn = el(
            'button',
            'wb-btn wb-btn-primary',
            store.simpleContinueInFlight ? '正在发送...' : '选择方案 ▾',
          ) as HTMLButtonElement;
          choiceBtn.type = 'button';
          choiceBtn.disabled = store.simpleContinueInFlight;
          choiceBtn.dataset.testid = 'wb-btn-select-decision';
          choiceBtn.setAttribute('aria-haspopup', 'listbox');
          choiceBtn.setAttribute('aria-expanded', 'false');
          choiceBtn.setAttribute('aria-pressed', 'false');
          choiceBtn.dataset.tip =
            '打开或关闭 AI 提供的决策选项，推荐方案会置于第一项；也可直接在下方输入框手动回复';
          choiceBtn.setAttribute('aria-description', choiceBtn.dataset.tip);

          const popover = el('div', 'wb-decision-choice-popover') as HTMLDivElement;
          popover.dataset.testid = 'wb-decision-choice-popover';
          popover.setAttribute('role', 'listbox');
          popover.setAttribute('aria-label', '选择 AI 建议的方案');
          popover.hidden = true;
          let isOpen = false;
          let onDocumentPointerDown: ((event: PointerEvent) => void) | null = null;
          let onDocumentKeyDown: ((event: KeyboardEvent) => void) | null = null;
          let onViewportChange: (() => void) | null = null;
          let portalObserver: MutationObserver | null = null;

          const positionPopover = () => {
            if (!isOpen || !choiceBtn.isConnected || !popover.isConnected) return;
            const anchorRect = choiceBtn.getBoundingClientRect();
            const viewportWidth = window.innerWidth || document.documentElement?.clientWidth || 1280;
            const viewportHeight = window.innerHeight || document.documentElement?.clientHeight || 800;
            const margin = 8;
            const gap = 8;
            const popoverWidth = popover.offsetWidth || Math.min(380, viewportWidth - 32);
            const popoverHeight = popover.offsetHeight || Math.min(360, viewportHeight - 32);
            const left = Math.max(
              margin,
              Math.min(anchorRect.left, viewportWidth - popoverWidth - margin),
            );
            const spaceAbove = anchorRect.top - margin;
            const spaceBelow = viewportHeight - anchorRect.bottom - margin;
            const openBelow = spaceAbove < popoverHeight + gap && spaceBelow > spaceAbove;
            const rawTop = openBelow
              ? anchorRect.bottom + gap
              : anchorRect.top - popoverHeight - gap;
            const maxTop = Math.max(margin, viewportHeight - popoverHeight - margin);
            const top = Math.max(margin, Math.min(rawTop, maxTop));
            popover.style.left = `${Math.round(left)}px`;
            popover.style.top = `${Math.round(top)}px`;
            popover.style.right = 'auto';
            popover.style.bottom = 'auto';
          };

          const clearPortalListeners = () => {
            if (onDocumentPointerDown) {
              document.removeEventListener('pointerdown', onDocumentPointerDown, true);
              onDocumentPointerDown = null;
            }
            if (onDocumentKeyDown) {
              document.removeEventListener('keydown', onDocumentKeyDown, true);
              onDocumentKeyDown = null;
            }
            if (onViewportChange) {
              window.removeEventListener('resize', onViewportChange);
              window.removeEventListener('scroll', onViewportChange, true);
              onViewportChange = null;
            }
            portalObserver?.disconnect();
            portalObserver = null;
          };

          const setOpen = (next: boolean) => {
            if (next === isOpen) return;
            isOpen = next;
            if (isOpen) {
              popover.hidden = false;
              popover.style.position = 'fixed';
              document.body.appendChild(popover);
              onDocumentPointerDown = (event) => {
                const target = event.target as Node | null;
                if (target && !picker.contains(target) && !popover.contains(target)) {
                  setOpen(false);
                }
              };
              onDocumentKeyDown = (event) => {
                if (event.key !== 'Escape') return;
                event.preventDefault();
                setOpen(false);
                choiceBtn.focus();
              };
              onViewportChange = positionPopover;
              document.addEventListener('pointerdown', onDocumentPointerDown, true);
              document.addEventListener('keydown', onDocumentKeyDown, true);
              window.addEventListener('resize', onViewportChange);
              window.addEventListener('scroll', onViewportChange, true);
              if (typeof MutationObserver !== 'undefined') {
                portalObserver = new MutationObserver(() => {
                  if (!choiceBtn.isConnected) setOpen(false);
                });
                portalObserver.observe(document.body, { childList: true, subtree: true });
              }
              positionPopover();
            } else {
              clearPortalListeners();
              popover.hidden = true;
              popover.remove();
              popover.style.position = '';
              popover.style.left = '';
              popover.style.top = '';
              popover.style.right = '';
              popover.style.bottom = '';
            }
            choiceBtn.setAttribute('aria-expanded', String(isOpen));
            choiceBtn.setAttribute('aria-pressed', String(isOpen));
            choiceBtn.classList.toggle('open', isOpen);
          };

          decisionChoices.forEach((choice, index) => {
            const option = el(
              'button',
              `wb-decision-choice-option ${choice.recommended ? 'recommended' : ''}`.trim(),
            ) as HTMLButtonElement;
            option.type = 'button';
            option.disabled = store.simpleContinueInFlight;
            option.dataset.testid = `wb-decision-choice-option-${index}`;
            option.dataset.choiceIndex = String(index);
            option.dataset.recommended = String(choice.recommended);
            option.setAttribute('role', 'option');
            option.setAttribute('aria-selected', 'false');
            option.setAttribute(
              'aria-label',
              choice.recommended ? `${choice.label}（推荐）` : choice.label,
            );
            const indexEl = el('span', 'wb-decision-choice-index', String(index + 1));
            const body = el('span', 'wb-decision-choice-body');
            body.appendChild(el('span', 'wb-decision-choice-label', choice.label));
            if (choice.recommended) {
              body.appendChild(el('span', 'wb-decision-choice-badge', '推荐'));
            }
            option.append(indexEl, body);
            option.addEventListener('click', (event) => {
              event.stopPropagation();
              if (store.simpleContinueInFlight) return;
              ctx.hideTip();
              setOpen(false);
              void ctx.onSimpleContinueClick(choice.label, `「${choice.label}」`);
            });
            popover.appendChild(option);
          });

          choiceBtn.addEventListener('click', (event) => {
            event.stopPropagation();
            if (store.simpleContinueInFlight) return;
            ctx.hideTip();
            setOpen(!isOpen);
          });
          picker.appendChild(choiceBtn);
          decisionPicker = picker;
        }

        // Keep the one-click recommended action first. The adjacent picker gives users
        // the complete set of choices while preserving the established keyboard and
        // automation affordance for the recommended path.
        const simpleContinueBtn = el(
          'button',
          'wb-btn',
          store.simpleContinueInFlight
            ? '正在发送...'
            : (decisionAction?.label ?? '发送「继续」'),
        );
        simpleContinueBtn.type = 'button';
        simpleContinueBtn.disabled = store.simpleContinueInFlight;
        simpleContinueBtn.dataset.testid = 'wb-btn-send-continue';
        const continueTip =
          decisionAction?.tip ??
          '直接向当前会话发送简单「继续」，让模型沿着当前上下文继续推进任务';
        simpleContinueBtn.dataset.tip = continueTip;
        simpleContinueBtn.setAttribute('aria-description', continueTip);
        simpleContinueBtn.addEventListener('click', () => {
          ctx.hideTip();
          if (decisionAction) {
            void ctx.onSimpleContinueClick(decisionAction.message, `「${decisionAction.label}」`);
          } else {
            void ctx.onSimpleContinueClick();
          }
        });
        btns.appendChild(simpleContinueBtn);
        if (decisionPicker) {
          btns.appendChild(decisionPicker);
        }
      }

      if (cp.timeoutPaused) {
        const stopBtn = el('button', 'wb-btn wb-btn-danger', '停止任务');
        stopBtn.type = 'button';
        stopBtn.dataset.testid = 'wb-btn-timeout-stop';
        stopBtn.addEventListener('click', () => {
          void controller
            .stop()
            .catch((err) => ctx.showToast(err instanceof Error ? err.message : String(err)));
        });
        btns.appendChild(stopBtn);
      }
      card.appendChild(btns);
      return card;
    },
  };
}
