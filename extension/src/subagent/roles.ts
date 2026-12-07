import { PermissionMode } from '../native/client';
import { READ_ONLY_TOOLS, SubagentRoleName, ToolName } from '../protocol/schemas';

export const MAX_PARALLEL_SUBAGENTS_PER_CALL = 8;
export const DEFAULT_WORKER_CONCURRENCY = 3;
export const MAX_SUBAGENT_DEPTH = 1;
export const PER_SUBAGENT_RESULT_CAP_BYTES = 12 * 1024; // 12 KiB per subagent

export interface RoleProfile {
  role: SubagentRoleName;
  label: string;
  maxRounds: number;
  maxMode: PermissionMode;
  forceAutoSend: boolean;
  allowedTools: ReadonlySet<ToolName>;
}

const READ_TOOLS: ToolName[] = ['project_info', 'list_files', 'search', 'read_files'];
const JOB_TOOLS: ToolName[] = ['run_command', 'start_job', 'poll_job', 'stop_job'];
const EDIT_TOOLS: ToolName[] = ['edit_files', 'write_file'];

export const SUBAGENT_ROLE_PROFILES: Record<SubagentRoleName, RoleProfile> = {
  explore: {
    role: 'explore',
    label: '只读侦察',
    maxRounds: 8,
    maxMode: 'ask',
    forceAutoSend: true,
    allowedTools: new Set<ToolName>(READ_TOOLS),
  },
  reviewer: {
    role: 'reviewer',
    label: '代码审查',
    maxRounds: 6,
    maxMode: 'ask',
    forceAutoSend: true,
    allowedTools: new Set<ToolName>(READ_TOOLS),
  },
  verifier: {
    role: 'verifier',
    label: '构建与测试验证',
    maxRounds: 10,
    maxMode: 'agent',
    forceAutoSend: true,
    allowedTools: new Set<ToolName>([...READ_TOOLS, ...JOB_TOOLS]),
  },
  coder: {
    role: 'coder',
    label: '模块实现',
    maxRounds: 15,
    maxMode: 'agent',
    forceAutoSend: true,
    allowedTools: new Set<ToolName>([...READ_TOOLS, ...EDIT_TOOLS, ...JOB_TOOLS]),
  },
};

/**
 * Permission Ceiling Intersection (codex-rs `intersect_effective_permission_profiles` & OpenCode `deriveSubagentSessionPermission`).
 * Guarantees a subagent NEVER exceeds its parent session's permission mode or its role's capability ceiling.
 */
export function intersectSubagentPermissionMode(
  parentMode: PermissionMode,
  role: SubagentRoleName,
): PermissionMode {
  const roleMax = SUBAGENT_ROLE_PROFILES[role].maxMode;
  const rank: Record<PermissionMode, number> = { ask: 0, edit: 1, agent: 2 };
  const effectiveRank = Math.min(rank[parentMode], rank[roleMax]);
  return effectiveRank === 0 ? 'ask' : effectiveRank === 1 ? 'edit' : 'agent';
}

/**
 * Intersects the role's allowed toolset with the effective permission mode (`Ask` strips all mutating/shell tools).
 */
export function intersectSubagentAllowedTools(
  effectiveMode: PermissionMode,
  role: SubagentRoleName,
): ReadonlySet<ToolName> {
  const roleAllowed = SUBAGENT_ROLE_PROFILES[role].allowedTools;
  if (effectiveMode === 'ask') {
    const out = new Set<ToolName>();
    for (const t of roleAllowed) {
      if (READ_ONLY_TOOLS.has(t)) out.add(t);
    }
    return out;
  }
  return roleAllowed;
}

/**
 * Caps LLM-facing subagent output to `PER_SUBAGENT_RESULT_CAP_BYTES` (12 KiB) using UTF-8 safe head+tail truncation
 * so 4 parallel subagents never exceed the 48 KiB single-turn envelope budget.
 */
export function truncateSubagentOutput(text: string, maxBytes = PER_SUBAGENT_RESULT_CAP_BYTES): string {
  const encoder = new TextEncoder();
  const bytes = encoder.encode(text);
  if (bytes.byteLength <= maxBytes) {
    return text;
  }
  const headBudget = Math.floor(maxBytes * 0.65);
  const tailBudget = Math.floor(maxBytes * 0.25);

  let headEnd = Math.min(text.length, headBudget);
  while (headEnd > 0 && encoder.encode(text.slice(0, headEnd)).byteLength > headBudget) {
    headEnd = Math.floor(headEnd * 0.9);
  }

  let tailStart = Math.max(headEnd, text.length - tailBudget);
  while (tailStart < text.length && encoder.encode(text.slice(tailStart)).byteLength > tailBudget) {
    tailStart += Math.max(1, Math.floor((text.length - tailStart) * 0.1));
  }

  const omitted = bytes.byteLength - encoder.encode(text.slice(0, headEnd) + text.slice(tailStart)).byteLength;
  return `${text.slice(0, headEnd)}\n...[已裁剪 ${omitted} 字节中间细节，完整记录保留在工作台检查器]...\n${text.slice(tailStart)}`;
}
