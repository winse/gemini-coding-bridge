import { ToolPreviewInfo } from '../native/client';
import { COMPILE_INCLUDE_FLOW_CODE } from '../platform/build-config';
import { ApprovalPolicy } from '../storage/preferences';

export type { ApprovalPolicy };

export type ApprovalDecision = 'allow_once' | 'allow_session' | 'reject';

export interface ApprovalCardModel {
  operationId: string;
  headline: string;
  subline: string;
  risks: string[];
  privilegeNotice: string;
  expandableDetailTitle: string;
  expandableDetailBody: string;
}

export interface ApprovalPolicyOptionMeta {
  id: ApprovalPolicy;
  label: string;
  shortLabel: string;
  description: string;
  danger?: boolean;
}

export const APPROVAL_POLICY_OPTIONS: readonly ApprovalPolicyOptionMeta[] = [
  {
    id: 'ask',
    label: '每次询问',
    shortLabel: '每次询问',
    description: '修改代码、运行命令或调用外部工具前，都会先弹窗请你确认',
  },
  {
    id: 'smart',
    label: '智能放行',
    shortLabel: '智能放行',
    description: '常规修改和普通命令自动同意，检测到删除、联网等高风险操作时再弹窗确认',
  },
  {
    id: 'full_access',
    label: 'Full access',
    shortLabel: 'Full access',
    description: '授权文件夹内的修改和命令全部自动同意（仍会自动保护密码/私钥等敏感文件并保留记录）',
    danger: true,
  },
];

const GENERIC_SHELL_INTERPRETER_RISK_RE = /^使用脚本解释器\s*\([^)]+\)\s*执行任意脚本$/;

const HIGH_RISK_COMMAND_PATTERNS: readonly RegExp[] = [
  /(?:^|[\s;&|()])(?:rm|del|erase|rmdir|remove-item|rd)(?=\s|$)/i,
  /\bgit\s+(?:clean|reset\s+--hard|checkout\s+--|push)\b/i,
  /(?:^|[\s;&|()])(?:curl|wget|invoke-webrequest|invoke-restmethod|iwr|irm|ssh|scp)(?=\s|$)/i,
  /\b(?:npm|pnpm|yarn|cargo)\s+publish\b/i,
  /\b(?:npm\s+(?:install|i|ci)|pnpm\s+(?:add|install)|yarn\s+add|pip\s+install|cargo\s+install)\b/i,
  /(?:^|[\s;&|()])(?:sudo|chmod\s+777|chown|reg\s+delete|shutdown|restart-computer|format|diskpart|killall|taskkill\s+\/f)(?=\s|$)/i,
];

/**
 * Returns non-generic risks worth highlighting on approval cards and gating under `'smart'` policy.
 */
export function extractSignificantRisks(preview: Pick<ToolPreviewInfo, 'risks' | 'command' | 'tool'>): string[] {
  const significant = (preview.risks ?? [])
    .map((r) => r.trim())
    .filter((r) => r.length > 0 && !GENERIC_SHELL_INTERPRETER_RISK_RE.test(r));
  return significant;
}

/**
 * Determines whether a tool preview exhibits potentially unsafe risks (deletion, hard reset,
 * network/publish, dependency install, system privilege change, or destructive/external MCP call).
 */
export function isHighRiskToolPreview(preview: Pick<ToolPreviewInfo, 'risks' | 'command' | 'tool'>): boolean {
  if (extractSignificantRisks(preview).length > 0) {
    return true;
  }
  const cmd = (preview.command ?? '').trim();
  if (cmd && HIGH_RISK_COMMAND_PATTERNS.some((re) => re.test(cmd))) {
    return true;
  }
  return false;
}

/**
 * Decides whether a tool call whose host preview returned `requiresApproval: true` should be
 * auto-approved under the user's selected Codex-style `ApprovalPolicy`.
 */
export function shouldAutoApprovePreview(
  policy: ApprovalPolicy | undefined,
  preview: Pick<ToolPreviewInfo, 'risks' | 'command' | 'tool'>,
): boolean {
  if (policy === 'full_access') {
    return true;
  }
  if (policy === 'smart') {
    return !isHighRiskToolPreview(preview);
  }
  return false;
}

export function getApprovalPolicyMeta(policy: ApprovalPolicy | undefined): ApprovalPolicyOptionMeta {
  return (
    APPROVAL_POLICY_OPTIONS.find((item) => item.id === policy) ??
    APPROVAL_POLICY_OPTIONS.find((item) => item.id === 'smart') ??
    APPROVAL_POLICY_OPTIONS[0]!
  );
}

export function buildApprovalCardModel(preview: ToolPreviewInfo): ApprovalCardModel {
  const isCommand = preview.tool === 'run_command' || preview.tool === 'start_job';
  const isFlowTool =
    COMPILE_INCLUDE_FLOW_CODE &&
    typeof preview.tool === 'string' &&
    preview.tool.startsWith('flow_');
  const headline = `待批准：${preview.summary}`;
  const subline = isCommand
    ? `工作目录：${preview.cwd === '.' || !preview.cwd ? '项目根目录' : preview.cwd}`
    : isFlowTool
      ? `媒体流水线工具：${preview.tool}`
      : `变更文件：${(preview.files ?? []).map((f) => String(f.path ?? '')).join(', ') || '1 个文件'}`;

  const expandableDetailTitle = isCommand
    ? '查看命令与风险'
    : isFlowTool
      ? '查看流水线操作与风险'
      : '查看 Diff 预览';
  const expandableDetailBody = isCommand
    ? [
        `命令: ${preview.command ?? preview.summary}`,
        `工作目录: ${preview.cwd ?? '.'}`,
        typeof preview.timeoutMs === 'number' && preview.timeoutMs > 0
          ? `超时上限: ${Math.round(preview.timeoutMs / 1000)} 秒`
          : '超时上限: 不限时（运行至结束或手动终止）',
        ...(preview.risks.length > 0 ? [`风险提示:\n- ${preview.risks.join('\n- ')}`] : ['风险提示: 常规命令（仍以当前系统用户权限运行）']),
      ].join('\n')
    : isFlowTool
      ? [
          `操作: ${preview.summary}`,
          ...(preview.risks.length > 0
            ? [`风险提示:\n- ${preview.risks.join('\n- ')}`]
            : ['风险提示: 本地/受控浏览器媒体制片操作']),
        ].join('\n')
      : preview.diff ?? '(无 Diff 内容)';

  return {
    operationId: preview.operationId,
    headline,
    subline,
    risks: preview.risks,
    privilegeNotice: preview.privilegeNotice ?? '以当前用户权限运行（无系统级容器隔离）',
    expandableDetailTitle,
    expandableDetailBody,
  };
}
