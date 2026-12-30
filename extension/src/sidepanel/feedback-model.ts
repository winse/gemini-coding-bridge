import { buildFileLockPauseReason } from '../agent/file-lock';
import { formatRoundLabel } from '../agent/turn-gate';
import { DEFAULT_WEB_MODEL_PLATFORM, getPlatformDescriptor } from '../platform/registry';
import { ToolCallItem } from '../protocol/schemas';
import { BridgeDashboardState } from '../runtime-messages';
import { AgentStateName, TaskCheckpoint } from '../storage/indexeddb';

export type TurnActorKind = 'busy_ai' | 'busy_local' | 'need_user' | 'done' | 'idle';

export type RoundStepStatus = 'done' | 'active' | 'waiting_user' | 'pending' | 'skipped';

export interface RoundProgressStep {
  key: 'ai' | 'approve' | 'exec' | 'reply';
  label: string;
  status: RoundStepStatus;
}

export interface ActionBadgeSpec {
  text: string;
  color: string;
  textColor: string;
}

export interface TurnFeedbackModel {
  actor: TurnActorKind;
  actorLabel: string;
  isAnimating: boolean;
  headline: string;
  activityLine: string;
  nextActionHint: string;
  showElapsedTimer: boolean;
  elapsedPrefix: string;
  phaseStartedAtMs: number | null;
  roundSteps: RoundProgressStep[];
  badge: ActionBadgeSpec;
}

export function describeToolCallActivity(call: ToolCallItem): string {
  const folderTag =
    typeof call.args.folder === 'string' && call.args.folder.trim()
      ? `[${call.args.folder.trim()}] `
      : '';
  const desc = describeToolCallActivityBase(call);
  return folderTag ? `${folderTag}${desc}` : desc;
}

function describeToolCallActivityBase(call: ToolCallItem): string {
  switch (call.name) {
    case 'read_files': {
      const files = Array.isArray(call.args.files)
        ? (call.args.files as Array<{ path?: string }>)
        : [];
      const first = files[0]?.path;
      if (files.length > 1 && first) {
        return `正在读取 ${first} 等 ${files.length} 个文件`;
      }
      if (first) {
        return `正在读取文件 ${first}`;
      }
      return '正在读取项目文件';
    }
    case 'project_info':
      return '正在读取项目基础信息与技术栈摘要';
    case 'search': {
      const q = String(call.args.query ?? '').slice(0, 40) || '项目检索';
      const scope =
        typeof call.args.path === 'string' && call.args.path.trim()
          ? ` (${call.args.path.trim()})`
          : '';
      return `正在搜索代码：${q}${scope}`;
    }
    case 'list_files':
      return `正在列出目录：${String(call.args.path ?? '.')}`;
    case 'edit_files': {
      const edits = Array.isArray(call.args.edits)
        ? (call.args.edits as Array<{ path?: string }>)
        : [];
      const first = edits[0]?.path;
      return first
        ? `正在写入修改：${first}${edits.length > 1 ? ` 等 ${edits.length} 个文件` : ''}`
        : '正在应用代码修改';
    }
    case 'write_file':
      return `正在写入文件：${String(call.args.path ?? '')}`;
    case 'run_command':
    case 'start_job': {
      const program = String(call.args.program ?? '').trim();
      const args = Array.isArray(call.args.args)
        ? (call.args.args as unknown[]).map(String).join(' ')
        : '';
      const cmdPreview = `${program} ${args}`.trim() || String(call.args.script ?? '').trim();
      const prefix = call.name === 'start_job' ? '正在启动后台作业' : '正在执行本地命令';
      return `${prefix}：${cmdPreview.slice(0, 64)}`;
    }
    case 'poll_job':
      return `正在等待后台命令完成 (${String(call.args.jobId ?? '')})`;
    case 'stop_job':
      return '正在停止运行中的本地进程';
    case 'flow_inspect':
      return '正在检查 Flow 页面、登录态与选择器';
    case 'flow_get_status':
      return '正在核对 Flow 项目台账与生成进度';
    case 'flow_init_project':
      return '正在初始化 FlowStudio 项目';
    case 'flow_batch_run': {
      const stage = String(call.args.stage ?? '').trim().toLowerCase();
      const stageLabel = stage === 'videos' ? '生视频' : stage === 'images' ? '生图' : '媒体';
      return `正在提交 Flow ${stageLabel}批次`;
    }
    case 'flow_assemble_video':
      return '正在合成 Flow 视频';
    case 'browser_list_tabs':
      return '正在列出当前浏览器标签页';
    case 'browser_screenshot': {
      const target = String(call.args.urlMatch ?? (call.args.tabId !== undefined ? `tab #${call.args.tabId}` : '当前页面'));
      return `正在截取网页画面：${target.slice(0, 48)}`;
    }
    case 'browser_read_page': {
      const target = String(call.args.urlMatch ?? (call.args.tabId !== undefined ? `tab #${call.args.tabId}` : '当前页面'));
      return `正在读取网页内容与元素：${target.slice(0, 48)}`;
    }
    case 'browser_act': {
      const act = String(call.args.action ?? '操作');
      return `正在操控浏览器页面 (${act})`;
    }
    case 'browser_eval':
      return '正在目标网页中执行调试脚本';
    case 'spawn_subagents': {
      const tasks = Array.isArray(call.args.tasks) ? call.args.tasks : [];
      const mode = call.args.mode === 'chain' ? '串联流水线' : '并行协作';
      return `正在分派 ${tasks.length} 个子代理 (${mode})`;
    }
    case 'wait_subagents':
      return '正在等待后台子代理汇聚结论';
    case 'followup_subagent':
      return `正在向子代理 ${String(call.args.id ?? '')} 追问推进`;
    case 'stop_subagent':
      return `正在停止子代理 ${String(call.args.id ?? '')}`;
    case 'tool_lookup':
      return `正在检索扩展工具目录：${String(call.args.pack ?? call.args.query ?? call.args.server ?? '*')}`;
    case 'get_tool_schema':
      return '正在拉取扩展工具参数 Schema';
    case 'lesson_search': {
      const q = String(call.args.id ?? call.args.query ?? call.args.command ?? '').trim();
      return q ? `正在检索全局经验库：${q.slice(0, 40)}` : '正在浏览全局经验库';
    }
    case 'lesson_record': {
      const target = String(call.args.id ?? call.args.title ?? '').trim();
      return target
        ? `正在记录全局经验库：${target.slice(0, 40)}`
        : '正在记录全局经验库';
    }
    default: {
      if (call.name.startsWith('local_mcp__')) {
        const rest = call.name.slice('local_mcp__'.length);
        const [srv, raw] = rest.split('__');
        return `正在调用本地 MCP [${srv ?? 'mcp'}/${raw ?? call.name}]`;
      }
      return `正在执行本地工具：${call.name}`;
    }
  }
}

export function formatElapsedDuration(elapsedMs: number): string {
  const totalSec = Math.max(0, Math.floor(elapsedMs / 1000));
  if (totalSec < 60) {
    return `${totalSec}s`;
  }
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}m ${secs.toString().padStart(2, '0')}s`;
}

/**
 * Returns true when `SEND_RESULT` represents an automatic or already in-flight outbound
 * submission that does not require manual user confirmation.
 */
export function isAutoSendingCheckpoint(cp: TaskCheckpoint | null): boolean {
  if (!cp || cp.state !== 'SEND_RESULT' || !cp.pendingOutboundText) {
    return false;
  }
  if (typeof cp.sendingOutbound === 'boolean') {
    return cp.sendingOutbound;
  }
  return Boolean(cp.autoSend && !cp.pauseReason && !cp.driftPaused && !cp.routeMismatchPaused);
}

/**
 * Returns true when a checkpoint is waiting for explicit manual send confirmation
 * (either parked in `SEND_RESULT` without auto-send in flight, or `PAUSED` with queued outbound text).
 */
export function isPendingManualSendCheckpoint(cp: TaskCheckpoint | null | undefined): boolean {
  if (!cp) return false;
  if (cp.state === 'SEND_RESULT') {
    return !isAutoSendingCheckpoint(cp);
  }
  return cp.state === 'PAUSED' && Boolean(cp.pendingOutboundText);
}

/**
 * Returns true when a `PAUSED` or `FAILED` checkpoint actively needs user attention
 * (as opposed to an idle or manually stopped historical session).
 */
export function isAttentionPausedCheckpoint(cp: TaskCheckpoint | null | undefined): boolean {
  if (!cp || (cp.state !== 'PAUSED' && cp.state !== 'FAILED')) return false;
  return Boolean(
    cp.pendingApproval ||
      cp.pendingFileLock ||
      cp.pendingOutboundText ||
      cp.aiQuestion ||
      cp.timeoutPaused ||
      cp.driftPaused ||
      cp.platformBlockedPaused ||
      cp.routeMismatchPaused ||
      cp.state === 'FAILED',
  );
}

const BADGE_TEXT_COLOR = '#ffffff';
const BADGE_COLOR_IDLE = '#64748b';
const BADGE_COLOR_RUNNING = '#2563eb';
const BADGE_COLOR_WARN = '#d97706';
const BADGE_COLOR_ERROR = '#dc2626';
const BADGE_COLOR_SUCCESS = '#16a34a';

export type TaskStatusTone = 'running' | 'warn' | 'error' | 'success' | 'idle';

export interface TaskStatusInput {
  state?: AgentStateName | null;
  hasPendingApproval?: boolean;
  hasPendingFileLock?: boolean;
  hasPendingOutbound?: boolean;
  isAutoSending?: boolean;
  needsAttention?: boolean;
}

export interface TaskStatusVisual {
  tone: TaskStatusTone;
  tagLabel: string;
  tooltip: string;
  color: string;
  pulse: boolean;
  showListDot: boolean;
}

export const TASK_STATUS_COLORS: Record<TaskStatusTone, string> = {
  idle: BADGE_COLOR_IDLE,
  running: BADGE_COLOR_RUNNING,
  warn: BADGE_COLOR_WARN,
  error: BADGE_COLOR_ERROR,
  success: BADGE_COLOR_SUCCESS,
};

const ACTIVE_RUNNING_STATES = new Set<AgentStateName>([
  'BINDING',
  'WAIT_AI',
  'PARSE',
  'EXECUTE',
  'WAIT_SUBAGENTS',
  'WAIT_JOBS',
  'CHECKPOINT',
]);

/**
 * Single source of truth for task status dot color, animation, and concise tag label
 * across Chrome toolbar badge, Workbench sidebar/topbar, and Side Panel task manager.
 */
export function resolveTaskStatusVisual(
  input: TaskStatusInput | null | undefined,
): TaskStatusVisual {
  if (!input) {
    return {
      tone: 'idle',
      tagLabel: '空闲',
      tooltip: '空闲待命',
      color: BADGE_COLOR_IDLE,
      pulse: false,
      showListDot: false,
    };
  }

  if (input.hasPendingApproval || input.state === 'APPROVAL') {
    return {
      tone: 'warn',
      tagLabel: '待审批',
      tooltip: '等待安全审批',
      color: BADGE_COLOR_WARN,
      pulse: true,
      showListDot: true,
    };
  }

  if (input.hasPendingFileLock) {
    return {
      tone: 'warn',
      tagLabel: '文件锁定',
      tooltip: '文件被并行会话锁定，等待确认',
      color: BADGE_COLOR_WARN,
      pulse: true,
      showListDot: true,
    };
  }

  if (
    input.hasPendingOutbound === true ||
    (input.state === 'SEND_RESULT' &&
      input.isAutoSending !== true &&
      input.hasPendingOutbound !== false)
  ) {
    return {
      tone: 'warn',
      tagLabel: '待发送',
      tooltip: '等待确认发送',
      color: BADGE_COLOR_WARN,
      pulse: true,
      showListDot: true,
    };
  }

  if (input.state === 'STOPPING') {
    return {
      tone: 'running',
      tagLabel: '停止中',
      tooltip: '正在停止任务',
      color: BADGE_COLOR_RUNNING,
      pulse: true,
      showListDot: true,
    };
  }

  if (
    (input.state && ACTIVE_RUNNING_STATES.has(input.state)) ||
    (input.state === 'SEND_RESULT' &&
      (input.isAutoSending === true || input.hasPendingOutbound === false))
  ) {
    return {
      tone: 'running',
      tagLabel: '运行中',
      tooltip: '任务运行中',
      color: BADGE_COLOR_RUNNING,
      pulse: true,
      showListDot: true,
    };
  }

  if (input.state === 'FAILED') {
    return {
      tone: 'error',
      tagLabel: '失败',
      tooltip: '执行失败 · 需要处理',
      color: BADGE_COLOR_ERROR,
      pulse: false,
      showListDot: true,
    };
  }

  if (input.state === 'PAUSED') {
    return {
      tone: 'error',
      tagLabel: input.needsAttention ? '需介入' : '已暂停',
      tooltip: input.needsAttention ? '需要你介入 · 任务已暂停' : '任务已暂停',
      color: BADGE_COLOR_ERROR,
      pulse: false,
      showListDot: Boolean(input.needsAttention),
    };
  }

  if (input.state === 'COMPLETED') {
    return {
      tone: 'success',
      tagLabel: '已完成',
      tooltip: '任务已完成',
      color: BADGE_COLOR_SUCCESS,
      pulse: false,
      showListDot: false,
    };
  }

  return {
    tone: 'idle',
    tagLabel: '空闲',
    tooltip: '空闲待命',
    color: BADGE_COLOR_IDLE,
    pulse: false,
    showListDot: false,
  };
}

export function checkpointToStatusInput(
  cp: TaskCheckpoint | null | undefined,
): TaskStatusInput | null {
  if (!cp || cp.state === 'IDLE') return null;
  return {
    state: cp.state,
    hasPendingApproval: Boolean(cp.pendingApproval) || cp.state === 'APPROVAL',
    hasPendingFileLock: Boolean(cp.pendingFileLock),
    hasPendingOutbound: isPendingManualSendCheckpoint(cp),
    isAutoSending: isAutoSendingCheckpoint(cp),
    needsAttention: isAttentionPausedCheckpoint(cp),
  };
}

export function resolveCheckpointStatusVisual(
  cp: TaskCheckpoint | null | undefined,
): TaskStatusVisual {
  return resolveTaskStatusVisual(checkpointToStatusInput(cp));
}

export function deriveBadgeForCheckpoint(cp: TaskCheckpoint | null): ActionBadgeSpec {
  if (!cp || cp.state === 'IDLE') {
    return { text: '', color: BADGE_COLOR_IDLE, textColor: BADGE_TEXT_COLOR };
  }
  if (cp.pendingApproval) {
    return { text: '审批', color: BADGE_COLOR_WARN, textColor: BADGE_TEXT_COLOR };
  }
  if (cp.pendingFileLock) {
    return { text: '锁定', color: BADGE_COLOR_WARN, textColor: BADGE_TEXT_COLOR };
  }
  switch (cp.state) {
    case 'APPROVAL':
      return { text: '审批', color: BADGE_COLOR_WARN, textColor: BADGE_TEXT_COLOR };
    case 'SEND_RESULT':
      return isAutoSendingCheckpoint(cp)
        ? { text: '···', color: BADGE_COLOR_RUNNING, textColor: BADGE_TEXT_COLOR }
        : { text: '待发', color: BADGE_COLOR_WARN, textColor: BADGE_TEXT_COLOR };
    case 'PAUSED':
      if (isPendingManualSendCheckpoint(cp)) {
        return { text: '待发', color: BADGE_COLOR_WARN, textColor: BADGE_TEXT_COLOR };
      }
      return isAttentionPausedCheckpoint(cp)
        ? { text: '介入', color: BADGE_COLOR_ERROR, textColor: BADGE_TEXT_COLOR }
        : { text: '', color: BADGE_COLOR_IDLE, textColor: BADGE_TEXT_COLOR };
    case 'FAILED':
      return { text: '介入', color: BADGE_COLOR_ERROR, textColor: BADGE_TEXT_COLOR };
    case 'WAIT_AI':
    case 'BINDING':
    case 'PARSE':
    case 'EXECUTE':
    case 'WAIT_SUBAGENTS':
    case 'WAIT_JOBS':
    case 'CHECKPOINT':
    case 'STOPPING':
      return { text: '···', color: BADGE_COLOR_RUNNING, textColor: BADGE_TEXT_COLOR };
    case 'COMPLETED':
      return { text: '✓', color: BADGE_COLOR_SUCCESS, textColor: BADGE_TEXT_COLOR };
  }
}

export type AggregateBadgeItem = TaskCheckpoint | TaskStatusInput;

export interface ToolbarBadgeState {
  badge: ActionBadgeSpec;
  title: string;
}

const DEFAULT_ACTION_TITLE = 'Gemini Coding Bridge';

function isTaskCheckpointItem(item: AggregateBadgeItem): item is TaskCheckpoint {
  return 'sessionId' in item && 'binding' in item;
}

function normalizeAggregateBadgeItem(
  item: AggregateBadgeItem | null | undefined,
): TaskStatusInput | null {
  if (!item) return null;
  if (isTaskCheckpointItem(item)) {
    return checkpointToStatusInput(item);
  }
  if (!item.state || item.state === 'IDLE') return null;
  return item;
}

function isRunningStatusInput(item: TaskStatusInput): boolean {
  if (item.state === 'STOPPING') return true;
  if (item.state && ACTIVE_RUNNING_STATES.has(item.state)) return true;
  return (
    item.state === 'SEND_RESULT' &&
    (item.isAutoSending === true || item.hasPendingOutbound === false)
  );
}

function isManualSendStatusInput(item: TaskStatusInput): boolean {
  if (item.hasPendingOutbound === true) return true;
  return (
    item.state === 'SEND_RESULT' &&
    item.isAutoSending !== true &&
    item.hasPendingOutbound !== false
  );
}

function isAttentionStatusInput(item: TaskStatusInput): boolean {
  return item.state === 'FAILED' || (item.state === 'PAUSED' && Boolean(item.needsAttention));
}

/**
 * Computes both the toolbar icon badge and its descriptive hover title across multiple
 * concurrent live tasks (interactive tab checkpoints + Dock worker summaries).
 * Priority: pending approval > file lock > manual outbound send > active running >
 * attention-requiring paused/failed > completed > idle.
 * Non-attention `PAUSED` sessions (e.g. manually stopped/paused or idle historical sessions)
 * never trigger a red `介入` badge or falsely report `✓`.
 */
export function deriveToolbarBadgeState(
  items: readonly (AggregateBadgeItem | null | undefined)[],
): ToolbarBadgeState {
  const valid: TaskStatusInput[] = [];
  for (const raw of items) {
    const normalized = normalizeAggregateBadgeItem(raw);
    if (normalized) valid.push(normalized);
  }

  if (valid.length === 0) {
    return {
      badge: { text: '', color: BADGE_COLOR_IDLE, textColor: BADGE_TEXT_COLOR },
      title: DEFAULT_ACTION_TITLE,
    };
  }

  const approvalCount = valid.filter(
    (item) => item.hasPendingApproval === true || item.state === 'APPROVAL',
  ).length;
  if (approvalCount > 0) {
    return {
      badge: {
        text: approvalCount > 1 ? `审${approvalCount}` : '审批',
        color: BADGE_COLOR_WARN,
        textColor: BADGE_TEXT_COLOR,
      },
      title: `${DEFAULT_ACTION_TITLE} · ${approvalCount} 个任务待审批`,
    };
  }

  const fileLockCount = valid.filter((item) => item.hasPendingFileLock === true).length;
  if (fileLockCount > 0) {
    return {
      badge: {
        text: fileLockCount > 1 ? `锁${fileLockCount}` : '锁定',
        color: BADGE_COLOR_WARN,
        textColor: BADGE_TEXT_COLOR,
      },
      title: `${DEFAULT_ACTION_TITLE} · ${fileLockCount} 个任务文件锁定`,
    };
  }

  const manualSendCount = valid.filter((item) => isManualSendStatusInput(item)).length;
  if (manualSendCount > 0) {
    return {
      badge: { text: '待发', color: BADGE_COLOR_WARN, textColor: BADGE_TEXT_COLOR },
      title: `${DEFAULT_ACTION_TITLE} · ${manualSendCount} 个任务待确认发送`,
    };
  }

  const runningCount = valid.filter((item) => isRunningStatusInput(item)).length;
  if (runningCount > 1) {
    return {
      badge: {
        text: `${Math.min(runningCount, 99)}··`,
        color: BADGE_COLOR_RUNNING,
        textColor: BADGE_TEXT_COLOR,
      },
      title: `${DEFAULT_ACTION_TITLE} · ${runningCount} 个任务运行中`,
    };
  }
  if (runningCount === 1) {
    return {
      badge: { text: '···', color: BADGE_COLOR_RUNNING, textColor: BADGE_TEXT_COLOR },
      title: `${DEFAULT_ACTION_TITLE} · 1 个任务运行中`,
    };
  }

  const attentionCount = valid.filter((item) => isAttentionStatusInput(item)).length;
  if (attentionCount > 0) {
    return {
      badge: { text: '介入', color: BADGE_COLOR_ERROR, textColor: BADGE_TEXT_COLOR },
      title: `${DEFAULT_ACTION_TITLE} · ${attentionCount} 个任务需介入`,
    };
  }

  const completedCount = valid.filter((item) => item.state === 'COMPLETED').length;
  if (completedCount > 0) {
    return {
      badge: { text: '✓', color: BADGE_COLOR_SUCCESS, textColor: BADGE_TEXT_COLOR },
      title: `${DEFAULT_ACTION_TITLE} · 任务已完成`,
    };
  }

  return {
    badge: { text: '', color: BADGE_COLOR_IDLE, textColor: BADGE_TEXT_COLOR },
    title: DEFAULT_ACTION_TITLE,
  };
}

/**
 * Computes a single extension toolbar badge across multiple concurrent task checkpoints.
 * Priority: pending approval > file lock > manual outbound confirmation > active running tasks >
 * attention-requiring paused/failed > completed > idle.
 */
export function deriveAggregateBadge(
  checkpoints: readonly (AggregateBadgeItem | null | undefined)[],
): ActionBadgeSpec {
  return deriveToolbarBadgeState(checkpoints).badge;
}

const STATE_HEADLINES: Record<AgentStateName, string> = {
  IDLE: '空闲待命',
  BINDING: '正在绑定会话',
  WAIT_AI: '等待 Gemini 回复',
  PARSE: '正在校验协议',
  APPROVAL: '等待你的审批',
  EXECUTE: '正在执行本地工具',
  WAIT_SUBAGENTS: '等待并行子代理汇聚',
  WAIT_JOBS: '等待后台异步作业完成',
  CHECKPOINT: '保存检查点',
  SEND_RESULT: '待你确认发送',
  PAUSED: '已暂停 · 等待你介入',
  STOPPING: '正在停止并回收进程',
  COMPLETED: '任务已完成',
  FAILED: '执行失败 · 需要处理',
};

function buildRoundSteps(cp: TaskCheckpoint | null): RoundProgressStep[] {
  const base: RoundProgressStep[] = [
    { key: 'ai', label: 'AI 思考', status: 'pending' },
    { key: 'approve', label: '安全审批', status: 'pending' },
    { key: 'exec', label: '本地执行', status: 'pending' },
    { key: 'reply', label: '回传继续', status: 'pending' },
  ];
  if (!cp || cp.state === 'IDLE') {
    return base;
  }

  switch (cp.state) {
    case 'BINDING':
    case 'WAIT_AI':
      return [
        { key: 'ai', label: 'AI 思考', status: 'active' },
        { key: 'approve', label: '安全审批', status: 'pending' },
        { key: 'exec', label: '本地执行', status: 'pending' },
        { key: 'reply', label: '回传继续', status: 'pending' },
      ];
    case 'PARSE':
      return [
        { key: 'ai', label: 'AI 思考', status: 'done' },
        { key: 'approve', label: '安全审批', status: 'active' },
        { key: 'exec', label: '本地执行', status: 'pending' },
        { key: 'reply', label: '回传继续', status: 'pending' },
      ];
    case 'APPROVAL':
      return [
        { key: 'ai', label: 'AI 思考', status: 'done' },
        { key: 'approve', label: '安全审批', status: 'waiting_user' },
        { key: 'exec', label: '本地执行', status: 'pending' },
        { key: 'reply', label: '回传继续', status: 'pending' },
      ];
    case 'EXECUTE':
    case 'WAIT_SUBAGENTS':
    case 'WAIT_JOBS':
    case 'CHECKPOINT':
      return [
        { key: 'ai', label: 'AI 思考', status: 'done' },
        { key: 'approve', label: '安全审批', status: 'done' },
        { key: 'exec', label: '本地执行', status: 'active' },
        { key: 'reply', label: '回传继续', status: 'pending' },
      ];
    case 'SEND_RESULT':
      return [
        { key: 'ai', label: 'AI 思考', status: cp.round === 1 && cp.operations.length === 0 ? 'pending' : 'done' },
        { key: 'approve', label: '安全审批', status: cp.round === 1 && cp.operations.length === 0 ? 'skipped' : 'done' },
        { key: 'exec', label: '本地执行', status: cp.round === 1 && cp.operations.length === 0 ? 'skipped' : 'done' },
        {
          key: 'reply',
          label: '回传继续',
          status: isAutoSendingCheckpoint(cp) ? 'active' : 'waiting_user',
        },
      ];
    case 'PAUSED':
    case 'FAILED':
      if (cp.pendingOutboundText) {
        return [
          { key: 'ai', label: 'AI 思考', status: 'done' },
          { key: 'approve', label: '安全审批', status: 'done' },
          { key: 'exec', label: '本地执行', status: 'done' },
          { key: 'reply', label: '回传继续', status: 'waiting_user' },
        ];
      }
      return [
        { key: 'ai', label: 'AI 思考', status: 'waiting_user' },
        { key: 'approve', label: '安全审批', status: 'pending' },
        { key: 'exec', label: '本地执行', status: 'pending' },
        { key: 'reply', label: '回传继续', status: 'pending' },
      ];
    case 'STOPPING':
      return [
        { key: 'ai', label: 'AI 思考', status: 'done' },
        { key: 'approve', label: '安全审批', status: 'done' },
        { key: 'exec', label: '本地执行', status: 'active' },
        { key: 'reply', label: '回传继续', status: 'pending' },
      ];
    case 'COMPLETED':
      return [
        { key: 'ai', label: 'AI 思考', status: 'done' },
        { key: 'approve', label: '安全审批', status: 'done' },
        { key: 'exec', label: '本地执行', status: 'done' },
        { key: 'reply', label: '回传继续', status: 'done' },
      ];
  }
}

export function deriveTurnFeedback(state: BridgeDashboardState): TurnFeedbackModel {
  const cp = state.checkpoint;

  if (!state.hostConnected) {
    return {
      actor: 'need_user',
      actorLabel: '需要你介入 · 未连接',
      isAnimating: false,
      headline: '本地 Native Host 尚未连接',
      activityLine: state.hostError ?? '尚未检测到本地 gcb-host 进程响应',
      nextActionHint: '请点击「打开一站式初始化注册页」完成注册，或点击「检测连接」重试。',
      showElapsedTimer: false,
      elapsedPrefix: '',
      phaseStartedAtMs: null,
      roundSteps: buildRoundSteps(null),
      badge: { text: '!', color: BADGE_COLOR_ERROR, textColor: BADGE_TEXT_COLOR },
    };
  }

  if (!cp || cp.state === 'IDLE') {
    const hasWorkspace = state.workspaces.length > 0;
    return {
      actor: hasWorkspace ? 'idle' : 'need_user',
      actorLabel: hasWorkspace ? '空闲待命' : '需要你介入 · 选项目',
      isAnimating: false,
      headline: '状态：空闲待命',
      activityLine: hasWorkspace
        ? '本地 Host 与工作区已就绪，随时可以开始新一轮编程任务'
        : '尚未授权任何本地项目目录',
      nextActionHint: hasWorkspace
        ? '在下方输入需求并点击「开始任务」启动闭环。'
        : '请先点击顶部「切换项目」选择并授权一个本地代码目录。',
      showElapsedTimer: false,
      elapsedPrefix: '',
      phaseStartedAtMs: null,
      roundSteps: buildRoundSteps(null),
      badge: { text: '', color: BADGE_COLOR_IDLE, textColor: BADGE_TEXT_COLOR },
    };
  }

  if (cp.pendingApproval && cp.state !== 'APPROVAL') {
    const srcLabel = cp.pendingApproval.sourceSubagentId
      ? `[子代理 ${cp.pendingApproval.sourceSubagentId}] `
      : '';
    return {
      actor: 'need_user',
      actorLabel: '需要你介入 · 安全审批',
      isAnimating: false,
      headline: `状态：等待你的审批 · ${formatRoundLabel(cp.round, cp.maxRounds)}`,
      activityLine: `${srcLabel}${cp.pendingApproval.preview.summary}`,
      nextActionHint: '请查看对话流下方统一审批卡，点击「允许一次」或「拒绝」继续。',
      showElapsedTimer: true,
      elapsedPrefix: '已等待确认',
      phaseStartedAtMs: cp.phaseStartedAtMs ?? cp.updatedAtMs,
      roundSteps: buildRoundSteps({ ...cp, state: 'APPROVAL' }),
      badge: { text: '审批', color: BADGE_COLOR_WARN, textColor: BADGE_TEXT_COLOR },
    };
  }

  if (cp.pendingFileLock) {
    return {
      actor: 'need_user',
      actorLabel: '需要你确认 · 文件被锁定',
      isAnimating: false,
      headline: `状态：文件被并行会话锁定（已暂停）· ${formatRoundLabel(cp.round, cp.maxRounds)}`,
      activityLine: cp.pauseReason ?? buildFileLockPauseReason(cp.pendingFileLock),
      nextActionHint:
        '请查看提示面板确认接下来操作：重试写入、查看占用会话、强制解锁并重试、跳过锁定文件或停止任务。',
      showElapsedTimer: false,
      elapsedPrefix: '',
      phaseStartedAtMs: cp.phaseStartedAtMs ?? cp.updatedAtMs,
      roundSteps: buildRoundSteps({ ...cp, state: 'PAUSED' }),
      badge: { text: '锁定', color: BADGE_COLOR_WARN, textColor: BADGE_TEXT_COLOR },
    };
  }

  const runningSubs = (cp.subagents ?? []).filter(
    (s) => s.status === 'running' || s.status === 'queued',
  ).length;
  const runningBgJobs = (cp.backgroundJobs ?? []).filter((j) => j.status === 'running').length;
  const parallelBadgeSuffix =
    runningSubs > 0 || runningBgJobs > 0
      ? `（并行：${[
          runningSubs > 0 ? `${runningSubs} 子代理` : '',
          runningBgJobs > 0 ? `${runningBgJobs} 后台命令` : '',
        ]
          .filter(Boolean)
          .join(' + ')}）`
      : '';

  const platformLabel = getPlatformDescriptor(
    cp.platform ?? state.activeTabGemini?.platform ?? DEFAULT_WEB_MODEL_PLATFORM,
  ).statusLabel;
  const roundSuffix = ` · ${formatRoundLabel(cp.round, cp.maxRounds)}`;
  const stateHeadline =
    cp.state === 'WAIT_AI' ? `等待 ${platformLabel} 回复` : STATE_HEADLINES[cp.state];
  const headline = `状态：${stateHeadline}${roundSuffix}`;
  const phaseStartedAtMs = cp.phaseStartedAtMs ?? cp.updatedAtMs;
  const roundSteps = buildRoundSteps(cp);
  const badge = deriveBadgeForCheckpoint(cp);

  switch (cp.state) {
    case 'BINDING':
    case 'WAIT_AI': {
      const geminiStreaming = Boolean(state.activeTabGemini?.generating);
      const retryCount = cp.aiTimeoutRetryCount ?? 0;
      const retryMax = cp.aiTimeoutMaxRetries ?? 6;
      const retrySuffix =
        retryCount > 0 && retryMax > 0 ? ` · 自动重试 ${retryCount}/${retryMax}` : '';
      return {
        actor: 'busy_ai',
        actorLabel:
          retryCount > 0 && retryMax > 0
            ? `自动重试中 (${retryCount}/${retryMax})${parallelBadgeSuffix}`
            : `自动进行中 · AI 思考中${parallelBadgeSuffix || '（无需操作）'}`,
        isAnimating: true,
        headline: `${headline}${retrySuffix}`,
        activityLine:
          (!cp.streamingText && !cp.streamingInFence ? cp.streamingThought : null) ||
          cp.currentActivity ||
          (geminiStreaming
            ? `${platformLabel} 网页端正在流式输出第 ${cp.round} 轮回复...`
            : `已发送第 ${cp.round} 轮上下文，正在等待 ${platformLabel} 回复`),
        nextActionHint:
          retryCount > 0 && retryMax > 0
            ? `空闲超时看门狗已自动重试 ${retryCount}/${retryMax} 次（输出/思考推进会自动续期）；若全部超时将暂停请你确认。`
            : '当前在自动对话轮次中，无需你操作；收到完整回复后会自动解析并执行。',
        showElapsedTimer: true,
        elapsedPrefix: retryCount > 0 ? '重试已等待' : '已等待',
        phaseStartedAtMs,
        roundSteps,
        badge,
      };
    }

    case 'PARSE':
      return {
        actor: 'busy_ai',
        actorLabel: '自动进行中 · 解析协议（无需操作）',
        isAnimating: true,
        headline,
        activityLine: cp.currentActivity ?? `已收到 ${platformLabel} 回复，正在校验 GCB/1 工具指令...`,
        nextActionHint: '解析完成后将自动进入审批或本地工具执行。',
        showElapsedTimer: true,
        elapsedPrefix: '已耗时',
        phaseStartedAtMs,
        roundSteps,
        badge,
      };

    case 'WAIT_SUBAGENTS':
      return {
        actor: 'busy_local',
        actorLabel: `自动进行中 · 并行子代理协作中${parallelBadgeSuffix || '（无需操作）'}`,
        isAnimating: true,
        headline,
        activityLine: cp.currentActivity ?? '多路后台子代理正在并行推理与执行本地工具...',
        nextActionHint: '各路子代理完成后将自动压缩汇总报告并唤醒主会话，无需手动轮询。',
        showElapsedTimer: true,
        elapsedPrefix: '已并行运行',
        phaseStartedAtMs,
        roundSteps,
        badge,
      };

    case 'WAIT_JOBS':
      return {
        actor: 'busy_local',
        actorLabel: `自动进行中 · 等待后台命令完成${parallelBadgeSuffix || '（自动唤醒）'}`,
        isAnimating: true,
        headline,
        activityLine: cp.currentActivity ?? '后台异步作业仍在运行，进程退出后立即自动唤醒主代理...',
        nextActionHint: '零空转轮询挂起中；也可随时输入纠偏指令提前唤醒主代理。',
        showElapsedTimer: true,
        elapsedPrefix: '已等待后台命令',
        phaseStartedAtMs,
        roundSteps,
        badge,
      };

    case 'EXECUTE':
    case 'CHECKPOINT':
      return {
        actor: 'busy_local',
        actorLabel: `自动进行中 · 并行执行中${parallelBadgeSuffix || '（无需操作）'}`,
        isAnimating: true,
        headline,
        activityLine: cp.currentActivity ?? `本地 Host 正在项目 ${cp.projectName} 中执行工具调用...`,
        nextActionHint: cp.autoSend
          ? `本地工具或并行子代理完成后将自动把结果发回 ${platformLabel} 进入下一轮。`
          : `当前批次完成后将停在「待确认发送」提醒你把结果发回 ${platformLabel}。`,
        showElapsedTimer: true,
        elapsedPrefix: '已执行',
        phaseStartedAtMs,
        roundSteps,
        badge,
      };

    case 'APPROVAL': {
      const srcPrefix = cp.pendingApproval?.sourceSubagentId
        ? `[子代理 ${cp.pendingApproval.sourceSubagentId}] `
        : '';
      return {
        actor: 'need_user',
        actorLabel: '需要你介入 · 安全审批',
        isAnimating: false,
        headline,
        activityLine: `${srcPrefix}${
          cp.pendingApproval?.preview.summary ??
          cp.currentActivity ??
          `${platformLabel} 请求执行写入或命令操作，等待你的单次授权`
        }`,
        nextActionHint: '请查看下方审批卡片（可展开预览 Diff/命令），点击「允许一次」或「拒绝」继续。',
        showElapsedTimer: true,
        elapsedPrefix: '已等待确认',
        phaseStartedAtMs,
        roundSteps,
        badge,
      };
    }

    case 'SEND_RESULT': {
      const isInitialTask = cp.round === 1 && cp.operations.length === 0;
      if (isAutoSendingCheckpoint(cp)) {
        return {
          actor: 'busy_local',
          actorLabel: '自动进行中 · 正在发送下一轮',
          isAnimating: true,
          headline: `状态：正在发送至 ${platformLabel}${roundSuffix}`,
          activityLine:
            cp.currentActivity ??
            (isInitialTask
              ? `初始任务提示词已生成，正在自动发送至 ${platformLabel}...`
              : `本轮本地工具已执行完毕（${cp.recentSummary}），正在自动发送至 ${platformLabel}...`),
          nextActionHint: cp.autoSend
            ? `已开启自动续轮，正在自动发送至 ${platformLabel}，无需手动确认。`
            : `正在提交至 ${platformLabel}，请稍候。`,
          showElapsedTimer: true,
          elapsedPrefix: '正在发送',
          phaseStartedAtMs,
          roundSteps,
          badge,
        };
      }
      return {
        actor: 'need_user',
        actorLabel: '需要你介入 · 待发送下一轮',
        isAnimating: false,
        headline,
        activityLine:
          cp.currentActivity ??
          (isInitialTask
            ? `初始任务提示词已准备就绪，尚未提交至 ${platformLabel}`
            : `本轮本地工具已执行完毕（${cp.recentSummary}），结果尚未发回 ${platformLabel}`),
        nextActionHint: isInitialTask
          ? `请点击下方「确认发送到 ${platformLabel}」正式发起第 1 轮对话。`
          : cp.autoSend
            ? `本轮结果待确认发送，请点击「确认发送到 ${platformLabel}」继续下一轮。`
            : `当前未开启自动回传（autoSend=关），请点击「确认发送到 ${platformLabel}」继续下一轮。`,
        showElapsedTimer: true,
        elapsedPrefix: '等待发送',
        phaseStartedAtMs,
        roundSteps,
        badge,
      };
    }

    case 'PAUSED': {
      if (cp.aiQuestion) {
        return {
          actor: 'need_user',
          actorLabel: '需要你介入 · AI 向你提问',
          isAnimating: false,
          headline,
          activityLine: `${platformLabel} 提问：${cp.aiQuestion}`,
          nextActionHint: `请在左侧 ${platformLabel} 网页输入框回复你的决定，随后点击「继续监听」。`,
          showElapsedTimer: false,
          elapsedPrefix: '',
          phaseStartedAtMs,
          roundSteps,
          badge,
        };
      }
      if (cp.pendingOutboundText) {
        return {
          actor: 'need_user',
          actorLabel: '需要你介入 · 待确认续传',
          isAnimating: false,
          headline,
          activityLine: cp.pauseReason ?? '本轮结果已暂存，等待确认发送',
          nextActionHint: `核对状态无误后，点击「确认发送到 ${platformLabel}」继续对话，或点击「停止」结束任务。`,
          showElapsedTimer: false,
          elapsedPrefix: '',
          phaseStartedAtMs,
          roundSteps,
          badge,
        };
      }
      if (cp.timeoutPaused) {
        const retryCount = cp.aiTimeoutRetryCount ?? 0;
        const retryMax = cp.aiTimeoutMaxRetries ?? 6;
        return {
          actor: 'need_user',
          actorLabel:
            retryMax > 0
              ? `需要你确认 · 连续超时 (${retryCount}/${retryMax})`
              : '需要你确认 · 回复超时',
          isAnimating: false,
          headline,
          activityLine: cp.pauseReason ?? '等待模型回复连续超时，已暂停任务等待确认',
          nextActionHint:
            retryMax > 0
              ? `已自动重试 ${retryCount}/${retryMax} 次仍超时；请确认点击「继续重试（重置 ${retryMax} 次）」、切换模型通道、压缩上下文或停止任务。`
              : '请确认点击「继续监听」、切换模型通道或停止任务。',
          showElapsedTimer: false,
          elapsedPrefix: '',
          phaseStartedAtMs,
          roundSteps,
          badge,
        };
      }
      return {
        actor: 'need_user',
        actorLabel: '需要你介入 · 任务已暂停',
        isAnimating: false,
        headline,
        activityLine: cp.pauseReason ?? '任务当前处于暂停状态',
        nextActionHint: '查看上方原因后，可点击「继续监听」、发送「协议提醒」或点击「停止」。',
        showElapsedTimer: false,
        elapsedPrefix: '',
        phaseStartedAtMs,
        roundSteps,
        badge,
      };
    }

    case 'STOPPING':
      return {
        actor: 'busy_local',
        actorLabel: '正在停止 · 回收本地进程与子代理',
        isAnimating: true,
        headline,
        activityLine: '正在终止运行中的子代理、本地子进程并注销临时审批令牌...',
        nextActionHint: '请稍候，清理完成后将安全停止。',
        showElapsedTimer: true,
        elapsedPrefix: '已耗时',
        phaseStartedAtMs,
        roundSteps,
        badge,
      };

    case 'COMPLETED':
      return {
        actor: 'done',
        actorLabel: '已完成 · 可查看变更',
        isAnimating: false,
        headline,
        activityLine: cp.finalSummary ?? cp.recentSummary,
        nextActionHint: '本轮闭环已结束，可点击「查看变更」核对文件，或在下方发起新任务。',
        showElapsedTimer: false,
        elapsedPrefix: '',
        phaseStartedAtMs,
        roundSteps,
        badge,
      };

    case 'FAILED':
      return {
        actor: 'need_user',
        actorLabel: '需要你介入 · 执行异常',
        isAnimating: false,
        headline,
        activityLine: cp.pauseReason ?? '任务遇到异常中断',
        nextActionHint: '请点击「查看详情」排查日志，处理后可重新发起任务。',
        showElapsedTimer: false,
        elapsedPrefix: '',
        phaseStartedAtMs,
        roundSteps,
        badge,
      };
  }
}
