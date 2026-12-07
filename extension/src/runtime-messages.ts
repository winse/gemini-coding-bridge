import { AdapterEvent, ConversationBinding, ConversationSnapshot, SendReceipt } from './adapter/types';
import { McpHubSnapshot, McpImportCandidate } from './mcp/catalog';
import { HostHelloInfo, OutputFilterSnapshot, PermissionMode, WorkspaceSummary } from './native/client';
import { TaskCheckpoint } from './storage/indexeddb';
import { BridgePreferences, WebModelPlatform } from './storage/preferences';

export const SIDEPANEL_PORT_NAME = 'gcb-sidepanel-ui-port';

export type ContentToBackgroundMessage = {
  channel: 'gcb:adapter-event';
  event: AdapterEvent;
};

export type BackgroundToContentMessage =
  | { channel: 'gcb:content-cmd'; cmd: 'snapshot' }
  | {
      channel: 'gcb:content-cmd';
      cmd: 'send';
      text: string;
      expected: Pick<ConversationBinding, 'documentId' | 'conversationKey'>;
    }
  | { channel: 'gcb:content-cmd'; cmd: 'stopGeneration' };

export interface BridgeDashboardState {
  hostConnected: boolean;
  hostError: string | null;
  hostInfo: HostHelloInfo | null;
  outputFilter?: OutputFilterSnapshot | null;
  workspaces: WorkspaceSummary[];
  preferences: BridgePreferences;
  mcpHub?: McpHubSnapshot;
  mcpImportCandidates?: McpImportCandidate[];
  activeTabGemini: {
    tabId: number;
    platform?: WebModelPlatform;
    conversationKey: string;
    documentId: string;
    generating: boolean;
    hasDraft: boolean;
    nativeConfirmationPending?: string | null;
  } | null;
  checkpoint: TaskCheckpoint | null;
}

export type SidePanelActionMessage =
  | { channel: 'gcb:ui-action'; action: 'getState' }
  | { channel: 'gcb:ui-action'; action: 'openSetupPage' }
  | { channel: 'gcb:ui-action'; action: 'openActivityPage' }
  | { channel: 'gcb:ui-action'; action: 'openWorkbenchPage' }
  | { channel: 'gcb:ui-action'; action: 'focusGeminiTab'; tabId?: number; platform?: WebModelPlatform }
  | { channel: 'gcb:ui-action'; action: 'failoverPlatform'; targetPlatform: WebModelPlatform }
  | {
      channel: 'gcb:ui-action';
      action: 'updateOutputFilter';
      patch: { enableBuiltinCompactor?: boolean; enableRtk?: boolean };
    }
  | { channel: 'gcb:ui-action'; action: 'enqueueSteering'; instruction: string }
  | { channel: 'gcb:ui-action'; action: 'steerSubagent'; subagentId: string; instruction: string }
  | { channel: 'gcb:ui-action'; action: 'stopSubagent'; subagentId: string }
  | { channel: 'gcb:ui-action'; action: 'applySubagentWorktree'; subagentId: string }
  | { channel: 'gcb:ui-action'; action: 'discardSubagentWorktree'; subagentId: string }
  | { channel: 'gcb:ui-action'; action: 'stopBackgroundJob'; jobId: string }
  | { channel: 'gcb:ui-action'; action: 'requestCompaction' }
  | { channel: 'gcb:ui-action'; action: 'restoreLatestCheckpoint' }
  | { channel: 'gcb:ui-action'; action: 'checkConnection' }
  | { channel: 'gcb:ui-action'; action: 'pickWorkspace' }
  | { channel: 'gcb:ui-action'; action: 'selectWorkspace'; workspaceId: string }
  | { channel: 'gcb:ui-action'; action: 'revokeWorkspace'; workspaceId: string }
  | { channel: 'gcb:ui-action'; action: 'refreshMcpHub' }
  | { channel: 'gcb:ui-action'; action: 'scanMcpImports' }
  | { channel: 'gcb:ui-action'; action: 'importMcpJson'; jsonText: string }
  | { channel: 'gcb:ui-action'; action: 'toggleMcpServer'; serverId: string; enabled: boolean }
  | { channel: 'gcb:ui-action'; action: 'removeMcpServer'; serverId: string }
  | {
      channel: 'gcb:ui-action';
      action: 'updateMcpToolPolicy';
      serverId: string;
      toolName: string;
      enabled?: boolean;
      readOnlyOverride?: boolean;
    }
  | { channel: 'gcb:ui-action'; action: 'setProjectMcpTrust'; workspaceId: string; trusted: boolean }
  | {
      channel: 'gcb:ui-action';
      action: 'updatePreferences';
      patch: {
        mode?: PermissionMode;
        autoSend?: boolean;
        agentAllowedCommands?: string[];
        selectedWorkspaceId?: string | null;
        maxConcurrentWorkers?: number;
        preferredPlatform?: WebModelPlatform;
      };
    }
  | { channel: 'gcb:ui-action'; action: 'startTask'; userTask: string }
  | { channel: 'gcb:ui-action'; action: 'confirmSend' }
  | { channel: 'gcb:ui-action'; action: 'sendProtocolReminder' }
  | { channel: 'gcb:ui-action'; action: 'decideApproval'; decision: 'allow_once' | 'reject' }
  | { channel: 'gcb:ui-action'; action: 'pause' }
  | { channel: 'gcb:ui-action'; action: 'resume' }
  | { channel: 'gcb:ui-action'; action: 'stop' }
  | { channel: 'gcb:ui-action'; action: 'exportLogs' }
  | { channel: 'gcb:ui-action'; action: 'clearLogs' };

export type ContentCommandResponse =
  | { ok: true; snapshot: ConversationSnapshot }
  | { ok: true; receipt: SendReceipt }
  | { ok: true }
  | { ok: false; error: string };
