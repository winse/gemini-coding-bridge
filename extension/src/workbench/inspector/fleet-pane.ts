import { formatDurationMs } from '../../activity/model';
import { formatElapsedDuration } from '../../sidepanel/feedback-model';
import {
  BackgroundJobRecord,
  SubagentSummaryRecord,
  TaskCheckpoint,
} from '../../storage/indexeddb';
import {
  clampConcurrency,
  MAX_WORKER_CONCURRENCY,
  MIN_WORKER_CONCURRENCY,
} from '../../storage/preferences';
import { renderSafeMarkdown } from '../markdown';
import {
  el,
  formatSubagentStatus,
  renderDiffLines,
  ROLE_LABELS,
} from './dom-helpers';

export interface FleetInspectorPaneContext {
  subagents: SubagentSummaryRecord[];
  bgJobs: BackgroundJobRecord[];
  workerPoolStatus: TaskCheckpoint['workerPoolStatus'] | undefined;
  maxConcurrentWorkers: number | undefined;
  selectedSubagentId: string | null;
  subagentSteerDraft: string;
  highlightedFleetKey: string | null;
  onSelectSubagent: (subagentId: string | null, shouldRender: boolean) => void;
  onSteerDraftChange: (draft: string) => void;
  onSubmitSubagentSteer: (subagentId: string) => Promise<void> | void;
  onUpdateMaxConcurrentWorkers: (limit: number) => Promise<void> | void;
  stopSubagent?: (subagentId: string) => Promise<void>;
  discardSubagentWorktree?: (subagentId: string) => Promise<void>;
  applySubagentWorktree?: (subagentId: string) => Promise<string[]>;
  stopBackgroundJob?: (jobId: string) => Promise<void>;
  showToast: (message: string) => void;
}

function formatJobByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatRelativeAgeShort(ageMs: number): string {
  const safeMs = Math.max(0, ageMs);
  if (safeMs < 2_000) return '刚刚';
  const secs = Math.floor(safeMs / 1000);
  if (secs < 60) return `${secs}s 前`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m ${secs % 60}s 前`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h ${mins % 60}m 前`;
}

function formatBackgroundJobLogText(job: BackgroundJobRecord): string {
  const out = job.stdout.trim();
  const err = job.stderr.trim();
  if (out && err) {
    return `${out}\n\n[STDERR]\n${err}`.slice(-4000);
  }
  return (out || err).slice(-4000);
}

function buildRunningJobProgressCopy(
  job: BackgroundJobRecord,
  nowMs: number,
): {
  idPrefixText: string;
  bytesText: string;
  progressText: string;
  logStatText: string;
  logBodyText: string;
  isEmptyLog: boolean;
} {
  const isRunning = job.status === 'running';
  const totalBytes =
    Math.max(job.totalStdoutBytes ?? 0, job.stdoutCursor, job.stdout.length) +
    Math.max(job.totalStderrBytes ?? 0, job.stderrCursor, job.stderr.length);
  const idParts = [job.jobId];
  if (typeof job.pid === 'number' && job.pid > 0) {
    idParts.push(`PID ${job.pid}`);
  }

  let progressText: string;
  if (isRunning) {
    if (job.statusMessage) {
      progressText = job.statusMessage;
    } else if (job.lastOutputAtMs) {
      const silenceMs = Math.max(0, nowMs - job.lastOutputAtMs);
      progressText =
        silenceMs >= 15_000
          ? `最后输出 ${formatRelativeAgeShort(silenceMs)} · 进程仍在运行`
          : `实时输出中 · 最近更新 ${formatRelativeAgeShort(silenceMs)}`;
    } else if (job.lastPolledAtMs || (job.pollCount ?? 0) > 0) {
      const polls = job.pollCount ?? 1;
      progressText = `心跳正常（已轮询 ${polls} 次）· 暂未收到输出`;
    } else {
      progressText = '进程已启动 · 正在建立实时日志流...';
    }
  } else {
    progressText =
      job.status === 'completed'
        ? '后台命令已正常退出'
        : job.status === 'failed'
          ? job.statusMessage || `后台命令执行失败 (exit ${job.exitCode ?? -1})`
          : job.statusMessage || '后台命令已终止';
  }

  const combinedOut = formatBackgroundJobLogText(job);
  const lineCount = combinedOut ? combinedOut.split('\n').length : 0;
  const logStatText = combinedOut
    ? isRunning
      ? `实时日志 · ${lineCount} 行`
      : `输出 · ${lineCount} 行`
    : isRunning
      ? '等待输出'
      : '无输出';
  const logBodyText =
    combinedOut ||
    (isRunning
      ? '暂未收到 stdout / stderr 输出；部分脚本、Docker 或构建工具会缓冲输出，收到新日志后将自动在此实时刷新。'
      : '（命令已结束，未产生标准输出或错误输出）');

  return {
    idPrefixText: `${idParts.join(' · ')} · `,
    bytesText: totalBytes > 0 ? ` · 输出 ${formatJobByteSize(totalBytes)}` : '',
    progressText,
    logStatText,
    logBodyText,
    isEmptyLog: !combinedOut,
  };
}

/**
 * Patches live text fields (logs, byte counter, heartbeat) of already-mounted running job cards
 * in-place without destroying the Fleet pane DOM, preserving animations, scroll, and button clicks.
 * Returns `false` if any running job card is missing so the caller can perform a full rebuild.
 */
export function patchRunningBackgroundJobsInPlace(
  container: HTMLElement,
  bgJobs: readonly BackgroundJobRecord[],
): boolean {
  const nowMs = Date.now();
  for (const job of bgJobs) {
    if (job.status !== 'running') continue;
    const card = container.querySelector<HTMLElement>(
      `[data-testid="wb-bg-job-card-${job.jobId}"]`,
    );
    if (!card) return false;

    const copy = buildRunningJobProgressCopy(job, nowMs);

    const idMetaEl = card.querySelector<HTMLElement>('[data-role="job-id-meta"]');
    if (idMetaEl && idMetaEl.textContent !== copy.idPrefixText) {
      idMetaEl.textContent = copy.idPrefixText;
    }

    const bytesEl = card.querySelector<HTMLElement>('[data-role="job-bytes"]');
    if (bytesEl && bytesEl.textContent !== copy.bytesText) {
      bytesEl.textContent = copy.bytesText;
    }

    const progressTextEl = card.querySelector<HTMLElement>('.wb-bg-job-progress-text');
    if (progressTextEl && progressTextEl.textContent !== copy.progressText) {
      progressTextEl.textContent = copy.progressText;
    }

    const statEl = card.querySelector<HTMLElement>('.wb-bg-job-log-stat');
    if (statEl && statEl.textContent !== copy.logStatText) {
      statEl.textContent = copy.logStatText;
    }

    const logPre = card.querySelector<HTMLElement>(
      `[data-testid="wb-bg-job-log-${job.jobId}"]`,
    );
    if (!logPre) return false;
    const wasAtBottom = logPre.scrollHeight - logPre.scrollTop - logPre.clientHeight <= 24;
    logPre.classList.toggle('is-empty', copy.isEmptyLog);
    if (logPre.textContent !== copy.logBodyText) {
      logPre.textContent = copy.logBodyText;
      if (wasAtBottom) {
        logPre.scrollTop = logPre.scrollHeight;
      }
    }
  }
  return true;
}

export function renderFleetInspectorPane(
  container: HTMLElement,
  ctx: FleetInspectorPaneContext,
): void {
  const { subagents, bgJobs, workerPoolStatus: pool } = ctx;
  const selectedSub = ctx.selectedSubagentId
    ? (subagents.find((s) => s.subagentId === ctx.selectedSubagentId) ?? null)
    : null;

  if (ctx.selectedSubagentId && !selectedSub) {
    ctx.onSelectSubagent(null, false);
  }

  if (selectedSub) {
    const detail = el('div', 'wb-subagent-detail');
    detail.dataset.testid = 'wb-subagent-detail';

    const navBar = el('div', 'wb-row');
    const backBtn = el('button', 'wb-btn wb-btn-ghost', '← 返回并行总览');
    backBtn.type = 'button';
    backBtn.dataset.testid = 'wb-subagent-back';
    backBtn.addEventListener('click', () => {
      ctx.onSelectSubagent(null, true);
    });

    const navRight = el('div', 'wb-composer-left');
    const st = formatSubagentStatus(selectedSub.status);
    navRight.appendChild(el('span', st.badgeClass, st.label));
    if (
      (selectedSub.status === 'running' ||
        selectedSub.status === 'queued' ||
        selectedSub.status === 'waiting_approval') &&
      ctx.stopSubagent
    ) {
      const stopSubBtn = el('button', 'wb-btn wb-btn-danger', '终止子代理');
      stopSubBtn.type = 'button';
      stopSubBtn.dataset.testid = 'wb-btn-stop-subagent';
      stopSubBtn.addEventListener('click', () => {
        void ctx
          .stopSubagent!(selectedSub.subagentId)
          .then(() => ctx.showToast(`已终止子代理 @${selectedSub.subagentId}`))
          .catch((err) => ctx.showToast(err instanceof Error ? err.message : String(err)));
      });
      navRight.appendChild(stopSubBtn);
    }
    navBar.append(backBtn, navRight);
    detail.appendChild(navBar);

    // Identity & Scope Card
    const metaCard = el('div', 'wb-fleet-card');
    const titleRow = el('div', 'wb-subagent-row-title-wrap');
    titleRow.append(
      el('span', st.dotClass),
      el('span', 'wb-role-tag', ROLE_LABELS[selectedSub.role]),
      el('strong', undefined, selectedSub.title),
      el('span', 'wb-subagent-handle', `@${selectedSub.subagentId}`),
    );
    metaCard.appendChild(titleRow);

    const scopeInfo: string[] = [
      `轮次 R${selectedSub.round}/${selectedSub.maxRounds}`,
      selectedSub.isolation === 'worktree' ? 'Git Worktree 隔离副本' : '共享工作区路径租约',
    ];
    if (selectedSub.scopePaths && selectedSub.scopePaths.length > 0) {
      scopeInfo.push(`授权路径: ${selectedSub.scopePaths.join(', ')}`);
    }
    metaCard.appendChild(el('div', 'wb-muted', scopeInfo.join(' · ')));
    if (selectedSub.currentActivity) {
      metaCard.appendChild(el('div', 'wb-subagent-activity-line', selectedSub.currentActivity));
    }
    if (
      selectedSub.errorMessage &&
      (selectedSub.status === 'failed' ||
        selectedSub.status === 'paused' ||
        selectedSub.status === 'stopped') &&
      selectedSub.errorMessage !== selectedSub.currentActivity
    ) {
      metaCard.appendChild(el('div', 'wb-badge-err', selectedSub.errorMessage));
    }
    detail.appendChild(metaCard);

    // Git Worktree Diff & Apply Card
    if (
      selectedSub.isolation === 'worktree' &&
      (selectedSub.worktreeWorkspaceId || selectedSub.worktreeDiff)
    ) {
      const wtCard = el('div', 'wb-fleet-card');
      const wtHead = el('div', 'wb-row');
      wtHead.appendChild(
        el('strong', undefined, `Worktree 隔离变更 (${selectedSub.modifiedFiles.length})`),
      );
      if (selectedSub.worktreeApplied) {
        wtHead.appendChild(el('span', 'wb-badge-ok', '✓ 已合入主工作区'));
      } else if (selectedSub.worktreeDiscarded) {
        wtHead.appendChild(el('span', 'wb-status-tag', '已丢弃副本'));
      } else if (selectedSub.worktreeWorkspaceId) {
        const wtBtns = el('div', 'wb-composer-left');
        if (ctx.discardSubagentWorktree) {
          const discardBtn = el('button', 'wb-btn wb-btn-danger', '丢弃副本');
          discardBtn.type = 'button';
          discardBtn.dataset.testid = 'wb-btn-discard-worktree';
          discardBtn.addEventListener('click', () => {
            void ctx
              .discardSubagentWorktree!(selectedSub.subagentId)
              .then(() =>
                ctx.showToast(`已丢弃并清理 @${selectedSub.subagentId} 的独立 Worktree 副本。`),
              )
              .catch((err) =>
                ctx.showToast(`清理失败：${err instanceof Error ? err.message : String(err)}`),
              );
          });
          wtBtns.appendChild(discardBtn);
        }
        if (ctx.applySubagentWorktree) {
          const applyBtn = el('button', 'wb-btn wb-btn-primary', '合入主工作区');
          applyBtn.type = 'button';
          applyBtn.dataset.testid = 'wb-btn-apply-worktree';
          applyBtn.disabled = selectedSub.modifiedFiles.length === 0;
          applyBtn.addEventListener('click', () => {
            void ctx
              .applySubagentWorktree!(selectedSub.subagentId)
              .then((files) =>
                ctx.showToast(
                  `已将 @${selectedSub.subagentId} 的 ${files.length} 个文件合入主工作区（支持 /undo 回滚）。`,
                ),
              )
              .catch((err) =>
                ctx.showToast(`合入失败：${err instanceof Error ? err.message : String(err)}`),
              );
          });
          wtBtns.appendChild(applyBtn);
        }
        wtHead.appendChild(wtBtns);
      }
      wtCard.appendChild(wtHead);

      if (selectedSub.modifiedFiles.length > 0) {
        const fileRow = el('div', 'wb-composer-left');
        for (const f of selectedSub.modifiedFiles) {
          fileRow.appendChild(el('span', 'md-file-mention', f));
        }
        wtCard.appendChild(fileRow);
      }
      if (selectedSub.worktreeDiff) {
        renderDiffLines(wtCard, selectedSub.worktreeDiff);
      } else {
        wtCard.appendChild(el('div', 'wb-muted', '该 Worktree 尚未产生未提交文件差异。'));
      }
      detail.appendChild(wtCard);
    }

    // Final / Partial Summary Card
    if (selectedSub.summary) {
      const sumCard = el('div', 'wb-fleet-card');
      sumCard.appendChild(el('div', 'wb-sec-label', '子代理产出结论'));
      const mdBox = el('div');
      renderSafeMarkdown(mdBox, selectedSub.summary);
      sumCard.appendChild(mdBox);
      detail.appendChild(sumCard);
    }

    // Isolated Transcript & Tool Calls
    const traceCard = el('div', 'wb-fleet-card');
    traceCard.appendChild(
      el('div', 'wb-sec-label', `独立执行轨迹 (${selectedSub.logs.length} 条记录)`),
    );
    if (selectedSub.logs.length === 0) {
      traceCard.appendChild(el('div', 'wb-muted', '暂无工具调用记录。'));
    } else {
      const logList = el('div', 'wb-subagent-log-list');
      for (const lg of selectedSub.logs.slice(-12)) {
        const line = el('div', 'wb-subagent-log-item');
        line.append(
          el('span', 'wb-tool-name', lg.toolName ?? lg.kind),
          el('span', 'wb-subagent-log-text', `R${lg.round} · ${lg.summary}`),
        );
        logList.appendChild(line);
      }
      traceCard.appendChild(logList);
    }
    detail.appendChild(traceCard);

    // Targeted @subagent Steer / Follow-up Box
    const steerBox = el('div', 'wb-subagent-steer-box');
    const steerInput = el('input', 'wb-subagent-steer-input') as HTMLInputElement;
    steerInput.type = 'text';
    steerInput.dataset.testid = 'wb-subagent-steer-input';
    steerInput.value = ctx.subagentSteerDraft;
    steerInput.placeholder = `向 @${selectedSub.subagentId} 发送追加或纠偏指令...`;
    steerInput.addEventListener('input', () => {
      ctx.onSteerDraftChange(steerInput.value);
    });
    steerInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        void ctx.onSubmitSubagentSteer(selectedSub.subagentId);
      }
    });

    const steerBtn = el('button', 'wb-btn wb-btn-primary', '发送 →');
    steerBtn.type = 'button';
    steerBtn.dataset.testid = 'wb-subagent-steer-submit';
    steerBtn.addEventListener('click', () => {
      void ctx.onSubmitSubagentSteer(selectedSub.subagentId);
    });
    steerBox.append(steerInput, steerBtn);
    detail.appendChild(steerBox);

    container.appendChild(detail);
    return;
  }

  // Overview Mode
  const workingSubs = subagents.filter(
    (s) => s.status === 'running' || s.status === 'queued' || s.status === 'waiting_approval',
  ).length;
  const doneSubs = subagents.filter((s) => s.status === 'completed').length;
  const runningJobs = bgJobs.filter((j) => j.status === 'running').length;

  const summaryStrip = el('div', 'wb-fleet-card');
  summaryStrip.dataset.testid = 'wb-fleet-summary';
  const sumTop = el('div', 'wb-row');
  sumTop.append(
    el('strong', undefined, '并行子代理与后台作业'),
    el(
      'span',
      'wb-muted',
      pool
        ? `并发槽位 ${pool.activeWorkers}/${pool.maxConcurrency}${pool.degradedSerial ? ' (串行保护)' : ''}`
        : '并发上限 3',
    ),
  );
  const metricsRow = el('div', 'wb-fleet-metrics');
  metricsRow.append(
    el('span', 'wb-fleet-metric', `${workingSubs} 子代理运行中`),
    el('span', 'wb-fleet-metric', `${doneSubs} 已完成`),
    el('span', 'wb-fleet-metric', `${runningJobs} 后台作业`),
  );
  const limitRow = el('div', 'wb-row');
  limitRow.appendChild(el('span', 'wb-muted', '后台并发标签上限'));
  const limitPos = el('span', 'wb-conc-pos');
  limitPos.dataset.testid = 'wb-concurrency-pos';
  limitRow.appendChild(limitPos);

  const currentLimit = clampConcurrency(
    ctx.maxConcurrentWorkers ?? pool?.maxConcurrency ?? 3,
  );
  const sliderWrap = el('div', 'wb-conc-slider-wrap');
  sliderWrap.dataset.testid = 'wb-concurrency-slider-wrap';

  const slider = document.createElement('input');
  slider.type = 'range';
  slider.className = 'wb-conc-slider';
  slider.min = String(MIN_WORKER_CONCURRENCY);
  slider.max = String(MAX_WORKER_CONCURRENCY);
  slider.step = '1';
  slider.value = String(currentLimit);
  slider.dataset.testid = 'wb-concurrency-slider';
  slider.setAttribute('aria-label', '后台并发标签上限');

  const ticksRow = el('div', 'wb-conc-ticks');
  const tickValues = [1, 4, 8, 12, 16] as const;
  const tickButtons: Array<{ value: number; btn: HTMLButtonElement }> = [];

  const syncSliderVisual = (val: number): void => {
    const clamped = clampConcurrency(val);
    const ratio =
      (clamped - MIN_WORKER_CONCURRENCY) / (MAX_WORKER_CONCURRENCY - MIN_WORKER_CONCURRENCY);
    slider.style.setProperty(
      '--wb-slider-pct',
      `calc(7px + (100% - 14px) * ${ratio.toFixed(6)})`,
    );
    slider.title = `后台并发标签上限 ${clamped} / ${MAX_WORKER_CONCURRENCY}`;
    limitPos.textContent = `当前 ${clamped} / ${MAX_WORKER_CONCURRENCY}`;
    for (const item of tickButtons) {
      item.btn.classList.toggle('active', item.value === clamped);
    }
  };

  for (const n of tickValues) {
    const tb = el('button', 'wb-conc-tick', String(n));
    tb.type = 'button';
    tb.dataset.testid = `wb-concurrency-tick-${n}`;
    tb.title = `后台并发标签上限 ${n}`;
    const ratio =
      (n - MIN_WORKER_CONCURRENCY) / (MAX_WORKER_CONCURRENCY - MIN_WORKER_CONCURRENCY);
    if (n === MIN_WORKER_CONCURRENCY) {
      tb.dataset.edge = 'start';
      tb.style.left = '0%';
    } else if (n === MAX_WORKER_CONCURRENCY) {
      tb.dataset.edge = 'end';
      tb.style.left = '100%';
    } else {
      tb.style.left = `calc(7px + (100% - 14px) * ${ratio.toFixed(6)})`;
    }
    tb.addEventListener('click', () => {
      slider.value = String(n);
      syncSliderVisual(n);
      void ctx.onUpdateMaxConcurrentWorkers(n);
    });
    ticksRow.appendChild(tb);
    tickButtons.push({ value: n, btn: tb });
  }

  slider.addEventListener('input', () => {
    syncSliderVisual(Number(slider.value));
  });
  slider.addEventListener('change', () => {
    const nextLimit = clampConcurrency(Number(slider.value));
    slider.value = String(nextLimit);
    syncSliderVisual(nextLimit);
    void ctx.onUpdateMaxConcurrentWorkers(nextLimit);
  });

  syncSliderVisual(currentLimit);
  sliderWrap.append(slider, ticksRow);

  summaryStrip.append(sumTop, metricsRow, limitRow, sliderWrap);
  container.appendChild(summaryStrip);

  // Section 1: Subagents
  const subSecLabel = el('div', 'wb-sec-label');
  subSecLabel.append(
    el('span', undefined, `子代理实例 (${subagents.length})`),
    el('span', 'wb-muted', subagents.length > 0 ? '点击查看独立轨迹' : ''),
  );
  container.appendChild(subSecLabel);

  if (subagents.length === 0) {
    container.appendChild(
      el(
        'div',
        'wb-muted',
        '主代理调用 spawn_subagents 后，将在此实时展示各路子代理进度与产出。',
      ),
    );
  } else {
    for (const sub of subagents) {
      const st = formatSubagentStatus(sub.status);
      const card = el(
        'button',
        `wb-fleet-sub-card ${ctx.highlightedFleetKey === `sub:${sub.subagentId}` ? 'is-jump-target' : ''}`.trim(),
      );
      card.type = 'button';
      card.dataset.testid = `wb-inspector-sub-${sub.subagentId}`;
      card.dataset.subagentId = sub.subagentId;

      const top = el('div', 'wb-row');
      const left = el('div', 'wb-subagent-row-title-wrap');
      left.append(
        el('span', st.dotClass),
        el('span', 'wb-role-tag', ROLE_LABELS[sub.role]),
        el('strong', 'wb-subagent-title', sub.title),
      );
      top.append(left, el('span', st.badgeClass, st.label));

      const mid = el(
        'div',
        'wb-muted',
        `@${sub.subagentId} · R${sub.round}/${sub.maxRounds} · ${
          sub.isolation === 'worktree'
            ? sub.worktreeApplied
              ? 'Worktree 已合入'
              : 'Worktree 隔离'
            : '共享工作区'
        }`,
      );

      const bottomText = (sub.summary ?? sub.currentActivity ?? '').replace(/\s+/g, ' ').trim();
      const bottom = el('div', 'wb-subagent-row-sub', bottomText || '正在等待响应...');

      card.append(top, mid, bottom);
      card.addEventListener('click', () => {
        ctx.onSelectSubagent(sub.subagentId, true);
      });
      container.appendChild(card);
    }
  }

  // Section 2: Background Jobs (`start_job`)
  const jobSecLabel = el('div', 'wb-sec-label');
  jobSecLabel.appendChild(el('span', undefined, `后台异步命令 (${bgJobs.length})`));
  container.appendChild(jobSecLabel);

  if (bgJobs.length === 0) {
    container.appendChild(
      el(
        'div',
        'wb-muted',
        '长耗时编译、测试或第三方 CLI 通过 start_job 启动后在此后台流式输出。',
      ),
    );
  } else {
    const nowMs = Date.now();
    for (const job of bgJobs) {
      const jCard = el(
        'div',
        `wb-fleet-card ${ctx.highlightedFleetKey === `job:${job.jobId}` ? 'is-jump-target' : ''}`.trim(),
      );
      jCard.dataset.testid = `wb-bg-job-card-${job.jobId}`;
      jCard.dataset.jobId = job.jobId;

      const jTop = el('div', 'wb-row');
      jTop.appendChild(el('span', 'wb-tool-name wb-bg-job-cmd', `$ ${job.commandLine}`));

      const jRight = el('div', 'wb-composer-left');
      if (job.folderLabel) {
        jRight.appendChild(el('span', 'wb-role-tag', job.folderLabel));
      }
      if (job.compactionLabel) {
        jRight.appendChild(el('span', 'wb-role-tag', job.compactionLabel));
      }
      if (job.status === 'running') {
        jRight.appendChild(el('span', 'wb-status-tag active', '运行中'));
        if (ctx.stopBackgroundJob) {
          const stopJobBtn = el('button', 'wb-btn wb-btn-danger', '终止');
          stopJobBtn.type = 'button';
          stopJobBtn.dataset.testid = `wb-btn-stop-job-${job.jobId}`;
          stopJobBtn.addEventListener('click', () => {
            void ctx
              .stopBackgroundJob!(job.jobId)
              .then(() => ctx.showToast(`已终止后台作业 ${job.jobId}`))
              .catch((err) => ctx.showToast(err instanceof Error ? err.message : String(err)));
          });
          jRight.appendChild(stopJobBtn);
        }
      } else if (job.status === 'completed') {
        jRight.appendChild(el('span', 'wb-badge-ok', `exit ${job.exitCode ?? 0}`));
      } else if (job.status === 'failed') {
        jRight.appendChild(el('span', 'wb-badge-err', `exit ${job.exitCode ?? -1}`));
      } else {
        jRight.appendChild(el('span', 'wb-status-tag', '已终止'));
      }
      jTop.appendChild(jRight);
      jCard.appendChild(jTop);

      const isRunning = job.status === 'running';
      const liveDurationMs = isRunning
        ? Math.max(job.durationMs, Math.max(0, nowMs - job.startedAtMs))
        : job.durationMs;
      const copy = buildRunningJobProgressCopy(job, nowMs);

      const metaRow = el('div', 'wb-muted wb-bg-job-meta');
      const idMetaSpan = el('span', undefined, copy.idPrefixText);
      idMetaSpan.dataset.role = 'job-id-meta';
      metaRow.appendChild(idMetaSpan);

      const durSpan = el(
        'span',
        'wb-bg-job-elapsed',
        isRunning
          ? `已耗时 ${formatElapsedDuration(liveDurationMs)}`
          : `耗时 ${formatDurationMs(job.durationMs)}`,
      );
      if (isRunning) {
        durSpan.dataset.liveElapsedStart = String(job.startedAtMs);
        durSpan.dataset.liveElapsedPrefix = '已耗时 ';
      }
      metaRow.appendChild(durSpan);

      const bytesSpan = el('span', undefined, copy.bytesText);
      bytesSpan.dataset.role = 'job-bytes';
      metaRow.appendChild(bytesSpan);
      jCard.appendChild(metaRow);

      // Always render a live progress / heartbeat strip so the user knows the job is alive
      const progressRow = el('div', 'wb-bg-job-progress');
      progressRow.dataset.testid = `wb-bg-job-progress-${job.jobId}`;
      const progressLeft = el('span', 'wb-bg-job-progress-left');
      if (isRunning) {
        progressLeft.appendChild(el('span', 'wb-dot dot-running pulse'));
      }
      progressLeft.appendChild(el('span', 'wb-bg-job-progress-text', copy.progressText));
      progressRow.appendChild(progressLeft);
      progressRow.appendChild(el('span', 'wb-muted wb-bg-job-log-stat', copy.logStatText));
      jCard.appendChild(progressRow);

      // Always render the log viewport (never blank!)
      const logPre = el(
        'pre',
        `wb-pre wb-bg-job-pre ${copy.isEmptyLog ? 'is-empty' : ''}`.trim(),
        copy.logBodyText,
      );
      logPre.dataset.testid = `wb-bg-job-log-${job.jobId}`;
      logPre.dataset.jobRunning = isRunning ? '1' : '0';
      jCard.appendChild(logPre);

      container.appendChild(jCard);
    }
  }
}
