import type { ComposerImageAttachment } from '../../runtime-messages';
import type { PersistedModelSelection } from '../../storage/preferences';

export type PlatformBlockKind = 'captcha' | 'auth_expired' | 'rate_limit' | 'platform_blocked';

export interface ConversationSnapshot {
  route: string;
  conversationKey: string;
  /** Human-readable active conversation title extracted from native sidebar/header/document title. */
  conversationTitle?: string | null;
  assistantMessageKey: string | null;
  userMessageKey: string | null;
  assistantTurnCount: number;
  userTurnCount: number;
  text: string;
  gcbCodeBlocks: string[];
  /** Clean DOM-extracted human-readable prose with GCB code blocks, thoughts, and SR chrome removed */
  displayProse?: string;
  /** True when the latest assistant turn displays visible completion action controls (e.g. feedback/redo/copy toolbar). */
  hasResponseActions?: boolean;
  /** True when the latest assistant turn DOM contains an active/in-progress GCB protocol code block */
  streamingGcbBlock?: boolean;
  /** Raw content of the latest GCB code block (even partial mid-stream) for structured UI preview */
  streamingGcbRaw?: string;
  /** Total character length of rendered reasoning/thought blocks inside the latest assistant turn (for idle watchdog progress). */
  thinkingTextLength?: number;
  /** Live human-readable intermediate thinking/process status headline extracted while generating (never saved as final prose). */
  thinkingStatus?: string | null;
  /** True when live thinking status was detected in a pending turn container after the latest user message before the model-response node mounted. */
  pendingAssistantTurn?: boolean;
  generating: boolean;
  /** True when Gemini Web is actively invoking a native Cloud Extension / Customize -> Connector */
  cloudToolBusy?: boolean;
  /** Non-null when Gemini Web is showing a native Cloud Connector confirmation card awaiting user click */
  nativeConfirmationPending?: string | null;
  draft: string;
  /**
   * True only while the in-page workbench is shown in full-screen mode (it fully occludes the native page,
   * so any text in the page composer is stale and may be silently overwritten). Set by the content script.
   */
  workbenchFull?: boolean;
  /** True when a visible composer input box is currently mounted on the page */
  composerReady?: boolean;
  /** Normalized text content of the latest rendered user message turn */
  lastUserText?: string;
  error: string | null;
  platformBlocked: boolean;
  /** Structured category when `platformBlocked` is true (V12 P2.3). */
  platformBlockKind?: PlatformBlockKind | null;
  documentId: string;
}

export interface DomTranscriptTurn {
  role: 'user' | 'assistant';
  index: number;
  messageKey: string;
  rawText: string;
  /** Clean DOM-extracted human-readable prose for assistant turns (GCB blocks & chrome stripped). */
  displayProse?: string;
  /** Extracted standalone GCB/1 code block JSON strings for assistant turns. */
  gcbCodeBlocks?: string[];
  /** True when a user turn is an internal machine-generated GCB result/reminder envelope. */
  isInternalGcbEnvelope?: boolean;
  /** Extracted clean user prompt text when sent via a GCB prompt wrapper. */
  extractedUserPrompt?: string;
  /** Extracted mid-run steering instructions injected alongside an internal GCB envelope. */
  extractedSteeringTexts?: string[];
}

export interface ConversationTranscript {
  route: string;
  conversationKey: string;
  documentId: string;
  generating: boolean;
  turns: DomTranscriptTurn[];
}

export interface ConversationBinding {
  tabId: number;
  documentId: string;
  conversationKey: string;
  route?: string;
  workspaceId: string;
}

export interface TextAttachmentPayload {
  filename: string;
  content: string;
  mimeType: string;
  fallbackFullText: string;
}

export interface SendReceipt {
  ok: boolean;
  submittedAtMs: number;
  userMessageKey: string | null;
  assistantBaselineKey: string | null;
  assistantBaselineCount: number;
  /** V7 P1: True when payload was submitted via `.txt` attachment transport. */
  attachmentUsed?: boolean;
  /** V7 P1: True when `.txt` attachment transport failed/timed out and fell back to plain text. */
  attachmentFallbackUsed?: boolean;
  /** Observed frontend composer character cap when the host editor silently truncated our draft. */
  composerMaxChars?: number;
  error?: {
    code: string;
    message: string;
  };
}

export type AdapterEvent =
  | { type: 'snapshot'; snapshot: ConversationSnapshot }
  | { type: 'turn_streaming'; snapshot: ConversationSnapshot }
  | { type: 'turn_completed'; snapshot: ConversationSnapshot }
  | { type: 'route_changed'; previousKey: string; currentKey: string; snapshot: ConversationSnapshot }
  | { type: 'platform_blocked'; reason: string; blockKind?: PlatformBlockKind; snapshot: ConversationSnapshot }
  | { type: 'native_confirmation_pending'; summary: string; snapshot: ConversationSnapshot };

export interface SendMessageOptions {
  /** Allow replacing an existing draft inside the composer (used when editing an unsent turn). */
  replaceDraft?: boolean;
  /** Dedicated Dock worker tab may recover a stale controlled-editor value from a prior task. */
  dedicatedWorker?: boolean;
  /** V7 P1: Optional `.txt` attachment payload for large tool results (>16 KiB). */
  attachment?: TextAttachmentPayload;
  /** Optional override for attachment upload settle timeout (default 6000ms, mainly for tests). */
  attachmentSettleTimeoutMs?: number;
  /** Optional explicit model selection to apply before sending (e.g. chosen in history editor). */
  desiredModel?: PersistedModelSelection;
  /** Fail closed when an explicit Dock selection cannot be verified on the page. */
  requireModel?: boolean;
}

export interface SyncComposerImagesParams {
  images: ComposerImageAttachment[];
  addedImages?: ComposerImageAttachment[];
  removedImageNames?: string[];
  imagesModified?: boolean;
  /** Make the composer hold exactly `images` (clears stale previews first) without stealing keyboard focus. */
  replaceAll?: boolean;
}

export interface EditUserTurnParams {
  originalText: string;
  newText: string;
  userTurnIndex: number;
  /** 0-based index of the target real user turn across all sent user turns in the conversation checkpoint. */
  absoluteUserTurnIndex?: number;
  /** Total count of sent real user turns in the conversation checkpoint (used to recompute shifted index as lazy history loads). */
  totalSentUserTurns?: number;
  /** True when `originalText` appears strictly once among all real user messages in the conversation checkpoint. */
  isUniqueOriginalText?: boolean;
  /** Clean text of the immediately preceding real user turn (disambiguates duplicate text in virtualized windows). */
  prevUserText?: string;
  /** Clean text of the immediately following real user turn (disambiguates duplicate text in virtualized windows). */
  nextUserText?: string;
  domMessageKey?: string;
  targetSessionId?: string;
  /** Minimum monotonic Workbench round for this edited turn (upgrades stale merged-session rounds in DOM). */
  targetRound?: number;
  /** Corresponding request ID (e.g. `r51`) when upgrading a stale merged-session round in DOM. */
  targetRequestId?: string;
  /** Original GCB session ID embedded in the target DOM turn before editing (may differ from `targetSessionId` in merged/forked sessions). */
  expectedGcbSessionId?: string;
  /** All known GCB session IDs belonging to this conversation (current + merged sessions). */
  knownGcbSessionIds?: string[];
  /** Original GCB round embedded in the target DOM turn before editing, used to disambiguate virtualized/repeated turns. */
  expectedGcbRound?: number;
  /** V9: Freshly hydrated [GCB_MENTION_CONTEXT_START]...[GCB_MENTION_CONTEXT_END] block for edited @file mentions. */
  hydratedMentionContext?: string;
  desiredModel?: PersistedModelSelection;
  /** True when the user explicitly selected/switched a model in the inline history editor. */
  modelChanged?: boolean;
  images?: ComposerImageAttachment[];
  addedImages?: ComposerImageAttachment[];
  removedImageNames?: string[];
  imagesModified?: boolean;
}

export interface EditUserTurnResult {
  method: 'native-edit' | 'not-found';
  reason?: string;
  /** True when the turn was editable in-place, but the page's inline turn editor does not support image edits. */
  imagesUnsupportedInInlineEditor?: boolean;
  /** Number of assistant turns strictly preceding the edited user turn in DOM order. */
  baselineAssistantCount?: number;
  /** Stable messageKey of the assistant turn immediately preceding the edited user turn. */
  baselineAssistantKey?: string | null;
  /** Exact turn signature of the assistant turn directly after the edited turn prior to editing. */
  replacedAssistantSignature?: string | null;
  /** Exact turn signature of the last assistant turn in the DOM prior to editing. */
  preEditTailSignature?: string | null;
  /** Raw text of the replaced / tail assistant turns prior to editing (for AI Studio provenance). */
  replacedAssistantTexts?: string[];
  /** Stable DOM message key of the edited user turn after submission, if resolvable. */
  editedDomMessageKey?: string;
  /** GCB/1 identity embedded inside the submitted prompt text (if GCB-wrapped). */
  gcbIdentity?: {
    sessionId: string;
    requestId: string;
    round: number;
  };
}

export interface RetryLastTurnOptions {
  /** Assistant turn count prior to the current round's outbound prompt (guards against regenerating older turns). */
  baselineAssistantCount?: number;
  /** Assistant message key prior to the current round's outbound prompt. */
  baselineAssistantKey?: string | null;
}

export interface RetryLastTurnResult {
  ok: boolean;
  method: 'error-retry' | 'regenerate' | 'rerun-user' | 'not-found';
  reason?: string;
}

export interface PlatformAdapter {
  snapshot(): Promise<ConversationSnapshot>;
  send(
    text: string,
    expected: Pick<ConversationBinding, 'documentId' | 'conversationKey'>,
    options?: SendMessageOptions,
  ): Promise<SendReceipt>;
  observe(listener: (event: AdapterEvent) => void): () => void;
  stopGeneration(): Promise<void>;
  markTurnBaseline(snapshot: ConversationSnapshot): void;
  readTranscript?(): Promise<ConversationTranscript>;
  editUserTurn?(params: EditUserTurnParams): Promise<EditUserTurnResult>;
  /** Synchronizes page composer image previews before re-sending an edited unsent draft. */
  syncComposerImages?(params: SyncComposerImagesParams): Promise<void>;
  /** Safely clicks a native Retry / Regenerate / Rerun button for the active failed or stopped turn without touching historical rounds. */
  retryLastTurn?(options?: RetryLastTurnOptions): Promise<RetryLastTurnResult>;
}
