import {
  FileLockDecisionAction,
  formatLockDisplayPath,
  groupFileLocksByOwner,
} from '../../agent/file-lock';
import {
  buildApprovalCardModel,
  extractSignificantRisks,
} from '../../approval/policy-view';
import { createWorkbenchIcon } from '../icons';
import { el, renderDiffLines } from '../inspector';
import { hashStringFast, KeyedChildDescriptor } from '../stream-reconcile';
import { executeDecisionResume } from './pause-outbound-cards';
import { DecisionCardsRenderContext } from './types';

export function buildCloudConnectorCardDescriptor(
  ctx: DecisionCardsRenderContext,
): KeyedChildDescriptor | null {
  const subWaitingCloud = ctx.subagents.find((s) => Boolean(s.nativeConfirmationPending));
  const cloudPendingSummary =
    ctx.checkpoint?.nativeConfirmationPending ||
    ctx.state?.activeTabGemini?.nativeConfirmationPending ||
    subWaitingCloud?.nativeConfirmationPending ||
    null;
  if (!cloudPendingSummary) {
    return null;
  }

  return {
    key: '__card_cloud__',
    sig: `cloud:${subWaitingCloud?.subagentId ?? ''}:${subWaitingCloud?.workerTabId ?? ''}:${cloudPendingSummary}`,
    build: () => {
      const cloudCard = el('div', 'wb-decision-card');
      cloudCard.dataset.testid = 'wb-cloud-connector-confirm-card';
      cloudCard.append(
        el(
          'strong',
          undefined,
          subWaitingCloud
            ? `⚠ 子代理 @${subWaitingCloud.subagentId} 触发了 Gemini 云端连接器确认卡片`
            : '⚠ Gemini 云端连接器 (Customize → Connectors) 正在等待你在网页端确认',
        ),
        el('div', 'wb-muted', cloudPendingSummary),
      );
      const jumpBtn = el('button', 'wb-btn wb-btn-attention', '跳转至 Gemini 页面点击确认 ↗');
      jumpBtn.type = 'button';
      jumpBtn.dataset.testid = 'wb-btn-jump-cloud-confirm';
      jumpBtn.addEventListener('click', () => {
        void ctx.controller.focusGeminiTab(subWaitingCloud?.workerTabId);
      });
      cloudCard.appendChild(jumpBtn);
      return cloudCard;
    },
  };
}

export function buildSafetyApprovalCardDescriptor(
  ctx: DecisionCardsRenderContext,
): KeyedChildDescriptor | null {
  const cp = ctx.checkpoint;
  if (!cp?.pendingApproval) {
    return null;
  }

  const approval = cp.pendingApproval;
  const approvalPolicy = ctx.state?.preferences.approvalPolicy ?? 'smart';
  const approvalSig = hashStringFast(
    JSON.stringify({
      approval,
      queueCount: cp.approvalQueueCount ?? 0,
      policy: approvalPolicy,
    }),
  );

  return {
    key: '__card_decision__',
    sig: `approval:${approvalSig}`,
    build: () => {
      const model = buildApprovalCardModel(approval.preview);
      const card = el('div', 'wb-decision-card');
      card.dataset.testid = 'wb-inline-approval';

      const headRow = el('div', 'wb-row');
      headRow.appendChild(el('strong', undefined, `⚠ 安全审批 · ${model.headline}`));

      const metaBadges = el('div', 'wb-composer-left');
      if (approval.sourceSubagentId) {
        const srcPill = el(
          'span',
          'wb-role-tag',
          `子代理 · ${approval.sourceSubagentRole ?? 'worker'} · @${approval.sourceSubagentId}`,
        );
        srcPill.dataset.testid = 'wb-approval-source-pill';
        metaBadges.appendChild(srcPill);
      }
      if ((cp.approvalQueueCount ?? 0) > 1) {
        metaBadges.appendChild(
          el('span', 'wb-muted', `队列 1/${cp.approvalQueueCount}`),
        );
      }
      if (metaBadges.childNodes.length > 0) {
        headRow.appendChild(metaBadges);
      }

      card.append(
        headRow,
        el(
          'div',
          'wb-muted',
          approval.sourceSubagentTitle
            ? `${approval.sourceSubagentTitle} — ${model.subline}`
            : model.subline,
        ),
      );
      if (approval.preview.diff) {
        renderDiffLines(card, approval.preview.diff);
      } else if (approval.preview.command) {
        card.appendChild(el('pre', 'wb-pre', `$ ${approval.preview.command}`));
      }
      const significantRisks = extractSignificantRisks(approval.preview);
      if (significantRisks.length > 0) {
        const riskBox = el('div', 'wb-approval-risk-line');
        riskBox.append(
          createWorkbenchIcon('alert-triangle', 'wb-svg-icon'),
          el('span', undefined, `风险提示：${significantRisks.join('；')}`),
        );
        card.appendChild(riskBox);
      }
      const btns = el('div', 'wb-composer-left');
      btns.style.flexWrap = 'wrap';
      const allowBtn = el('button', 'wb-btn wb-btn-attention', '允许一次并继续 →');
      allowBtn.type = 'button';
      allowBtn.dataset.testid = 'wb-btn-approve';
      allowBtn.addEventListener('click', () => void ctx.controller.decideApproval('allow_once'));
      btns.appendChild(allowBtn);
      if (approvalPolicy !== 'full_access') {
        const fullBtn = el('button', 'wb-btn wb-btn-full-access', '允许并开启 Full access');
        fullBtn.type = 'button';
        fullBtn.dataset.testid = 'wb-btn-approve-full-access';
        fullBtn.title = '批准本次操作，并自动放行后续工作区内受控编辑、命令与 MCP 调用';
        fullBtn.addEventListener('click', () => {
          void ctx.controller
            .decideApproval('allow_once', { setApprovalPolicy: 'full_access' })
            .then(() => ctx.showToast('已批准并开启 Full access 自动放行。'))
            .catch((err) => ctx.showToast(err instanceof Error ? err.message : String(err)));
        });
        btns.appendChild(fullBtn);
      }
      const rejBtn = el('button', 'wb-btn wb-btn-danger', '拒绝');
      rejBtn.type = 'button';
      rejBtn.addEventListener('click', () => void ctx.controller.decideApproval('reject'));
      btns.appendChild(rejBtn);
      card.appendChild(btns);
      return card;
    },
  };
}

export function buildFileLockCardDescriptor(
  ctx: DecisionCardsRenderContext,
): KeyedChildDescriptor | null {
  const cp = ctx.checkpoint;
  if (!cp?.pendingFileLock) {
    return null;
  }

  const lock = cp.pendingFileLock;
  const { store, state, controller } = ctx;
  const lockSig = hashStringFast(
    JSON.stringify({
      lock,
      fileLockActionInFlight: store.fileLockActionInFlight,
      resumeInFlight: store.resumeInFlight,
      isBoundConversationMismatch: ctx.isBoundConversationMismatch,
      boundConvKey: ctx.boundConvKey,
      canResolve: Boolean(controller.resolveFileLock),
      canSwitch: Boolean(controller.switchConversation),
      activeTaskStates: (state?.activeTasks ?? []).map((t) => [t.sessionId, t.state, t.title]),
    }),
  );

  return {
    key: '__card_decision__',
    sig: `lock:${lockSig}`,
    build: () => {
      const card = el('div', 'wb-decision-card wb-file-lock-card');
      card.dataset.testid = 'wb-inline-file-lock';

      const ownerGroups = groupFileLocksByOwner(lock.locks, {
        activeTasks: state?.activeTasks,
        recentSessions: state?.recentSessions,
        currentSubagents: cp.subagents,
      });
      const anyOwnerRunning = ownerGroups.some((g) => g.owner.isActivelyRunning);
      const uniqueFileCount = new Set(lock.locks.map(formatLockDisplayPath)).size;

      const headRow = el('div', 'wb-row');
      const titleWrap = el('div', 'wb-file-lock-title');
      titleWrap.append(
        createWorkbenchIcon('lock', 'wb-svg-icon'),
        el('strong', undefined, '文件被并行会话锁定 · 已暂停等待确认'),
      );
      headRow.appendChild(titleWrap);

      const metaBadges = el('div', 'wb-composer-left');
      if (lock.sourceSubagentId) {
        const srcPill = el(
          'span',
          'wb-role-tag',
          `子代理 · ${lock.sourceSubagentRole ?? 'worker'} · @${lock.sourceSubagentId}`,
        );
        srcPill.dataset.testid = 'wb-lock-source-pill';
        metaBadges.appendChild(srcPill);
      }
      if (uniqueFileCount > 1) {
        metaBadges.appendChild(el('span', 'wb-muted', `${uniqueFileCount} 个文件`));
      }
      if ((lock.retryAttempts ?? 0) > 0) {
        metaBadges.appendChild(el('span', 'wb-muted', `已重试检查 ${lock.retryAttempts} 次`));
      }
      if (metaBadges.childNodes.length > 0) {
        headRow.appendChild(metaBadges);
      }

      card.append(
        headRow,
        el(
          'div',
          'wb-muted',
          lock.sourceSubagentTitle
            ? `子代理「${lock.sourceSubagentTitle}」尝试写入以下文件时被并行会话租约拦截，已先暂停等待你确认接下来操作：`
            : '检测到目标文件正被并行会话锁定，已先暂停写入并停止自动回传，避免覆盖冲突或空转重试。请确认接下来操作：',
        ),
      );

      const groupsBox = el('div', 'wb-lock-groups');
      for (const group of ownerGroups) {
        const grpEl = el('div', 'wb-lock-group');
        const ownerRow = el('div', 'wb-lock-owner-row');
        const ownerLeft = el('div', 'wb-lock-owner-meta');
        ownerLeft.appendChild(el('span', 'wb-lock-owner-label', '占用会话：'));
        ownerLeft.appendChild(el('strong', 'wb-lock-owner-name', group.owner.displayName));
        if (group.owner.displayName !== group.owner.baseSessionId) {
          ownerLeft.appendChild(el('code', 'wb-lock-session-id', group.owner.baseSessionId));
        }
        const statusPill = el(
          'span',
          `wb-lock-status-pill ${group.owner.statusKind}`,
          group.owner.statusLabel,
        );
        ownerLeft.appendChild(statusPill);
        ownerRow.appendChild(ownerLeft);

        if (group.owner.switchTarget && controller.switchConversation) {
          const target = group.owner.switchTarget;
          const inspectBtn = el('button', 'wb-btn wb-btn-sm', '查看占用会话 ↗');
          inspectBtn.type = 'button';
          inspectBtn.dataset.testid = 'wb-btn-lock-inspect-owner';
          inspectBtn.addEventListener('click', () => {
            void controller
              .switchConversation!(target)
              .catch((err) => ctx.showToast(err instanceof Error ? err.message : String(err)));
          });
          ownerRow.appendChild(inspectBtn);
        } else if (group.owner.isCurrentSubagent && group.owner.subagentId) {
          const subId = group.owner.subagentId;
          const inspectSubBtn = el('button', 'wb-btn wb-btn-sm', `查看 @${subId}`);
          inspectSubBtn.type = 'button';
          inspectSubBtn.dataset.testid = 'wb-btn-lock-inspect-owner';
          inspectSubBtn.addEventListener('click', () => {
            ctx.onInspectSubagent(subId);
          });
          ownerRow.appendChild(inspectSubBtn);
        }

        grpEl.appendChild(ownerRow);

        const fileList = el('div', 'wb-lock-file-list');
        for (const entry of group.entries) {
          const item = el('code', 'wb-lock-file-item', formatLockDisplayPath(entry));
          item.dataset.testid = 'wb-lock-file-path';
          fileList.appendChild(item);
        }
        grpEl.appendChild(fileList);
        groupsBox.appendChild(grpEl);
      }
      card.appendChild(groupsBox);

      if (lock.lastRetryMessage) {
        const retryNote = el('div', 'wb-lock-retry-note', lock.lastRetryMessage);
        retryNote.dataset.testid = 'wb-lock-retry-note';
        card.appendChild(retryNote);
      }

      if (lock.completedSummary) {
        card.appendChild(
          el(
            'div',
            'wb-muted',
            `本轮其余已先完成：${lock.completedSummary}（暂未回传 AI，确认后将一并续接）`,
          ),
        );
      }

      if (anyOwnerRunning) {
        const riskBox = el('div', 'wb-approval-risk-line');
        riskBox.append(
          createWorkbenchIcon('alert-triangle', 'wb-svg-icon'),
          el(
            'span',
            undefined,
            '提示：占用会话仍在运行中；若选择「强制解锁并重试」，会释放其文件写入锁（若文件内容已被对方修改，Host 哈希校验仍会拦截覆盖并通知 AI 重新读取）。',
          ),
        );
        card.appendChild(riskBox);
      }

      const runLockAction = (decision: FileLockDecisionAction) => {
        if (store.fileLockActionInFlight) return;
        const handler = controller.resolveFileLock;
        if (!handler) {
          if (decision === 'retry') {
            void executeDecisionResume(ctx, false);
          }
          return;
        }
        store.fileLockActionInFlight = decision;
        ctx.render();
        void handler(decision)
          .then((res) => {
            if (res?.message) {
              ctx.showToast(res.message);
            }
          })
          .catch((err) => ctx.showToast(err instanceof Error ? err.message : String(err)))
          .finally(() => {
            store.fileLockActionInFlight = null;
            ctx.render();
          });
      };

      const btns = el('div', 'wb-composer-left');
      btns.style.flexWrap = 'wrap';

      if (ctx.isBoundConversationMismatch && ctx.boundConvKey) {
        const boundShort = ctx.formatConvShort(ctx.boundConvKey);
        const returnBtn = el(
          'button',
          'wb-btn wb-btn-attention',
          store.resumeInFlight ? '正在切回原会话...' : `切回原会话 (${boundShort}) →`,
        );
        returnBtn.type = 'button';
        returnBtn.disabled = store.resumeInFlight;
        returnBtn.dataset.testid = 'wb-btn-resume';
        returnBtn.addEventListener('click', () => void executeDecisionResume(ctx, true));
        btns.appendChild(returnBtn);
      } else {
        const retryBtn = el(
          'button',
          'wb-btn wb-btn-attention',
          store.fileLockActionInFlight === 'retry' ? '正在检查并重试...' : '重试写入并继续 →',
        );
        retryBtn.type = 'button';
        retryBtn.disabled = store.fileLockActionInFlight !== null;
        retryBtn.dataset.testid = 'wb-btn-lock-retry';
        retryBtn.title = '检查对方是否已释放锁；若已释放将直接重试本轮写入';
        retryBtn.addEventListener('click', () => runLockAction('retry'));
        btns.appendChild(retryBtn);

        if (controller.resolveFileLock) {
          const forceBtn = el(
            'button',
            'wb-btn',
            store.fileLockActionInFlight === 'force_unlock'
              ? '正在解锁并重试...'
              : '强制解锁并重试',
          );
          forceBtn.type = 'button';
          forceBtn.disabled = store.fileLockActionInFlight !== null;
          forceBtn.dataset.testid = 'wb-btn-lock-force-unlock';
          forceBtn.title = '释放冲突路径的文件写入租约，并立即重试写入';
          forceBtn.addEventListener('click', () => runLockAction('force_unlock'));
          btns.appendChild(forceBtn);

          const skipBtn = el(
            'button',
            'wb-btn',
            store.fileLockActionInFlight === 'skip_to_ai'
              ? '正在通知 AI...'
              : '跳过锁定文件并告知 AI',
          );
          skipBtn.type = 'button';
          skipBtn.disabled = store.fileLockActionInFlight !== null;
          skipBtn.dataset.testid = 'wb-btn-lock-skip';
          skipBtn.title = '保留对方文件锁，通知 AI 暂时跳过锁定文件并改做其他未锁定任务';
          skipBtn.addEventListener('click', () => runLockAction('skip_to_ai'));
          btns.appendChild(skipBtn);
        }
      }

      const stopBtn = el('button', 'wb-btn wb-btn-danger', '停止任务');
      stopBtn.type = 'button';
      stopBtn.disabled = store.fileLockActionInFlight !== null;
      stopBtn.dataset.testid = 'wb-btn-lock-stop';
      stopBtn.addEventListener('click', () => {
        void controller
          .stop()
          .catch((err) => ctx.showToast(err instanceof Error ? err.message : String(err)));
      });
      btns.appendChild(stopBtn);

      card.appendChild(btns);
      card.appendChild(
        el(
          'div',
          'wb-muted wb-lock-composer-tip',
          '也可直接在下方输入框发送新指令，调整接下来要处理的文件或计划。',
        ),
      );
      return card;
    },
  };
}
