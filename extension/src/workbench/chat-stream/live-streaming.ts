import { collapseRepeatedStatusText } from '../../adapter/common/display';
import { getPlatformDescriptor } from '../../platform/registry';
import {
  extractStreamingGcbPreview,
  filterStreamingGcbFence,
} from '../../protocol/streaming-filter';
import { formatElapsedDuration } from '../../sidepanel/feedback-model';
import {
  BackgroundJobRecord,
  SubagentSummaryRecord,
  TaskCheckpoint,
} from '../../storage/indexeddb';
import { createGeminiThinkingLoader, createWorkbenchIcon } from '../icons';
import { el, fleetJumpTargetKey, FleetJumpTarget } from '../inspector';
import { OptimisticPendingSend } from '../optimistic-send';
import { renderSafeMarkdown } from '../markdown';
import { hashStringFast, KeyedChildDescriptor } from '../stream-reconcile';
import { ChatStreamRenderContext } from './types';

export function dedupeStreamingWaitAiProse(rawVisibleText: string): string {
  if (!rawVisibleText) return rawVisibleText;
  const lines = rawVisibleText.replace(/\r\n/g, '\n').split('\n');
  const deduped: string[] = [];
  let inFence = false;
  let prevBulletNorm: string | null = null;
  for (const line of lines) {
    if (/^[ \t]*```/.test(line)) {
      inFence = !inFence;
      prevBulletNorm = null;
      deduped.push(line);
      continue;
    }
    if (inFence) {
      deduped.push(line);
      continue;
    }
    const trimmed = line.trim();
    if (!trimmed) {
      deduped.push(line);
      continue;
    }
    const bulletMatch = trimmed.match(/^[-*]\s+(.+)$/);
    if (bulletMatch) {
      const bulletNorm = bulletMatch[1]!.replace(/\s+/g, ' ').trim();
      if (bulletNorm && bulletNorm === prevBulletNorm) {
        continue;
      }
      prevBulletNorm = bulletNorm;
      deduped.push(line);
      continue;
    }
    prevBulletNorm = null;
    deduped.push(line);
  }
  let liveVisibleText = deduped.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  if (liveVisibleText && !liveVisibleText.includes('```')) {
    const nonEmpty = liveVisibleText
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    if (nonEmpty.length >= 2) {
      const stripped = nonEmpty.map((l) => l.replace(/^[-*]\s+/, '').trim());
      const first = stripped[0] ?? '';
      if (first.length > 0 && first.length <= 160 && stripped.every((l) => l === first)) {
        liveVisibleText = first;
      }
    }
  }
  return liveVisibleText;
}

export function resolveLiveStatusTaskTarget(
  cp: TaskCheckpoint | null,
  label: string,
  bgJobs: readonly BackgroundJobRecord[],
  subagents: readonly SubagentSummaryRecord[],
): FleetJumpTarget | null {
  if (!cp) return null;
  const isLocalTaskState =
    cp.state === 'WAIT_JOBS' || cp.state === 'WAIT_SUBAGENTS' || cp.state === 'EXECUTE';
  if (!isLocalTaskState) return null;

  const text = `${label} ${cp.currentActivity ?? ''}`;

  // 1. Direct match against any known background job ID
  for (const job of bgJobs) {
    if (text.includes(job.jobId)) {
      return { kind: 'job', jobId: job.jobId };
    }
  }

  // 2. Explicit job-xxx token in label/activity or activeJobId tracked on checkpoint
  const jobIdToken = text.match(/\b(job-[a-zA-Z0-9_-]+)\b/)?.[1];
  if (jobIdToken) {
    const runningJob = [...bgJobs].reverse().find((j) => j.status === 'running');
    if (runningJob) return { kind: 'job', jobId: runningJob.jobId };
    return { kind: 'job', jobId: jobIdToken };
  }
  if (cp.activeJobId && bgJobs.some((j) => j.jobId === cp.activeJobId)) {
    return { kind: 'job', jobId: cp.activeJobId };
  }

  // 3. Explicit subagent ID mentioned in label/activity
  for (const sub of subagents) {
    if (text.includes(sub.subagentId)) {
      return { kind: 'subagent', subagentId: sub.subagentId };
    }
  }

  // 4. Active WAIT_JOBS phase, in-flight job tool call, or job-waiting activity text
  const hasInFlightJobOp = cp.operations.some(
    (o) =>
      o.status === 'IN_FLIGHT' &&
      (o.toolName === 'poll_job' || o.toolName === 'start_job' || o.toolName === 'stop_job'),
  );
  const mentionsBgJob =
    cp.state === 'WAIT_JOBS' ||
    hasInFlightJobOp ||
    /后台命令|后台作业|后台异步命令/.test(text);
  if (mentionsBgJob) {
    const runningJob = [...bgJobs].reverse().find((j) => j.status === 'running');
    const fallbackJob = runningJob ?? bgJobs[bgJobs.length - 1];
    return fallbackJob ? { kind: 'job', jobId: fallbackJob.jobId } : { kind: 'fleet_overview' };
  }

  // 5. Active WAIT_SUBAGENTS phase, in-flight subagent tool call, or subagent activity text
  const hasInFlightSubOp = cp.operations.some(
    (o) =>
      o.status === 'IN_FLIGHT' &&
      (o.toolName === 'spawn_subagents' ||
        o.toolName === 'wait_subagents' ||
        o.toolName === 'followup_subagent' ||
        o.toolName === 'stop_subagent'),
  );
  const mentionsSubagent =
    cp.state === 'WAIT_SUBAGENTS' || hasInFlightSubOp || /子代理/.test(text);
  if (mentionsSubagent) {
    const activeSub = [...subagents]
      .reverse()
      .find(
        (s) =>
          s.status === 'running' || s.status === 'waiting_approval' || s.status === 'queued',
      );
    const fallbackSub = activeSub ?? subagents[subagents.length - 1];
    return fallbackSub
      ? { kind: 'subagent', subagentId: fallbackSub.subagentId }
      : { kind: 'fleet_overview' };
  }

  return null;
}

function extractLatestBackgroundJobLogLine(job: BackgroundJobRecord): string | null {
  const merged = [job.stdout, job.stderr].filter(Boolean).join('\n');
  if (!merged.trim()) return null;
  const lines = merged.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const cleaned = lines[i]!.replace(/\s+/g, ' ').trim();
    if (cleaned) {
      return cleaned.length > 110 ? `${cleaned.slice(0, 107)}…` : cleaned;
    }
  }
  return null;
}

interface LiveJobProgressInfo {
  elapsedStartMs: number | null;
  elapsedText: string | null;
  detailLine: string | null;
  /** Structural signature only (excludes changing log text & elapsed seconds so DOM patches in-place without replaying enter animations). */
  sigPart: string;
}

function buildLiveJobProgressInfo(
  target: FleetJumpTarget | null,
  bgJobs: readonly BackgroundJobRecord[],
  cp: TaskCheckpoint | null,
): LiveJobProgressInfo {
  if (target?.kind === 'job') {
    const job = bgJobs.find((j) => j.jobId === target.jobId);
    if (job) {
      const isRunning = job.status === 'running';
      const liveDurMs = isRunning
        ? Math.max(job.durationMs, Math.max(0, Date.now() - job.startedAtMs))
        : job.durationMs;
      const lastLine = extractLatestBackgroundJobLogLine(job);
      let detailLine: string;
      if (job.statusMessage) {
        detailLine = job.statusMessage;
      } else if (lastLine) {
        detailLine = lastLine;
      } else if (isRunning) {
        const polls = job.pollCount ?? 0;
        detailLine =
          polls > 0
            ? '进程运行中（心跳正常），暂未输出日志 · 点击查看右侧详情'
            : '后台命令运行中，正在等待实时日志输出 · 点击查看右侧详情';
      } else {
        detailLine = `后台命令已结束 (exit ${job.exitCode ?? -1})`;
      }
      return {
        elapsedStartMs: isRunning ? job.startedAtMs : null,
        elapsedText: `已耗时 ${formatElapsedDuration(liveDurMs)}`,
        detailLine,
        sigPart: `job:${job.jobId}|${job.status}|1|1`,
      };
    }
  }

  if (
    cp &&
    (cp.state === 'EXECUTE' || cp.state === 'WAIT_JOBS' || cp.state === 'WAIT_SUBAGENTS') &&
    typeof cp.phaseStartedAtMs === 'number' &&
    cp.phaseStartedAtMs > 0
  ) {
    const elapsedMs = Math.max(0, Date.now() - cp.phaseStartedAtMs);
    return {
      elapsedStartMs: cp.phaseStartedAtMs,
      elapsedText: `已耗时 ${formatElapsedDuration(elapsedMs)}`,
      detailLine: null,
      sigPart: `phase:${cp.state}|0|1`,
    };
  }

  return {
    elapsedStartMs: null,
    elapsedText: null,
    detailLine: null,
    sigPart: '',
  };
}

function patchLiveStatusRowInPlace(
  rootEl: HTMLElement,
  progress: LiveJobProgressInfo,
): boolean {
  let mutated = false;
  if (progress.detailLine !== null) {
    const detailEl = rootEl.querySelector<HTMLElement>('[data-testid="wb-live-status-detail"]');
    if (detailEl && detailEl.textContent !== progress.detailLine) {
      detailEl.textContent = progress.detailLine;
      mutated = true;
    }
  }
  if (progress.elapsedText !== null) {
    const elapsedEl = rootEl.querySelector<HTMLElement>('[data-testid="wb-live-status-elapsed"]');
    if (elapsedEl) {
      if (typeof progress.elapsedStartMs === 'number' && progress.elapsedStartMs > 0) {
        const prevStart = Number(elapsedEl.dataset.liveElapsedStart ?? 0);
        if (!prevStart || Math.abs(prevStart - progress.elapsedStartMs) > 2_000) {
          elapsedEl.dataset.liveElapsedStart = String(progress.elapsedStartMs);
        }
        elapsedEl.dataset.liveElapsedPrefix = '已耗时 ';
        const effectiveStart = Number(elapsedEl.dataset.liveElapsedStart || progress.elapsedStartMs);
        const nextText = `已耗时 ${formatElapsedDuration(Math.max(0, Date.now() - effectiveStart))}`;
        if (elapsedEl.textContent !== nextText) {
          elapsedEl.textContent = nextText;
          mutated = true;
        }
      } else if (elapsedEl.textContent !== progress.elapsedText) {
        delete elapsedEl.dataset.liveElapsedStart;
        elapsedEl.textContent = progress.elapsedText;
        mutated = true;
      }
    }
  }
  return mutated;
}

export function createLiveStatusRow(
  opts: {
    testid: string;
    className: string;
    loaderClass?: string;
    label: string;
    target: FleetJumpTarget | null;
    elapsedStartMs?: number | null;
    elapsedText?: string | null;
    detailLine?: string | null;
  },
  onJumpToFleetTask: (target: FleetJumpTarget) => void,
): HTMLElement {
  const hasDetail = Boolean(opts.detailLine);
  const buildMainLine = (includeArrow: boolean): HTMLElement => {
    const line = el('span', 'wb-live-status-main');
    line.append(
      createGeminiThinkingLoader(opts.loaderClass),
      el('span', 'wb-gemini-status-text is-shimmer', opts.label),
    );
    if (opts.elapsedText) {
      const elapsedEl = el('span', 'wb-live-status-elapsed', opts.elapsedText);
      elapsedEl.dataset.testid = 'wb-live-status-elapsed';
      if (typeof opts.elapsedStartMs === 'number' && opts.elapsedStartMs > 0) {
        elapsedEl.dataset.liveElapsedStart = String(opts.elapsedStartMs);
        elapsedEl.dataset.liveElapsedPrefix = '已耗时 ';
      }
      line.appendChild(elapsedEl);
    }
    if (includeArrow) {
      line.appendChild(createWorkbenchIcon('chevron-right', 'wb-svg-icon wb-live-status-arrow'));
    }
    return line;
  };

  if (opts.target) {
    const target = opts.target;
    const btn = el(
      'button',
      `${opts.className} wb-live-status-clickable ${hasDetail ? 'has-detail' : ''}`.trim(),
    );
    btn.type = 'button';
    btn.dataset.testid = opts.testid;
    btn.dataset.jumpTarget = fleetJumpTargetKey(target) ?? 'fleet';
    btn.title =
      target.kind === 'job'
        ? `点击定位到右侧「任务」面板中的 ${target.jobId}`
        : target.kind === 'subagent'
          ? `点击定位到右侧「任务」面板中的子代理 @${target.subagentId}`
          : '点击打开右侧「任务」面板查看运行中任务';
    btn.appendChild(buildMainLine(true));
    if (opts.detailLine) {
      const detailEl = el('span', 'wb-live-status-detail', opts.detailLine);
      detailEl.dataset.testid = 'wb-live-status-detail';
      btn.appendChild(detailEl);
    }
    btn.addEventListener('click', () => {
      onJumpToFleetTask(target);
    });
    return btn;
  }

  const row = el('div', `${opts.className} ${hasDetail ? 'has-detail' : ''}`.trim());
  row.dataset.testid = opts.testid;
  row.appendChild(buildMainLine(false));
  if (opts.detailLine) {
    const detailEl = el('span', 'wb-live-status-detail', opts.detailLine);
    detailEl.dataset.testid = 'wb-live-status-detail';
    row.appendChild(detailEl);
  }
  return row;
}

export function appendLiveStreamingTailDescriptor(
  streamDescriptors: KeyedChildDescriptor[],
  ctx: ChatStreamRenderContext,
  optimisticPrimaryEntry: OptimisticPendingSend | null,
): void {
  const { checkpoint: cp, bgJobs, subagents, isAutoSending, isBoundConversationMismatch } = ctx;
  const livePlatformShort = getPlatformDescriptor(cp?.platform ?? ctx.currentPlatform).shortLabel;
  const liveStreamFiltered = cp?.streamingText ? filterStreamingGcbFence(cp.streamingText) : null;
  const rawLiveVisibleText = liveStreamFiltered?.visibleProse ?? '';
  const liveVisibleText =
    cp?.state === 'WAIT_AI' && rawLiveVisibleText
      ? dedupeStreamingWaitAiProse(rawLiveVisibleText)
      : rawLiveVisibleText;
  const liveInFence = Boolean(cp?.streamingInFence || liveStreamFiltered?.inGcbFence);
  const livePreview =
    cp?.streamingPreview ??
    liveStreamFiltered?.preview ??
    (liveStreamFiltered?.rawGcbFragment
      ? extractStreamingGcbPreview(liveStreamFiltered.rawGcbFragment)
      : undefined);

  const isActiveRequestPhase =
    Boolean(cp) &&
    ((['WAIT_AI', 'PARSE', 'EXECUTE', 'WAIT_SUBAGENTS', 'WAIT_JOBS'].includes(cp!.state) &&
      !cp!.pendingApproval &&
      !cp!.pendingOutboundText) ||
      (isAutoSending && !cp!.pendingApproval && !isBoundConversationMismatch));
  const trimmedLiveVisible = liveVisibleText.trim();
  const liveThought = (cp?.streamingThought ?? '').trim();
  const isCompactThoughtHeadline =
    Boolean(trimmedLiveVisible) &&
    !liveInFence &&
    isActiveRequestPhase &&
    cp?.state === 'WAIT_AI' &&
    !trimmedLiveVisible.includes('\n') &&
    trimmedLiveVisible.length <= 140 &&
    !/^(?:[#>*`\-]|\d+\.|\|)/.test(trimmedLiveVisible) &&
    !/[。！？!?]$/.test(trimmedLiveVisible);
  const rawActiveThoughtHeadline =
    !liveVisibleText &&
    !liveInFence &&
    Boolean(liveThought) &&
    isActiveRequestPhase &&
    cp?.state === 'WAIT_AI'
      ? liveThought
      : isCompactThoughtHeadline
        ? trimmedLiveVisible
        : '';
  const activeThoughtHeadline = rawActiveThoughtHeadline
    ? collapseRepeatedStatusText(rawActiveThoughtHeadline)
    : '';

  if (cp && (liveVisibleText || liveInFence || activeThoughtHeadline)) {
    const cleanedLiveThought = liveThought ? collapseRepeatedStatusText(liveThought) : '';
    const hasDistinctLiveThought =
      Boolean(cleanedLiveThought) &&
      !/^(?:正在思考|思考中|thinking)(?:[.…\s]*)$/i.test(cleanedLiveThought) &&
      !liveVisibleText.includes(cleanedLiveThought);
    const tailLabel =
      cp.state === 'WAIT_AI'
        ? hasDistinctLiveThought
          ? cleanedLiveThought
          : `${livePlatformShort} 正在生成回复…`
        : cp.currentActivity || '正在处理…';
    const tailTaskTarget =
      !liveInFence && isActiveRequestPhase && !activeThoughtHeadline
        ? resolveLiveStatusTaskTarget(cp, tailLabel, bgJobs, subagents)
        : null;
    const tailTaskTargetKey = tailTaskTarget ? (fleetJumpTargetKey(tailTaskTarget) ?? 'fleet') : '';
    const tailJobProgress =
      !liveInFence && isActiveRequestPhase && !activeThoughtHeadline
        ? buildLiveJobProgressInfo(tailTaskTarget, bgJobs, cp)
        : { elapsedStartMs: null, elapsedText: null, detailLine: null, sigPart: '' };
    const liveTailSig = hashStringFast(
      [
        'streaming',
        activeThoughtHeadline ? '1' : '0',
        liveInFence ? '1' : '0',
        isActiveRequestPhase ? '1' : '0',
        cp.state,
        cp.currentActivity ?? '',
        tailTaskTargetKey,
        tailJobProgress.sigPart,
        livePlatformShort,
        hashStringFast(liveVisibleText),
        hashStringFast(activeThoughtHeadline),
        hashStringFast(tailLabel),
        livePreview
          ? `${livePreview.envelopeType ?? ''}|${livePreview.fileCount ?? 0}|${livePreview.actions.join(',')}|${livePreview.subagentTitles.join(',')}`
          : '',
      ].join('\u001e'),
    );
    streamDescriptors.push({
      key: '__live_tail__',
      sig: liveTailSig,
      build: () => {
        const liveWrap = el('div', 'wb-msg wb-msg-assistant wb-msg-streaming');
        liveWrap.dataset.testid = 'wb-live-streaming';
        const liveBody = el('div', 'wb-assistant-body');
        if (activeThoughtHeadline) {
          const thoughtStatusRow = el(
            'div',
            'wb-live-status-row wb-gemini-status-row wb-live-thought-row',
          );
          thoughtStatusRow.dataset.testid = 'wb-live-thought-status';
          thoughtStatusRow.append(
            createGeminiThinkingLoader(),
            el('span', 'wb-gemini-status-text is-shimmer', activeThoughtHeadline),
          );
          liveBody.appendChild(thoughtStatusRow);
        } else if (liveVisibleText) {
          const mdHost = el('div', 'md-body');
          renderSafeMarkdown(mdHost, liveVisibleText);
          liveBody.appendChild(mdHost);
        }
        if (liveInFence) {
          const previewCard = el('div', 'wb-stream-fence-card');
          previewCard.dataset.testid = 'wb-stream-fence-card';
          previewCard.title = '底层 GCB/1 协议信封已自动隐藏';

          const headlineText =
            livePreview?.envelopeType === 'done'
              ? '正在整理最终回复…'
              : livePreview?.envelopeType === 'ask'
                ? '正在整理需要确认的问题…'
                : livePreview?.envelopeType === 'results'
                  ? '正在整理回复…'
                  : '正在组装本地工具调用指令';

          const topRow = el('div', 'wb-stream-fence-head');
          const headLeft = el('div', 'wb-stream-fence-pill-inline');
          headLeft.append(
            createGeminiThinkingLoader('wb-gemini-loader-sm'),
            el('span', 'wb-gemini-status-text is-shimmer', headlineText),
          );
          topRow.appendChild(headLeft);
          previewCard.appendChild(topRow);

          if (livePreview && livePreview.actions.length > 0) {
            const chips = el('div', 'wb-stream-action-chips');
            for (const act of livePreview.actions) {
              chips.appendChild(el('span', 'wb-stream-action-chip', act));
            }
            if (livePreview.fileCount && livePreview.fileCount > 0) {
              chips.appendChild(
                el('span', 'wb-stream-action-chip muted', `${livePreview.fileCount} 个文件`),
              );
            }
            previewCard.appendChild(chips);
          }

          if (livePreview && livePreview.subagentTitles.length > 0) {
            const subList = el('div', 'wb-activity-rail wb-stream-subagent-rail');
            for (const title of livePreview.subagentTitles) {
              subList.appendChild(el('div', 'wb-stream-subagent-item', `准备子代理：${title}`));
            }
            previewCard.appendChild(subList);
          }

          liveBody.appendChild(previewCard);
        } else if (isActiveRequestPhase && !activeThoughtHeadline) {
          liveBody.appendChild(
            createLiveStatusRow(
              {
                testid: 'wb-live-status-tail',
                className: 'wb-live-status-row wb-gemini-status-row wb-live-status-tail',
                loaderClass: 'wb-gemini-loader-sm',
                label: tailLabel,
                target: tailTaskTarget,
                elapsedStartMs: tailJobProgress.elapsedStartMs,
                elapsedText: tailJobProgress.elapsedText,
                detailLine: tailJobProgress.detailLine,
              },
              ctx.onJumpToFleetTask,
            ),
          );
        }
        liveWrap.appendChild(liveBody);
        return liveWrap;
      },
      patchInPlace: (entry) => patchLiveStatusRowInPlace(entry.el, tailJobProgress),
    });
  } else if (isActiveRequestPhase && cp) {
    const label =
      cp.currentActivity ||
      (isAutoSending
        ? `正在自动发送至 ${livePlatformShort}…`
        : cp.state === 'WAIT_AI'
          ? `${livePlatformShort} 正在思考…`
          : '正在执行本地操作…');
    const liveTaskTarget = resolveLiveStatusTaskTarget(cp, label, bgJobs, subagents);
    const liveTaskTargetKey = liveTaskTarget ? (fleetJumpTargetKey(liveTaskTarget) ?? 'fleet') : '';
    const liveJobProgress = buildLiveJobProgressInfo(liveTaskTarget, bgJobs, cp);
    streamDescriptors.push({
      key: '__live_tail__',
      sig: `status:${label}|${liveTaskTargetKey}|${liveJobProgress.sigPart}`,
      build: () =>
        createLiveStatusRow(
          {
            testid: 'wb-live-status',
            className: 'wb-live-status-row wb-gemini-status-row',
            label,
            target: liveTaskTarget,
            elapsedStartMs: liveJobProgress.elapsedStartMs,
            elapsedText: liveJobProgress.elapsedText,
            detailLine: liveJobProgress.detailLine,
          },
          ctx.onJumpToFleetTask,
        ),
      patchInPlace: (entry) => patchLiveStatusRowInPlace(entry.el, liveJobProgress),
    });
  } else if (optimisticPrimaryEntry) {
    const optLabel = optimisticPrimaryEntry.opensNewTab
      ? `正在新标签页创建 ${optimisticPrimaryEntry.platformShort} 工作台会话…`
      : `正在发送至 ${optimisticPrimaryEntry.platformShort}…`;
    streamDescriptors.push({
      key: '__live_tail__',
      sig: `optimistic-status:${optLabel}`,
      build: () =>
        createLiveStatusRow(
          {
            testid: 'wb-live-status',
            className: 'wb-live-status-row wb-gemini-status-row',
            label: optLabel,
            target: null,
          },
          ctx.onJumpToFleetTask,
        ),
    });
  }
}
