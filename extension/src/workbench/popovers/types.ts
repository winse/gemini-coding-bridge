import { PermissionMode } from '../../native/client';
import {
  BridgeDashboardState,
  ComposerImageAttachment,
} from '../../runtime-messages';
import {
  ApprovalPolicy,
  FollowUpBehavior,
} from '../../storage/preferences';
import { WorkbenchIconName } from '../icons';
import {
  ConversationLessonSuggestion,
  LessonSaveTarget,
} from '../lesson-suggestion';

export interface ComposerModeOption {
  id: PermissionMode;
  label: string;
  hint: string;
  description: string;
  icon: WorkbenchIconName;
}

export const COMPOSER_MODE_OPTIONS: readonly ComposerModeOption[] = [
  {
    id: 'agent',
    label: 'Agent',
    hint: '自主代理',
    description: '自主读取、编辑代码并按策略执行本地命令与子代理',
    icon: 'infinity',
  },
  {
    id: 'edit',
    label: 'Edit',
    hint: '编辑模式',
    description: '读取代码并按审批策略修改工作区文件',
    icon: 'pencil',
  },
  {
    id: 'ask',
    label: 'Ask',
    hint: '只读问答',
    description: '仅只读检索与问答分析，不修改文件或执行命令',
    icon: 'message-square',
  },
];

export function getComposerModeOption(mode: PermissionMode): ComposerModeOption {
  return (
    COMPOSER_MODE_OPTIONS.find((opt) => opt.id === mode) ?? COMPOSER_MODE_OPTIONS[0]!
  );
}

export function iconForApprovalPolicy(policy: ApprovalPolicy): WorkbenchIconName {
  if (policy === 'full_access') return 'shield-alert';
  if (policy === 'smart') return 'shield-check';
  return 'hand';
}

export interface WorkbenchPopoversStore {
  modeMenuOpen: boolean;
  modePopoverEl: HTMLDivElement | null;
  optimisticMode: PermissionMode | null;
  modePending: boolean;
  approvalMenuOpen: boolean;
  approvalPopoverEl: HTMLDivElement | null;
  handoffInFlight: boolean;
  handoffPopoverOpen: boolean;
  handoffPopoverEl: HTMLDivElement | null;
  handoffClickedInCurrentRun: boolean;
  lastHandoffSessionId: string | null;
  lastHandoffTaskWasActive: boolean;
  lastHandoffPopoverSig: string | null;
  lessonSaveInFlight: { sessionId: string; target: LessonSaveTarget } | null;
  dismissedLessonKeys: Set<string>;
  savedLessonKeys: Set<string>;
  seenLessonKeys: Set<string>;
  latestActiveLessonSuggestion: ConversationLessonSuggestion | null;
  openQueueMenuId: string | null;
  queueMenuPopoverEl: HTMLDivElement | null;
}

export function createWorkbenchPopoversStore(): WorkbenchPopoversStore {
  return {
    modeMenuOpen: false,
    modePopoverEl: null,
    optimisticMode: null,
    modePending: false,
    approvalMenuOpen: false,
    approvalPopoverEl: null,
    handoffInFlight: false,
    handoffPopoverOpen: false,
    handoffPopoverEl: null,
    handoffClickedInCurrentRun: false,
    lastHandoffSessionId: null,
    lastHandoffTaskWasActive: false,
    lastHandoffPopoverSig: null,
    lessonSaveInFlight: null,
    dismissedLessonKeys: new Set<string>(),
    savedLessonKeys: new Set<string>(),
    seenLessonKeys: new Set<string>(),
    latestActiveLessonSuggestion: null,
    openQueueMenuId: null,
    queueMenuPopoverEl: null,
  };
}

export function getEffectiveComposerMode(
  store: WorkbenchPopoversStore,
  state: BridgeDashboardState | null,
): PermissionMode {
  return store.optimisticMode ?? state?.preferences.mode ?? 'agent';
}

export function syncOptimisticModeOnStateUpdate(
  store: WorkbenchPopoversStore,
  nextMode: PermissionMode,
): void {
  if (store.optimisticMode && nextMode === store.optimisticMode) {
    store.optimisticMode = null;
    store.modePending = false;
  }
}

export interface WorkbenchPopoversControllerCallbacks {
  updatePreferences(patch: {
    mode?: PermissionMode;
    approvalPolicy?: ApprovalPolicy;
    followUpBehavior?: FollowUpBehavior;
  }): Promise<void>;
  resetSession?(opts?: {
    workspaceId?: string;
    projectId?: string;
    openInNewTab?: boolean;
    forceInPlace?: boolean;
  }): Promise<{ openedNewTab?: boolean } | void>;
  startTask(userTask: string): Promise<void>;
  continueTask?(userMessage: string, sendImmediately?: boolean): Promise<void>;
  enqueueFollowUp?(message: string): Promise<void>;
  enqueueSteering(instruction: string): Promise<void>;
  deleteQueuedFollowUp?(id: string): Promise<void>;
  restoreComposerImages?(images: ComposerImageAttachment[]): void;
}

export interface WorkbenchPopoversDeps {
  root: HTMLElement;
  controller: WorkbenchPopoversControllerCallbacks;
  getState: () => BridgeDashboardState | null;
  getHandoffLampBtn: () => HTMLButtonElement | null;
  getDraftText: () => string;
  setDraftText: (next: string) => void;
  onPinStreamToBottomForLessonSave: () => void;
  markComposerIntroPlaceholderUsed: (isActiveRun?: boolean) => void;
  hideTip: (remove?: boolean) => void;
  getActiveTipTarget: () => HTMLElement | null;
  closeSidebarMenu: () => void;
  render: () => void;
  showToast: (msg: string) => void;
}
