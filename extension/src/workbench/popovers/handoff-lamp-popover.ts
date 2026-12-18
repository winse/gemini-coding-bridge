import {
  buildCheckpointHandoffPrompt,
  isSessionDegraded,
} from '../../agent/loop';
import { PermissionMode } from '../../native/client';
import {
  SubagentSummaryRecord,
  TaskCheckpoint,
} from '../../storage/indexeddb';
import { createWorkbenchIcon } from '../icons';
import { el } from '../inspector';
import {
  buildSaveToGlobalLessonsPrompt,
  buildSaveToProjectAgentsPrompt,
  ConversationLessonSuggestion,
  detectConversationLessonSuggestion,
  LessonSaveTarget,
} from '../lesson-suggestion';
import { canContinueConversationThread } from '../timeline';
import { closeApprovalPopover, closeModePopover } from './mode-approval-popovers';
import { closeQueueMoreMenu } from './queue-more-popover';
import {
  getEffectiveComposerMode,
  WorkbenchPopoversDeps,
  WorkbenchPopoversStore,
} from './types';

export interface LampSuggestionsResolution {
  isTaskInProgressForHandoff: boolean;
  deg: ReturnType<typeof isSessionDegraded> | null;
  showHandoff: boolean;
  lesson: ConversationLessonSuggestion;
  showLesson: boolean;
}

export function closeHandoffPopover(
  store: WorkbenchPopoversStore,
  deps: Pick<WorkbenchPopoversDeps, 'root' | 'getHandoffLampBtn'>,
): void {
  store.handoffPopoverOpen = false;
  store.lastHandoffPopoverSig = null;
  if (store.handoffPopoverEl) {
    store.handoffPopoverEl.remove();
    store.handoffPopoverEl = null;
  }
  const btn =
    deps.getHandoffLampBtn() ??
    deps.root.querySelector<HTMLButtonElement>('[data-testid="wb-handoff-lamp-btn"]');
  if (btn) {
    btn.setAttribute('aria-expanded', 'false');
    btn.classList.remove('open');
    const tipText = btn.dataset.handoffTip;
    if (tipText) {
      btn.dataset.tip = tipText;
    }
  }
}

export function resolveLampSuggestions(
  store: WorkbenchPopoversStore,
  activeCp: TaskCheckpoint | null,
): LampSuggestionsResolution {
  const isTaskInProgressForHandoff = Boolean(
    activeCp &&
      activeCp.state !== 'COMPLETED' &&
      activeCp.state !== 'IDLE' &&
      activeCp.state !== 'FAILED' &&
      activeCp.state !== 'STOPPING',
  );
  const deg = activeCp ? isSessionDegraded(activeCp) : null;
  const showHandoff = Boolean(
    activeCp &&
      deg?.degraded &&
      (isTaskInProgressForHandoff || store.handoffClickedInCurrentRun),
  );
  const lesson = detectConversationLessonSuggestion(activeCp);
  const showLesson = Boolean(
    activeCp &&
      lesson.hasCandidate &&
      !lesson.alreadySaved &&
      !store.dismissedLessonKeys.has(lesson.evidenceKey) &&
      !store.savedLessonKeys.has(lesson.evidenceKey),
  );
  return {
    isTaskInProgressForHandoff,
    deg,
    showHandoff,
    lesson,
    showLesson,
  };
}

export function dispatchLessonSave(
  store: WorkbenchPopoversStore,
  deps: WorkbenchPopoversDeps,
  target: LessonSaveTarget,
  suggestion: ConversationLessonSuggestion,
): void {
  const state = deps.getState();
  const activeCp = state?.checkpoint ?? null;
  if (!activeCp) return;
  if (store.lessonSaveInFlight && store.lessonSaveInFlight.sessionId === activeCp.sessionId) {
    return;
  }
  const activeMode: PermissionMode = getEffectiveComposerMode(store, state);
  if (activeMode === 'ask') {
    deps.showToast('当前为 Ask 只读模式，请先切换为 Edit 或 Agent 模式后再保存经验。');
    return;
  }

  const prompt =
    target === 'project_agents'
      ? buildSaveToProjectAgentsPrompt(suggestion, activeCp.projectName)
      : buildSaveToGlobalLessonsPrompt(suggestion);
  const targetLabel =
    target === 'project_agents' ? '本项目 AGENTS.md' : '用户经验库';

  const isActiveRun = [
    'BINDING',
    'WAIT_AI',
    'PARSE',
    'APPROVAL',
    'EXECUTE',
    'WAIT_SUBAGENTS',
    'WAIT_JOBS',
    'CHECKPOINT',
    'SEND_RESULT',
  ].includes(activeCp.state);
  const selectedWsId =
    state?.preferences.selectedWorkspaceId ?? state?.workspaces[0]?.workspaceId ?? null;
  const canContinueExisting = canContinueConversationThread({
    checkpoint: activeCp,
    isActiveRun,
    hasContinueHandler: Boolean(deps.controller.continueTask),
    selectedWorkspaceId: selectedWsId,
    activeTab: state?.activeTabGemini,
  });

  const saveSessionId = activeCp.sessionId;
  store.lessonSaveInFlight = { sessionId: saveSessionId, target };
  store.savedLessonKeys.add(suggestion.evidenceKey);
  store.seenLessonKeys.add(suggestion.evidenceKey);
  closeHandoffPopover(store, deps);
  deps.onPinStreamToBottomForLessonSave();
  deps.render();

  void (async () => {
    if (isActiveRun) {
      if (deps.controller.enqueueFollowUp) {
        await deps.controller.enqueueFollowUp(prompt);
        deps.showToast(`已将「保存到${targetLabel}」加入发送队列，当前任务完成后自动执行。`);
      } else {
        await deps.controller.enqueueSteering(prompt);
        deps.showToast(`已将「保存到${targetLabel}」加入运行中纠偏队列。`);
      }
    } else if (canContinueExisting && deps.controller.continueTask) {
      await deps.controller.continueTask(prompt);
      deps.showToast(`已发送「保存到${targetLabel}」指令。`);
    } else {
      await deps.controller.startTask(prompt);
      deps.showToast(`已发送「保存到${targetLabel}」指令。`);
    }
    deps.markComposerIntroPlaceholderUsed(isActiveRun);
  })()
    .catch((err) => {
      store.savedLessonKeys.delete(suggestion.evidenceKey);
      deps.showToast(err instanceof Error ? err.message : String(err));
    })
    .finally(() => {
      if (store.lessonSaveInFlight?.sessionId === saveSessionId) {
        store.lessonSaveInFlight = null;
      }
      deps.render();
    });
}

export function renderHandoffPopover(
  store: WorkbenchPopoversStore,
  deps: WorkbenchPopoversDeps,
  anchorBtn: HTMLButtonElement,
): void {
  if (store.handoffPopoverEl) {
    store.handoffPopoverEl.remove();
    store.handoffPopoverEl = null;
  }
  const state = deps.getState();
  const activeCp = state?.checkpoint ?? null;
  if (!store.handoffPopoverOpen || !anchorBtn.isConnected || !activeCp) return;
  const { deg, showHandoff, lesson, showLesson } = resolveLampSuggestions(store, activeCp);
  if (!showHandoff && !showLesson) {
    closeHandoffPopover(store, deps);
    return;
  }

  const activeMode: PermissionMode = getEffectiveComposerMode(store, state);
  const popoverTitle =
    showLesson && showHandoff
      ? '会话优化与经验沉淀'
      : showLesson
        ? '经验沉淀提示'
        : '会话优化建议';

  const pop = el('div', 'wb-handoff-popover') as HTMLDivElement;
  pop.dataset.testid = 'wb-handoff-popover';
  pop.setAttribute('role', 'dialog');
  pop.setAttribute('aria-label', popoverTitle);

  const head = el('div', 'wb-handoff-popover-head');
  const titleWrap = el('div', 'wb-handoff-popover-title-wrap');
  const titleIcon = el('span', 'wb-handoff-popover-badge');
  titleIcon.appendChild(createWorkbenchIcon('lightbulb', 'wb-svg-icon'));
  titleWrap.append(titleIcon, el('span', 'wb-handoff-popover-title', popoverTitle));

  const closeBtn = el('button', 'wb-handoff-popover-close') as HTMLButtonElement;
  closeBtn.type = 'button';
  closeBtn.dataset.testid = 'wb-handoff-popover-close';
  closeBtn.setAttribute('aria-label', '关闭提示弹窗');
  closeBtn.appendChild(createWorkbenchIcon('x', 'wb-svg-icon'));
  closeBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    closeHandoffPopover(store, deps);
    deps.render();
  });
  head.append(titleWrap, closeBtn);
  pop.appendChild(head);

  if (showLesson) {
    const lessonSec = el('div', 'wb-lesson-popover-section');
    lessonSec.dataset.testid = 'wb-lesson-suggestion-section';
    if (showHandoff) {
      lessonSec.appendChild(el('div', 'wb-popover-section-kicker', '可存储经验'));
    }
    const lessonSummary = el(
      'div',
      'wb-handoff-popover-summary',
      '这次对话中存在可存储的经验，是否保存到本项目 AGENTS.md 或用户经验库？',
    );
    const lessonDesc = el(
      'div',
      'wb-handoff-popover-desc',
      `${lesson.detailText}项目专属目录/脚本规范建议保存到本项目 AGENTS.md；跨项目通用排错经验建议存入用户经验库（~/.gcb/lessons）。`,
    );
    lessonSec.append(lessonSummary, lessonDesc);

    if (activeMode === 'ask') {
      const askNote = el(
        'div',
        'wb-lesson-popover-mode-note',
        '当前为 Ask 只读模式，请先切换为 Edit 或 Agent 模式后再保存。',
      );
      askNote.dataset.testid = 'wb-lesson-ask-mode-note';
      lessonSec.appendChild(askNote);
    }

    const activeLessonSaveTarget =
      store.lessonSaveInFlight?.sessionId === activeCp.sessionId
        ? store.lessonSaveInFlight.target
        : null;
    const lessonActions = el('div', 'wb-lesson-popover-actions');
    const saveProjectBtn = el(
      'button',
      'wb-btn wb-lesson-popover-btn',
      activeLessonSaveTarget === 'project_agents' ? '正在发送...' : '保存到本项目 AGENTS.md',
    ) as HTMLButtonElement;
    saveProjectBtn.type = 'button';
    saveProjectBtn.dataset.testid = 'wb-btn-save-project-agents';
    saveProjectBtn.disabled = activeMode === 'ask' || activeLessonSaveTarget !== null;
    saveProjectBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      dispatchLessonSave(store, deps, 'project_agents', lesson);
    });

    const saveGlobalBtn = el(
      'button',
      'wb-btn wb-btn-primary wb-lesson-popover-btn',
      activeLessonSaveTarget === 'global_lessons' ? '正在发送...' : '保存到用户经验库',
    ) as HTMLButtonElement;
    saveGlobalBtn.type = 'button';
    saveGlobalBtn.dataset.testid = 'wb-btn-save-global-lesson';
    saveGlobalBtn.disabled = activeMode === 'ask' || activeLessonSaveTarget !== null;
    saveGlobalBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      dispatchLessonSave(store, deps, 'global_lessons', lesson);
    });

    lessonActions.append(saveProjectBtn, saveGlobalBtn);
    lessonSec.appendChild(lessonActions);

    const lessonFoot = el('div', 'wb-lesson-popover-foot');
    const dismissBtn = el(
      'button',
      'wb-lesson-dismiss-btn',
      '暂不保存',
    ) as HTMLButtonElement;
    dismissBtn.type = 'button';
    dismissBtn.dataset.testid = 'wb-btn-dismiss-lesson-hint';
    dismissBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      store.dismissedLessonKeys.add(lesson.evidenceKey);
      store.seenLessonKeys.add(lesson.evidenceKey);
      if (!showHandoff) {
        closeHandoffPopover(store, deps);
      }
      deps.render();
    });
    lessonFoot.appendChild(dismissBtn);
    lessonSec.appendChild(lessonFoot);
    pop.appendChild(lessonSec);
  }

  if (showLesson && showHandoff) {
    pop.appendChild(el('div', 'wb-handoff-popover-divider'));
  }

  if (showHandoff && deg) {
    const handoffSec = el('div', 'wb-handoff-popover-section');
    handoffSec.dataset.testid = 'wb-handoff-section';
    if (showLesson) {
      handoffSec.appendChild(el('div', 'wb-popover-section-kicker', '新会话接续'));
    }
    const ttftPart = deg.avgTtftMs ? ` · 平均首字延迟 ${(deg.avgTtftMs / 1000).toFixed(1)}s` : '';
    const summary = el(
      'div',
      'wb-handoff-popover-summary',
      `会话较长（${deg.reason}${ttftPart}）· 建议新会话接续以保持响应速度`,
    );
    const desc = el(
      'div',
      'wb-handoff-popover-desc',
      '将自动打包原任务目标、当前进度摘要与已修改文件列表，在干净的新会话中无缝续跑。',
    );

    const actions = el('div', 'wb-handoff-popover-actions');
    const handoffBtn = el(
      'button',
      'wb-btn wb-btn-primary wb-handoff-popover-cta',
      store.handoffInFlight ? '正在开启新会话接续...' : '开启新会话接续 (Checkpoint Handoff)',
    ) as HTMLButtonElement;
    handoffBtn.type = 'button';
    handoffBtn.disabled = store.handoffInFlight;
    handoffBtn.dataset.testid = 'wb-btn-checkpoint-handoff';
    handoffBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (store.handoffInFlight) return;
      const latestCp = deps.getState()?.checkpoint;
      if (!latestCp) return;
      store.handoffInFlight = true;
      const prompt = buildCheckpointHandoffPrompt(latestCp);
      closeHandoffPopover(store, deps);
      store.handoffClickedInCurrentRun = false;
      deps.render();
      void (async () => {
        if (deps.controller.resetSession) {
          await deps.controller.resetSession({ forceInPlace: true });
        }
        await deps.controller.startTask(prompt);
      })()
        .catch((err) => deps.showToast(err instanceof Error ? err.message : String(err)))
        .finally(() => {
          store.handoffInFlight = false;
          deps.render();
        });
    });
    actions.appendChild(handoffBtn);
    handoffSec.append(summary, desc, actions);
    pop.appendChild(handoffSec);
  }

  document.body.appendChild(pop);
  store.handoffPopoverEl = pop;
  const popoverLessonSaveTarget =
    store.lessonSaveInFlight?.sessionId === activeCp.sessionId
      ? store.lessonSaveInFlight.target
      : '';
  store.lastHandoffPopoverSig = [
    activeCp.sessionId,
    activeCp.round,
    showHandoff ? 1 : 0,
    deg?.injectedKiB ?? 0,
    deg?.avgTtftMs ?? '',
    store.handoffInFlight ? 1 : 0,
    showLesson ? 1 : 0,
    lesson.evidenceKey,
    lesson.recovered ? 1 : 0,
    popoverLessonSaveTarget,
    activeMode,
  ].join('|');
  anchorBtn.setAttribute('aria-expanded', 'true');
  anchorBtn.classList.add('open');
  delete anchorBtn.dataset.tip;
  deps.hideTip();

  const r = anchorBtn.getBoundingClientRect();
  const winW = window.innerWidth || document.documentElement?.clientWidth || 1280;
  const popW = pop.offsetWidth || 356;
  const popH = pop.offsetHeight || 168;
  const left = Math.max(8, Math.min(r.right - popW, winW - popW - 8));
  const top = Math.max(8, r.top - popH - 10);
  pop.style.left = `${Math.round(left)}px`;
  pop.style.top = `${Math.round(top)}px`;
}

export function handleHandoffLampClick(
  store: WorkbenchPopoversStore,
  deps: WorkbenchPopoversDeps,
  lampBtn: HTMLButtonElement,
): void {
  deps.hideTip();
  const state = deps.getState();
  if (state?.checkpoint && isSessionDegraded(state.checkpoint).degraded) {
    store.handoffClickedInCurrentRun = true;
  }
  if (store.latestActiveLessonSuggestion?.evidenceKey) {
    store.seenLessonKeys.add(store.latestActiveLessonSuggestion.evidenceKey);
  }
  if (store.handoffPopoverOpen && store.handoffPopoverEl) {
    closeHandoffPopover(store, deps);
  } else {
    closeModePopover(store, deps.root);
    closeApprovalPopover(store, deps.root);
    closeQueueMoreMenu(store, deps.root);
    deps.closeSidebarMenu();
    store.handoffPopoverOpen = true;
    renderHandoffPopover(store, deps, lampBtn);
  }
  deps.render();
}

export function syncHandoffLampRail(params: {
  store: WorkbenchPopoversStore;
  deps: WorkbenchPopoversDeps;
  checkpoint: TaskCheckpoint | null;
  viewingSubagent: SubagentSummaryRecord | null;
  handoffLampRail: HTMLElement;
  handoffLampBtn: HTMLButtonElement;
}): void {
  const { store, deps, checkpoint: cp, viewingSubagent, handoffLampRail, handoffLampBtn } = params;
  const handoffSessionId = cp?.sessionId ?? null;
  const isTaskInProgressForHandoff = Boolean(
    cp &&
      cp.state !== 'COMPLETED' &&
      cp.state !== 'IDLE' &&
      cp.state !== 'FAILED' &&
      cp.state !== 'STOPPING',
  );
  if (handoffSessionId !== store.lastHandoffSessionId) {
    store.lastHandoffSessionId = handoffSessionId;
    store.handoffClickedInCurrentRun = false;
    if (store.handoffPopoverOpen) closeHandoffPopover(store, deps);
  } else if (!store.lastHandoffTaskWasActive && isTaskInProgressForHandoff) {
    store.handoffClickedInCurrentRun = false;
    if (store.handoffPopoverOpen) closeHandoffPopover(store, deps);
  }
  store.lastHandoffTaskWasActive = isTaskInProgressForHandoff;

  const lampState = cp && !viewingSubagent ? resolveLampSuggestions(store, cp) : null;
  const showHandoffSection = Boolean(lampState?.showHandoff);
  const showLessonSection = Boolean(lampState?.showLesson);
  store.latestActiveLessonSuggestion = showLessonSection && lampState ? lampState.lesson : null;
  const showHandoffLamp = Boolean(
    cp && !viewingSubagent && (showHandoffSection || showLessonSection),
  );
  handoffLampRail.hidden = !showHandoffLamp;
  if (showHandoffLamp && cp && lampState) {
    const handoffDeg = lampState.deg;
    const ttftPart = handoffDeg?.avgTtftMs
      ? ` · 平均首字延迟 ${(handoffDeg.avgTtftMs / 1000).toFixed(1)}s`
      : '';
    const lampTip =
      showLessonSection && showHandoffSection && handoffDeg
        ? `这次对话中存在可存储的经验 · 且会话较长（${handoffDeg.reason}${ttftPart}），点击查看建议`
        : showLessonSection
          ? `这次对话中存在可存储的经验（${lampState.lesson.detailText.replace(/。$/, '')}）· 点击选择保存到本项目 AGENTS.md 或用户经验库`
          : `会话较长（${handoffDeg?.reason ?? ''}${ttftPart}）· 点击查看新会话接续优化建议`;
    const lampAriaLabel =
      showLessonSection && showHandoffSection
        ? '会话优化与经验沉淀建议'
        : showLessonSection
          ? '可存储经验提示'
          : '会话接续优化建议';
    handoffLampBtn.setAttribute('aria-label', lampAriaLabel);
    handoffLampBtn.dataset.handoffTip = lampTip;
    if (store.handoffPopoverOpen) {
      delete handoffLampBtn.dataset.tip;
    } else {
      handoffLampBtn.dataset.tip = lampTip;
    }
    handoffLampBtn.classList.toggle('open', store.handoffPopoverOpen);
    const shouldPulseLamp =
      !store.handoffPopoverOpen &&
      ((showHandoffSection && isTaskInProgressForHandoff) ||
        (showLessonSection && !store.seenLessonKeys.has(lampState.lesson.evidenceKey)));
    handoffLampBtn.classList.toggle('is-pulsing', shouldPulseLamp);
    handoffLampBtn.setAttribute('aria-expanded', String(store.handoffPopoverOpen));

    const activeLampMode: PermissionMode = getEffectiveComposerMode(store, deps.getState());
    const activeLampLessonSave =
      store.lessonSaveInFlight?.sessionId === cp.sessionId
        ? store.lessonSaveInFlight.target
        : '';
    const nextPopoverSig = [
      cp.sessionId,
      cp.round,
      showHandoffSection ? 1 : 0,
      handoffDeg?.injectedKiB ?? 0,
      handoffDeg?.avgTtftMs ?? '',
      store.handoffInFlight ? 1 : 0,
      showLessonSection ? 1 : 0,
      lampState.lesson.evidenceKey,
      lampState.lesson.recovered ? 1 : 0,
      activeLampLessonSave,
      activeLampMode,
    ].join('|');
    if (
      store.handoffPopoverOpen &&
      (!store.handoffPopoverEl ||
        !store.handoffPopoverEl.isConnected ||
        nextPopoverSig !== store.lastHandoffPopoverSig)
    ) {
      renderHandoffPopover(store, deps, handoffLampBtn);
    }
  } else {
    handoffLampBtn.classList.remove('open', 'is-pulsing');
    delete handoffLampBtn.dataset.tip;
    delete handoffLampBtn.dataset.handoffTip;
    if (deps.getActiveTipTarget() === handoffLampBtn) {
      deps.hideTip();
    }
    if (store.handoffPopoverOpen) {
      closeHandoffPopover(store, deps);
    }
  }
}
