import {
  AdapterEvent,
  ConversationBinding,
  ConversationSnapshot,
  ConversationTranscript,
  SendReceipt,
} from './adapter/types';
import { McpHubSnapshot, McpImportCandidate } from './mcp/catalog';
import { HostHelloInfo, OutputFilterSnapshot, PermissionMode, WorkspaceSummary } from './native/client';
import { SessionThreadSummary } from './storage/history-sync';
import { TaskCheckpoint } from './storage/indexeddb';
import { BridgePreferences, WebModelPlatform } from './storage/preferences';

export const SIDEPANEL_PORT_NAME = 'gcb-sidepanel-ui-port';

export type InPageWorkbenchMode = 'hidden' | 'split' | 'full';

export interface ActiveTaskGuardState {
  active: boolean;
  conversationKey?: string;
  projectName?: string;
  round?: number;
  stateLabel?: string;
  runningSubagents?: number;
  hasPendingResult?: boolean;
}

export type ContentToBackgroundMessage = {
  channel: 'gcb:adapter-event';
  event: AdapterEvent;
};

export interface NavGuardConfirmedMessage {
  channel: 'gcb:nav-guard-confirmed';
  targetUrl: string | null;
  isNewChat: boolean;
}

export interface ModelPickerOptionInfo {
  label: string;
  description?: string;
  selected?: boolean;
  submenuParent?: string;
}

export interface ModelPickerSnapshot {
  currentLabel: string | null;
  options: ModelPickerOptionInfo[];
}

export interface ModelPickerChangedMessage {
  channel: 'gcb:model-picker-changed';
  modelPicker: ModelPickerSnapshot;
}

export interface ComposerImageAttachment {
  id: string;
  name: string;
  mimeType: string;
  dataUrl: string;
  sizeBytes?: number;
}

export type BackgroundToContentMessage =
  | { channel: 'gcb:content-cmd'; cmd: 'snapshot' }
  | { channel: 'gcb:content-cmd'; cmd: 'readTranscript' }
  | {
      channel: 'gcb:content-cmd';
      cmd: 'send';
      text: string;
      expected: Pick<ConversationBinding, 'documentId' | 'conversationKey'>;
    }
  | { channel: 'gcb:content-cmd'; cmd: 'stopGeneration' }
  | {
      channel: 'gcb:content-cmd';
      cmd: 'setWorkbenchMode';
      mode: InPageWorkbenchMode | 'toggle';
    }
  | { channel: 'gcb:content-cmd'; cmd: 'getWorkbenchMode' }
  | { channel: 'gcb:content-cmd'; cmd: 'suppressLauncher'; suppressed: boolean }
  | {
      channel: 'gcb:content-cmd';
      cmd: 'navigateConversation';
      conversationKey: string;
      url: string;
    }
  | {
      channel: 'gcb:content-cmd';
      cmd: 'setNavigationGuard';
      guard: ActiveTaskGuardState;
    }
  | {
      channel: 'gcb:content-cmd';
      cmd: 'getModelPicker';
      openMenu?: boolean;
    }
  | {
      channel: 'gcb:content-cmd';
      cmd: 'selectModelOption';
      label: string;
      submenuParent?: string;
    }
  | {
      channel: 'gcb:content-cmd';
      cmd: 'attachImages';
      images: ComposerImageAttachment[];
    }
  | {
      channel: 'gcb:content-cmd';
      cmd: 'editUserTurn';
      originalText: string;
      newText: string;
      userTurnIndex: number;
    };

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
    hasUnsentCurrentRoundDraft?: boolean;
    nativeConfirmationPending?: string | null;
    boundToCurrentTab?: boolean;
  } | null;
  inPageWorkbenchMode?: InPageWorkbenchMode;
  checkpoint: TaskCheckpoint | null;
  /** Compact list of remembered per-conversation checkpoints across Gemini / AI Studio tabs. */
  recentSessions?: SessionThreadSummary[];
}

export type SidePanelActionMessage =
  | { channel: 'gcb:ui-action'; action: 'getState' }
  | { channel: 'gcb:ui-action'; action: 'openSetupPage' }
  | { channel: 'gcb:ui-action'; action: 'openActivityPage' }
  | {
      channel: 'gcb:ui-action';
      action: 'openWorkbenchPage';
      mode?: InPageWorkbenchMode | 'toggle';
      standalone?: boolean;
    }
  | {
      channel: 'gcb:ui-action';
      action: 'setInPageWorkbenchMode';
      mode: InPageWorkbenchMode | 'toggle';
    }
  | { channel: 'gcb:ui-action'; action: 'bindCurrentTab' }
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
  | { channel: 'gcb:ui-action'; action: 'startTask'; userTask: string; forceNewSession?: boolean }
  | {
      channel: 'gcb:ui-action';
      action: 'continueTask';
      userMessage: string;
      sendImmediately?: boolean;
    }
  | { channel: 'gcb:ui-action'; action: 'resetSession' }
  | {
      channel: 'gcb:ui-action';
      action: 'switchConversation';
      platform: WebModelPlatform;
      conversationKey: string;
      route?: string;
    }
  | { channel: 'gcb:ui-action'; action: 'confirmSend'; enableAutoSend?: boolean }
  | { channel: 'gcb:ui-action'; action: 'sendProtocolReminder' }
  | { channel: 'gcb:ui-action'; action: 'decideApproval'; decision: 'allow_once' | 'reject' }
  | { channel: 'gcb:ui-action'; action: 'pause' }
  | { channel: 'gcb:ui-action'; action: 'resume'; navigateToBound?: boolean }
  | { channel: 'gcb:ui-action'; action: 'stop' }
  | { channel: 'gcb:ui-action'; action: 'exportLogs' }
  | { channel: 'gcb:ui-action'; action: 'clearLogs' };

export type ContentCommandResponse =
  | { ok: true; snapshot: ConversationSnapshot }
  | { ok: true; transcript: ConversationTranscript }
  | { ok: true; receipt: SendReceipt }
  | { ok: true; mode: InPageWorkbenchMode }
  | { ok: true; method: 'spa' | 'reload' }
  | { ok: true; modelPicker: ModelPickerSnapshot }
  | { ok: true; attachedCount: number; method: 'paste' | 'file-input' | 'drop' }
  | { ok: true; method: 'native-edit' | 'not-found' }
  | { ok: true }
  | { ok: false; error: string };
