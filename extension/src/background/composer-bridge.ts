import {
  classifyAttachmentKind,
  ComposerAttachment,
  resolveSafeUploadFileInfo,
} from '../adapter/common/composer-attachments';
import {
  streamWorkspaceFileAsDataUrl,
  ToolClient,
  WorkspaceSummary,
} from '../native/client';
import {
  hydrateEditedUserTurnMentions,
  hydrateOutboundPromptMentions,
} from '../protocol/mention-hydration';
import {
  ComposerBridgeContextSnapshot,
  ComposerBridgeMessage,
  ComposerBridgeResponse,
  InPageWorkbenchMode,
} from '../runtime-messages';
import { loadPreferences, savePreferences, WebModelPlatform } from '../storage/preferences';
import { findProjectForWorkspaceOrId, LocalProjectRecord, resolveProjectFolders } from '../storage/projects';
import type { MultiTaskSessionManager } from '../agent/session-manager';
import { sendTopFrameContentCmd, TabMessagingAdapter } from './tab-adapter';

export const WORKBENCH_HANDOFF_STORAGE_KEY = 'gcb_workbench_draft_handoff_v1';

export interface ComposerBridgeDeps {
  hostClient: ToolClient;
  getHostConnected: () => boolean;
  ensureHostConnected: () => void;
  getWorkspaces: () => WorkspaceSummary[];
  getProjects: () => LocalProjectRecord[];
  getEffectiveTabWorkspace: (
    tabId: number,
    fallbackWorkspaceId: string | null,
  ) => {
    workspaceId: string | null;
    projectId?: string | null;
    knownSubagentIds?: ReadonlySet<string>;
    isBoundRunningOrLocked: boolean;
    setUnlockedWorkspaceId: (wsId: string) => void;
  };
  ensureInPageWorkbenchOpen: (
    tabId: number,
    platform: WebModelPlatform,
    preferredMode?: InPageWorkbenchMode | null,
  ) => Promise<void>;
  broadcastDashboardState: () => Promise<void>;
}

function encodeUtf8ToBase64DataUrl(text: string, mimeType = 'text/plain;charset=utf-8'): {
  dataUrl: string;
  sizeBytes: number;
} {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    const sub = bytes.subarray(i, Math.min(i + step, bytes.length));
    let part = '';
    for (let j = 0; j < sub.length; j += 1) {
      part += String.fromCharCode(sub[j]!);
    }
    bin += part;
  }
  return {
    dataUrl: `data:${mimeType};base64,${btoa(bin)}`,
    sizeBytes: bytes.byteLength,
  };
}

export function resolveAuthorizedProjectWorkspaceIds(
  primaryWorkspaceId: string | null,
  projectId: string | null | undefined,
  workspaces: readonly WorkspaceSummary[],
  projects: readonly LocalProjectRecord[],
): {
  workspaceIds: string[];
  projectName: string | null;
  isMultiFolder: boolean;
  rootHints: string[];
} {
  const authorizedMap = new Map(
    workspaces.filter((w) => w.allowSendToGemini).map((w) => [w.workspaceId, w]),
  );
  if (!primaryWorkspaceId || !authorizedMap.has(primaryWorkspaceId)) {
    const first = workspaces.find((w) => w.allowSendToGemini) ?? null;
    if (!first) {
      return { workspaceIds: [], projectName: null, isMultiFolder: false, rootHints: [] };
    }
    primaryWorkspaceId = first.workspaceId;
  }

  const matchedProject = findProjectForWorkspaceOrId(projects, {
    projectId: projectId ?? undefined,
    workspaceId: primaryWorkspaceId,
  });

  if (matchedProject) {
    const folders = resolveProjectFolders(matchedProject, workspaces).filter((f) =>
      authorizedMap.has(f.workspaceId),
    );
    if (folders.length > 0) {
      const ordered = [
        ...folders.filter((f) => f.isPrimary),
        ...folders.filter((f) => !f.isPrimary),
      ];
      return {
        workspaceIds: ordered.map((f) => f.workspaceId),
        projectName: matchedProject.name,
        isMultiFolder: ordered.length > 1,
        rootHints: ordered.map((f) => f.displayHint ?? '').filter(Boolean),
      };
    }
  }

  const single = authorizedMap.get(primaryWorkspaceId)!;
  return {
    workspaceIds: [single.workspaceId],
    projectName: single.name,
    isMultiFolder: false,
    rootHints: [single.displayHint],
  };
}

export async function handleTrustedComposerBridgeMessage(
  deps: ComposerBridgeDeps,
  tabId: number,
  platform: WebModelPlatform,
  msg: ComposerBridgeMessage,
): Promise<ComposerBridgeResponse> {
  deps.ensureHostConnected();
  const prefs = await loadPreferences();
  const workspaces = deps.getWorkspaces().filter((w) => w.allowSendToGemini);
  const projects = deps.getProjects();
  const fallbackWsId = prefs.selectedWorkspaceId ?? workspaces[0]?.workspaceId ?? null;
  const tabSlot = deps.getEffectiveTabWorkspace(tabId, fallbackWsId);

  const buildContext = (): ComposerBridgeContextSnapshot => {
    const resolved = resolveAuthorizedProjectWorkspaceIds(
      tabSlot.workspaceId,
      tabSlot.projectId ?? prefs.selectedProjectId,
      workspaces,
      projects,
    );
    return {
      hostConnected: deps.getHostConnected(),
      selectedWorkspaceId: resolved.workspaceIds[0] ?? null,
      selectedProjectName: resolved.projectName,
      isMultiFolder: resolved.isMultiFolder,
      workspaces: workspaces.map((w) => ({
        workspaceId: w.workspaceId,
        name: w.name,
        displayHint: w.displayHint,
      })),
    };
  };

  if (msg.action === 'getContext') {
    return { ok: true, context: buildContext() };
  }

  if (msg.action === 'selectWorkspace') {
    const targetWs = workspaces.find((w) => w.workspaceId === msg.workspaceId);
    if (!targetWs) {
      return { ok: false, error: '所选工作区未授权或不允许发送至 Gemini' };
    }
    if (!tabSlot.isBoundRunningOrLocked) {
      tabSlot.setUnlockedWorkspaceId(targetWs.workspaceId);
      await savePreferences({ selectedWorkspaceId: targetWs.workspaceId });
      void deps.broadcastDashboardState();
    }
    return { ok: true, context: buildContext() };
  }

  if (msg.action === 'suggestFiles') {
    if (!deps.hostClient.suggestWorkspaceFiles) {
      return { ok: false, error: '本地 gcb-host 版本过旧，请重启或更新 gcb-host' };
    }
    const explicitWs =
      msg.workspaceId && workspaces.some((w) => w.workspaceId === msg.workspaceId)
        ? msg.workspaceId
        : tabSlot.workspaceId;
    const resolved = resolveAuthorizedProjectWorkspaceIds(
      explicitWs,
      tabSlot.projectId ?? prefs.selectedProjectId,
      workspaces,
      projects,
    );
    if (resolved.workspaceIds.length === 0) {
      return { ok: true, items: [], isMultiFolder: false };
    }
    const sug = await deps.hostClient.suggestWorkspaceFiles({
      workspaceIds: resolved.workspaceIds,
      query: msg.query ?? '',
      limit: msg.limit ?? 24,
      includeDirs: msg.includeDirs !== false,
    });
    return {
      ok: true,
      items: sug.items ?? [],
      isMultiFolder: resolved.isMultiFolder,
    };
  }

  if (msg.action === 'hydrateMentionAttachment') {
    if (!deps.hostClient.resolveWorkspaceMentions) {
      return { ok: false, error: '本地 gcb-host 不支持文件引用解析' };
    }
    const explicitWs =
      msg.workspaceId && workspaces.some((w) => w.workspaceId === msg.workspaceId)
        ? msg.workspaceId
        : tabSlot.workspaceId;
    const resolved = resolveAuthorizedProjectWorkspaceIds(
      explicitWs,
      tabSlot.projectId ?? prefs.selectedProjectId,
      workspaces,
      projects,
    );
    if (resolved.workspaceIds.length === 0) {
      return { ok: false, error: '请先在 GCB 授权一个本地工作区目录' };
    }

    const res = await deps.hostClient.resolveWorkspaceMentions({
      workspaceIds: resolved.workspaceIds,
      mentions: [
        {
          rawToken: `@${msg.relativePath}`,
          relativePath: msg.relativePath,
          ...(msg.startLine !== undefined ? { startLine: msg.startLine } : {}),
          ...(msg.endLine !== undefined ? { endLine: msg.endLine } : {}),
        },
      ],
      maxFullFileBytes: 96 * 1024,
      maxTotalInlineBytes: 96 * 1024,
    });

    const item = res.items?.[0];
    if (!item || item.kind === 'unresolved') {
      return {
        ok: false,
        error:
          item?.reason === 'blocked_policy' || item?.reason === 'blocked_secret_material'
            ? '该文件命中敏感凭据保护策略，已拦截上传'
            : `未找到本地路径：${msg.relativePath}`,
      };
    }

    if (item.kind === 'inline_text' || item.kind === 'line_slice' || item.kind === 'directory') {
      const baseName = item.relativePath.split('/').pop() || 'context.txt';
      const displayName =
        item.kind === 'line_slice'
          ? `${baseName}.L${item.startLine}-L${item.endLine}.txt`
          : item.kind === 'directory'
            ? `${baseName || 'dir'}.tree.txt`
            : baseName;
      const body =
        item.kind === 'directory'
          ? `# Directory: ${item.relativePath}\n${item.entries.join('\n')}\n`
          : `// Local workspace file: ${item.relativePath}${
              item.kind === 'line_slice' ? ` (lines ${item.startLine}-${item.endLine})` : ''
            }\n${item.text}`;
      const encoded = encodeUtf8ToBase64DataUrl(body);
      const att: ComposerAttachment = {
        id: `native-at-${Date.now()}`,
        name: displayName,
        mimeType: 'text/plain',
        dataUrl: encoded.dataUrl,
        sizeBytes: encoded.sizeBytes,
        kind: item.kind === 'directory' ? 'document' : classifyAttachmentKind(baseName, 'text/plain'),
        sourcePath: item.relativePath,
      };
      att.uploadFileName = resolveSafeUploadFileInfo(att).uploadName;
      return { ok: true, attachment: att };
    }

    // Large text file (`outline`) or binary/image (`attachment_ref`): stream raw file bytes directly
    const targetWsId = item.workspaceId;
    const targetRel = item.relativePath;
    const streamed = await streamWorkspaceFileAsDataUrl(deps.hostClient, {
      workspaceId: targetWsId,
      relativePath: targetRel,
      maxTotalBytes: 8 * 1024 * 1024,
    });
    const baseName = targetRel.split('/').pop() || 'file';
    const att: ComposerAttachment = {
      id: `native-at-${Date.now()}`,
      name: baseName,
      mimeType: streamed.mimeType,
      dataUrl: streamed.dataUrl,
      sizeBytes: streamed.sizeBytes,
      kind: classifyAttachmentKind(baseName, streamed.mimeType),
      sourcePath: targetRel,
    };
    att.uploadFileName = resolveSafeUploadFileInfo(att).uploadName;
    return { ok: true, attachment: att };
  }

  if (msg.action === 'handoffToWorkbench') {
    const draft = (msg.draftText ?? '').trim();
    if (msg.workspaceId && workspaces.some((w) => w.workspaceId === msg.workspaceId)) {
      if (!tabSlot.isBoundRunningOrLocked) {
        tabSlot.setUnlockedWorkspaceId(msg.workspaceId);
      }
    }
    if (draft && typeof chrome !== 'undefined' && chrome.storage?.local?.set) {
      await chrome.storage.local
        .set({
          [WORKBENCH_HANDOFF_STORAGE_KEY]: {
            tabId,
            draftText: draft,
            ts: Date.now(),
          },
        })
        .catch(() => undefined);
    }
    await sendTopFrameContentCmd(tabId, {
      channel: 'gcb:content-cmd',
      cmd: 'clearComposerDraft',
    }).catch(() => null);
    await deps.ensureInPageWorkbenchOpen(tabId, platform, 'full');
    if (draft && typeof chrome !== 'undefined' && chrome.runtime?.sendMessage) {
      void chrome.runtime
        .sendMessage({
          channel: 'gcb:workbench-draft-handoff',
          tabId,
          draftText: draft,
        })
        .catch(() => undefined);
    }
    void deps.broadcastDashboardState();
    return { ok: true, handedOff: true };
  }

  return { ok: false, error: 'Unsupported composer-bridge action' };
}

export interface TabOutboundMentionHydrator {
  hydrateSend(params: {
    tabId: number;
    text: string;
  }): Promise<{ text: string }>;
  hydrateEdit(params: {
    tabId: number;
    newText: string;
  }): Promise<{ hydratedMentionContext?: string }>;
}

export function createTabOutboundMentionHydrator(
  deps: Pick<
    ComposerBridgeDeps,
    'hostClient' | 'getWorkspaces' | 'getProjects' | 'getEffectiveTabWorkspace'
  >,
): TabOutboundMentionHydrator {
  const resolveEnvForTab = async (tabId: number) => {
    const prefs = await loadPreferences().catch(() => null);
    const workspaces = deps.getWorkspaces().filter((w) => w.allowSendToGemini);
    const projects = deps.getProjects();
    const fallbackWsId = prefs?.selectedWorkspaceId ?? workspaces[0]?.workspaceId ?? null;
    const slot = deps.getEffectiveTabWorkspace(tabId, fallbackWsId);
    const resolved = resolveAuthorizedProjectWorkspaceIds(
      slot.workspaceId,
      slot.projectId ?? prefs?.selectedProjectId,
      workspaces,
      projects,
    );
    return {
      workspaceIds: resolved.workspaceIds,
      rootHints: resolved.rootHints,
      knownSubagentIds: slot.knownSubagentIds,
    };
  };

  return {
    async hydrateSend({ tabId, text }) {
      if (!text.includes('@') || !deps.hostClient.resolveWorkspaceMentions) {
        return { text };
      }
      const env = await resolveEnvForTab(tabId);
      if (env.workspaceIds.length === 0) {
        return { text };
      }
      const hydrated = await hydrateOutboundPromptMentions(text, {
        hostClient: deps.hostClient,
        workspaceIds: env.workspaceIds,
        workspaceRootHints: env.rootHints,
        knownSubagentIds: env.knownSubagentIds,
      });
      if (hydrated.attachments.length > 0) {
        await sendTopFrameContentCmd(tabId, {
          channel: 'gcb:content-cmd',
          cmd: 'attachImages',
          images: hydrated.attachments,
          preserveFocus: true,
          uploadSettleTimeoutMs: 6_000,
        }).catch(() => null);
      }
      return { text: hydrated.text };
    },
    async hydrateEdit({ tabId, newText }) {
      if (!newText.includes('@') || !deps.hostClient.resolveWorkspaceMentions) {
        return {};
      }
      const env = await resolveEnvForTab(tabId);
      if (env.workspaceIds.length === 0) {
        return {};
      }
      const hydrated = await hydrateEditedUserTurnMentions(newText, {
        hostClient: deps.hostClient,
        workspaceIds: env.workspaceIds,
        workspaceRootHints: env.rootHints,
        knownSubagentIds: env.knownSubagentIds,
      });
      if (hydrated.attachments.length > 0) {
        await sendTopFrameContentCmd(tabId, {
          channel: 'gcb:content-cmd',
          cmd: 'attachImages',
          images: hydrated.attachments,
          preserveFocus: true,
          uploadSettleTimeoutMs: 6_000,
        }).catch(() => null);
      }
      return hydrated.contextBlock
        ? { hydratedMentionContext: hydrated.contextBlock }
        : {};
    },
  };
}


export function buildSessionTabWorkspaceAccessor(
  getSessionManager: () => MultiTaskSessionManager<TabMessagingAdapter>,
): ComposerBridgeDeps['getEffectiveTabWorkspace'] {
  return (tabId: number, fallbackWsId: string | null) => {
    const sm = getSessionManager();
    const slot = sm.getSlot(tabId);
    const cp = slot?.runtime.getCheckpoint();
    const wsId = sm.getEffectiveWorkspaceId(tabId, fallbackWsId);
    const subIds: ReadonlySet<string> | undefined = cp?.subagents
      ? new Set<string>(cp.subagents.map((s) => s.subagentId))
      : undefined;
    return {
      workspaceId: wsId,
      projectId: cp?.projectId ?? slot?.selectedProjectId ?? null,
      knownSubagentIds: subIds,
      isBoundRunningOrLocked: sm.hasBoundCheckpoint(tabId),
      setUnlockedWorkspaceId: (nextId: string) => {
        sm.getOrCreateSlot(tabId, 'gemini').selectedWorkspaceId = nextId;
      },
    };
  };
}
