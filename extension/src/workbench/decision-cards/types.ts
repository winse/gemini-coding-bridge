import { FileLockDecisionAction, ResolveFileLockResult } from '../../agent/file-lock';
import { BridgeDashboardState } from '../../runtime-messages';
import { SubagentSummaryRecord, TaskCheckpoint } from '../../storage/indexeddb';
import { ApprovalPolicy, WebModelPlatform } from '../../storage/preferences';

export interface DecisionCardsStore {
  resumeInFlight: boolean;
  protocolResetInFlight: boolean;
  simpleContinueInFlight: boolean;
  fileLockActionInFlight: FileLockDecisionAction | null;
}

export function createDecisionCardsStore(): DecisionCardsStore {
  return {
    resumeInFlight: false,
    protocolResetInFlight: false,
    simpleContinueInFlight: false,
    fileLockActionInFlight: null,
  };
}

export interface DecisionContinueAction {
  label: string;
  message: string;
  tip: string;
}

export interface DecisionCardsControllerCallbacks {
  focusGeminiTab(tabId?: number, platform?: WebModelPlatform): Promise<void>;
  decideApproval(
    decision: 'allow_once' | 'allow_session' | 'reject',
    opts?: { setApprovalPolicy?: ApprovalPolicy },
  ): Promise<void>;
  resolveFileLock?(decision: FileLockDecisionAction): Promise<ResolveFileLockResult | void>;
  switchConversation?(params: {
    platform: WebModelPlatform;
    conversationKey: string;
    route?: string;
    sessionTabId?: number;
    openInNewTab?: boolean;
  }): Promise<{
    openedNewTab?: boolean;
    switchedTab?: boolean;
  } | void>;
  confirmSend(opts?: { enableAutoSend?: boolean }): Promise<void>;
  resetSession?(opts?: {
    workspaceId?: string;
    projectId?: string;
    openInNewTab?: boolean;
    forceInPlace?: boolean;
  }): Promise<{ openedNewTab?: boolean } | void>;
  sendProtocolReminder?(): Promise<void>;
  failoverPlatform?(targetPlatform: WebModelPlatform): Promise<void>;
  resume(): Promise<void>;
  stop(): Promise<void>;
}

export interface DecisionCardsRenderContext {
  store: DecisionCardsStore;
  controller: DecisionCardsControllerCallbacks;
  state: BridgeDashboardState | null;
  getState: () => BridgeDashboardState | null;
  checkpoint: TaskCheckpoint | null;
  subagents: readonly SubagentSummaryRecord[];
  currentPlatform: WebModelPlatform;
  isAutoSending: boolean;
  isBoundConversationMismatch: boolean;
  boundConvKey: string | null;
  activeConvKey: string | null;
  viewingSubagent: SubagentSummaryRecord | null;
  formatConvShort: (key: string) => string;
  render: () => void;
  showToast: (msg: string) => void;
  hideTip: () => void;
  onInspectSubagent: (subagentId: string) => void;
  onRequestCompact: () => void;
  onSimpleContinueClick: (message?: string, label?: string) => Promise<void>;
  onFailoverTo: (targetPlatform: WebModelPlatform) => Promise<void>;
}
