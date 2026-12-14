import {
  classifyAttachmentKind,
  ComposerAttachment,
  resolveSafeUploadFileInfo,
} from '../adapter/common/composer-attachments';
import {
  ResolvedWorkspaceMentionItem,
  streamWorkspaceFileAsDataUrl,
  ToolClient,
} from '../native/client';
import { classifyDomUserTurn } from '../storage/history-sync';
import { extractAllFileMentionsFromText } from '../workbench/at-mention-parser';

export const GCB_MENTION_CONTEXT_START = '[GCB_MENTION_CONTEXT_START]';
export const GCB_MENTION_CONTEXT_END = '[GCB_MENTION_CONTEXT_END]';

const MENTION_BLOCK_GLOBAL_RE =
  /\n*\[GCB_MENTION_CONTEXT_START\][\s\S]*?\[GCB_MENTION_CONTEXT_END\]\n*/g;

export function stripMentionContextBlocks(raw: string): string {
  if (!raw || !raw.includes(GCB_MENTION_CONTEXT_START)) {
    return raw;
  }
  return raw
    .replace(MENTION_BLOCK_GLOBAL_RE, '\n\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function formatSizeShort(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function formatItemLocationLabel(item: {
  folderName: string;
  isPrimaryWorkspace: boolean;
  relativePath: string;
}): string {
  return item.isPrimaryWorkspace
    ? `path="${item.relativePath}"`
    : `folder="${item.folderName}" | path="${item.relativePath}"`;
}

export function buildMentionContextBlock(
  items: readonly ResolvedWorkspaceMentionItem[],
): string {
  const sections: string[] = [];

  for (const item of items) {
    if (item.kind === 'inline_text') {
      sections.push(
        `--- ${item.rawToken} (${formatItemLocationLabel(item)}, ${item.totalLines} lines, ${formatSizeShort(item.sizeBytes)}, expectedHash="${item.hash}") ---\n${item.text}`,
      );
    } else if (item.kind === 'line_slice') {
      const truncNote = item.truncated ? ', 已按预算截断' : '';
      sections.push(
        `--- ${item.rawToken} (${formatItemLocationLabel(item)}, lines ${item.startLine}-${item.endLine} of ${item.totalLines}${truncNote}, expectedHash="${item.hash}") ---\n${item.text}`,
      );
    } else if (item.kind === 'outline') {
      sections.push(
        `--- ${item.rawToken} (${formatItemLocationLabel(item)}, ${item.totalLines} lines, ${formatSizeShort(item.sizeBytes)}, expectedHash="${item.hash}", 大文件仅预载符号大纲，需细节请按行号调用 read_files) ---\n${item.text}`,
      );
    } else if (item.kind === 'directory') {
      const listing = item.entries.length > 0 ? item.entries.join(', ') : '(空目录)';
      sections.push(
        `--- ${item.rawToken} (目录 ${formatItemLocationLabel(item)}, 子项=${item.entries.length}) ---\n${listing}`,
      );
    }
  }

  if (sections.length === 0) {
    return '';
  }

  return [
    GCB_MENTION_CONTEXT_START,
    '[用户 @提及预加载上下文（以下源码、大纲与 expectedHash 均实时取自本地磁盘；修改对应文件可直接携带 expectedHash 调用 edit_files，无需重复 read_files）]',
    ...sections,
    GCB_MENTION_CONTEXT_END,
  ].join('\n');
}

export function spliceMentionContextIntoOutboundPrompt(
  promptText: string,
  contextBlock: string,
): string {
  const cleaned = stripMentionContextBlocks(promptText);
  if (!contextBlock) {
    return cleaned;
  }

  // 1. Initial task prompt: place above `[用户需求]` / `[当前任务需求]` so `classifyDomUserTurn` tail slice stays pure
  for (const marker of ['\n[用户需求]\n', '\n[当前任务需求]\n']) {
    const idx = cleaned.lastIndexOf(marker);
    if (idx !== -1) {
      return `${cleaned.slice(0, idx)}\n\n${contextBlock}${cleaned.slice(idx)}`;
    }
  }

  // 2. Follow-up / steering + tool results / mid-gen steering: place before `[本轮标识]` or internal results header
  const boundaryPatterns = [
    /\n+以下为本地工具执行结果/,
    /\n+\[后台异步作业\/子代理完成事件通知\]/,
    /\n+\[本轮标识\]\s*v=1\s*\|/,
    /\n+请继续在(?:同一条)?回复末尾输出/,
  ];
  let bestIdx = -1;
  for (const re of boundaryPatterns) {
    const m = cleaned.match(re);
    if (m && m.index !== undefined && (bestIdx === -1 || m.index < bestIdx)) {
      bestIdx = m.index;
    }
  }
  if (bestIdx !== -1) {
    return `${cleaned.slice(0, bestIdx).trimEnd()}\n\n${contextBlock}\n\n${cleaned.slice(bestIdx).trimStart()}`;
  }

  return `${cleaned}\n\n${contextBlock}`;
}

export interface HydrateMentionsInput {
  hostClient: Pick<ToolClient, 'resolveWorkspaceMentions' | 'readWorkspaceFileChunk'>;
  workspaceIds: string[];
  workspaceRootHints?: readonly string[];
  knownSubagentIds?: ReadonlySet<string>;
}

export interface HydratedOutboundResult {
  text: string;
  contextBlock: string;
  attachments: ComposerAttachment[];
}

async function resolveProseMentions(
  prose: string,
  env: HydrateMentionsInput,
): Promise<{ contextBlock: string; attachments: ComposerAttachment[] }> {
  if (
    !prose ||
    !prose.includes('@') ||
    env.workspaceIds.length === 0 ||
    !env.hostClient.resolveWorkspaceMentions
  ) {
    return { contextBlock: '', attachments: [] };
  }

  const parsed = extractAllFileMentionsFromText(prose, {
    workspaceRootHints: env.workspaceRootHints,
    knownSubagentIds: env.knownSubagentIds,
  });
  if (parsed.length === 0) {
    return { contextBlock: '', attachments: [] };
  }

  const resolved = await env.hostClient
    .resolveWorkspaceMentions({
      workspaceIds: env.workspaceIds,
      mentions: parsed.map((m) => ({
        rawToken: m.rawToken,
        relativePath: m.relativePath,
        ...(m.folderName ? { folderName: m.folderName } : {}),
        ...(m.startLine !== undefined ? { startLine: m.startLine } : {}),
        ...(m.endLine !== undefined ? { endLine: m.endLine } : {}),
      })),
    })
    .catch(() => null);

  if (!resolved || !Array.isArray(resolved.items) || resolved.items.length === 0) {
    return { contextBlock: '', attachments: [] };
  }

  const contextBlock = buildMentionContextBlock(resolved.items);
  const attachments: ComposerAttachment[] = [];

  if (env.hostClient.readWorkspaceFileChunk) {
    let seq = 0;
    for (const item of resolved.items) {
      if (item.kind !== 'attachment_ref') continue;
      if (item.sizeBytes > 8 * 1024 * 1024) continue;
      try {
        const streamed = await streamWorkspaceFileAsDataUrl(env.hostClient, {
          workspaceId: item.workspaceId,
          relativePath: item.relativePath,
          maxTotalBytes: 8 * 1024 * 1024,
        });
        seq += 1;
        const baseName = item.relativePath.split('/').pop() || `attachment-${seq}`;
        const kind = classifyAttachmentKind(baseName, streamed.mimeType);
        const draftAtt: ComposerAttachment = {
          id: `mention-att-${Date.now()}-${seq}`,
          name: baseName,
          mimeType: streamed.mimeType,
          dataUrl: streamed.dataUrl,
          sizeBytes: streamed.sizeBytes,
          kind,
          sourcePath: item.relativePath,
        };
        const safeInfo = resolveSafeUploadFileInfo(draftAtt);
        draftAtt.uploadFileName = safeInfo.uploadName;
        attachments.push(draftAtt);
      } catch {
        // Non-fatal: skip unreadable binary attachment without blocking turn submission
      }
    }
  }

  return { contextBlock, attachments };
}

/**
 * Inspects an outbound GCB turn payload right before DOM submission (`TabMessagingAdapter.send`),
 * extracts `@file` mentions strictly from user-authored prose/steering (never machine JSON),
 * hydrates fresh disk content/slices/outlines + `sha256` hashes, and returns any referenced
 * image/binary attachments.
 */
export async function hydrateOutboundPromptMentions(
  outboundText: string,
  env: HydrateMentionsInput,
): Promise<HydratedOutboundResult> {
  const classified = classifyDomUserTurn(outboundText);
  const proseSegments: string[] = [];
  if (classified.extractedUserPrompt) {
    proseSegments.push(classified.extractedUserPrompt);
  }
  if (classified.extractedSteeringTexts && classified.extractedSteeringTexts.length > 0) {
    proseSegments.push(...classified.extractedSteeringTexts);
  }

  const combinedProse = proseSegments.join('\n').trim();
  if (!combinedProse) {
    return { text: outboundText, contextBlock: '', attachments: [] };
  }

  const { contextBlock, attachments } = await resolveProseMentions(combinedProse, env);
  if (!contextBlock && attachments.length === 0) {
    return { text: outboundText, contextBlock: '', attachments: [] };
  }

  return {
    text: contextBlock
      ? spliceMentionContextIntoOutboundPrompt(outboundText, contextBlock)
      : outboundText,
    contextBlock,
    attachments,
  };
}

/**
 * Hydrates `@file` mentions for a historical user message inline Edit & Rerun (`newUserText`).
 */
export async function hydrateEditedUserTurnMentions(
  newUserText: string,
  env: HydrateMentionsInput,
): Promise<{ contextBlock: string; attachments: ComposerAttachment[] }> {
  return resolveProseMentions(newUserText, env);
}
