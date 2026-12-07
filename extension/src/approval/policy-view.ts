import { ToolPreviewInfo } from '../native/client';

export interface ApprovalCardModel {
  operationId: string;
  headline: string;
  subline: string;
  risks: string[];
  privilegeNotice: string;
  expandableDetailTitle: string;
  expandableDetailBody: string;
}

export function buildApprovalCardModel(preview: ToolPreviewInfo): ApprovalCardModel {
  const isCommand = preview.tool === 'run_command' || preview.tool === 'start_job';
  const headline = `待批准：${preview.summary}`;
  const subline = isCommand
    ? `工作目录：${preview.cwd === '.' || !preview.cwd ? '项目根目录' : preview.cwd}`
    : `变更文件：${(preview.files ?? []).map((f) => String(f.path ?? '')).join(', ') || '1 个文件'}`;

  const expandableDetailTitle = isCommand ? '查看命令与风险' : '查看 Diff 预览';
  const expandableDetailBody = isCommand
    ? [
        `命令: ${preview.command ?? preview.summary}`,
        `工作目录: ${preview.cwd ?? '.'}`,
        `超时上限: ${Math.round((preview.timeoutMs ?? 120_000) / 1000)} 秒`,
        ...(preview.risks.length > 0 ? [`风险提示:\n- ${preview.risks.join('\n- ')}`] : ['风险提示: 常规命令（仍以当前系统用户权限运行）']),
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
