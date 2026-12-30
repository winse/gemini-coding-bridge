export type FlowStage = 'image' | 'video';

export type FlowGenerationMode =
  | 'text_to_image'
  | 'frames_to_video'
  | 'ingredients_to_video';

export type FlowAspectRatio = '16:9' | '9:16';

export type FlowAssetRole = 'start_frame' | 'end_frame' | 'ingredient';

export type FlowPauseReason =
  | 'AUTH_REQUIRED'
  | 'CAPTCHA_DETECTED'
  | 'QUOTA_EXHAUSTED'
  | 'RATE_LIMITED_429'
  | 'SELECTOR_BROKEN'
  | 'TRUSTED_CLICK_REQUIRED'
  | 'SUBMISSION_UNCONFIRMED'
  | 'SUBMITTED_DELIVERY_TIMEOUT'
  | 'START_FRAME_ATTACH_FAILED'
  | 'USER_PAUSED';

export interface FlowLoopbackAssetTicket {
  port: number;
  path: string;
  filename: string;
  role: FlowAssetRole;
  mimeType?: string;
}

export interface FlowLoopbackUploadTicket {
  port: number;
  path: string;
  filename: string;
  savedRelPath: string;
  variantIndex: number;
  stage: FlowStage;
}

/** Sanitized metadata for a media card currently rendered by the Flow canvas. */
export interface FlowAssetCardSnapshot {
  stage: FlowStage;
  assetId?: string;
  tileId?: string;
  mediaUrl?: string;
  downloadUrl?: string;
  label?: string;
  ready: boolean;
}

/** Host -> Extension control frames (strictly <= 768 KiB JSON, zero Base64 media). */
export type FlowHostCommand =
  | {
      type: 'flow.inspect';
      requestId: string;
      ensureTabOpen: boolean;
      autoDisableAgentMode: boolean;
    }
  | {
      type: 'flow.exec_shot';
      requestId: string;
      projectId: string;
      shotId: string;
      stage: FlowStage;
      mode: FlowGenerationMode;
      composedPrompt: string;
      /** Optional previously observed Flow project/chat route used to recover from the home page. */
      routeHint?: string;
      model: string;
      aspectRatio: FlowAspectRatio;
      outputCount: 1 | 2;
      dryRun?: boolean;
      /** Prefer reusing existing in-project card IDs before uploading via loopbackAssetTickets. */
      inProjectAssetIds?: string[];
      loopbackAssetTickets?: FlowLoopbackAssetTicket[];
      /** Single-use loopback PUT upload tickets for zero-popup direct save into project directory. */
      outputUploadTickets?: FlowLoopbackUploadTicket[];
      /** Target paths relative to `Downloads/FlowStudio/`. */
      targetRelPaths: string[];
      /** Optional timeout override in milliseconds for asset generation. */
      timeoutMs?: number;
    }
  | {
      type: 'flow.pause_queue';
      reason?: string;
    }
  | {
      type: 'flow.restart_tab';
      requestId: string;
    };

/** Extension -> Host event frames (strictly <= 768 KiB JSON). */
export type FlowExtensionEvent =
  | {
      type: 'flow.inspect_result';
      requestId: string;
      authenticated: boolean;
      activeRoute: string;
      agentModeDisabled: boolean;
      captchaDetected?: boolean;
      captchaDetail?: string;
      creditsRemaining?: number;
      availableModels: string[];
      degradedAnchors: string[];
      brokenAnchors: string[];
      readyAssets?: FlowAssetCardSnapshot[];
      sanitizedSummary?: string;
    }
  | {
      type: 'flow.shot_submitted';
      requestId: string;
      shotId: string;
      rpcBatchId?: string;
      dryRun?: boolean;
      reusedInProjectAssets?: string[];
      uploadedLoopbackAssets?: string[];
    }
  | {
      type: 'flow.asset_saved';
      requestId: string;
      shotId: string;
      variantIndex: number;
      savedRelPath: string;
      inProjectAssetId?: string;
    }
  | {
      type: 'flow.paused_needs_human';
      requestId?: string;
      reason: FlowPauseReason;
      detail: string;
    }
  | {
      type: 'flow.tab_restarted';
      requestId: string;
      tabId: number;
      authenticated: boolean;
    };

export interface FlowInspectSnapshot {
  authenticated: boolean;
  activeRoute: string;
  agentModeDisabled: boolean;
  agentModeToggledOff: boolean;
  captchaDetected: boolean;
  captchaDetail?: string;
  creditsRemaining?: number;
  availableModels: string[];
  currentMode?: FlowGenerationMode | null;
  degradedAnchors: string[];
  brokenAnchors: string[];
  readyAssets?: FlowAssetCardSnapshot[];
  sanitizedSummary: string;
}

export type FlowNetHookEventKind =
  | 'rpc_request_started'
  | 'rpc_submitted'
  | 'generation_completed'
  | 'rate_limited'
  | 'auth_expired'
  | 'quota_exhausted';

export interface FlowNetHookEvent {
  kind: FlowNetHookEventKind;
  status: number;
  endpoint: string;
  rpcBatchId?: string;
  mediaUrls?: string[];
  inProjectAssetIds?: string[];
  creditsRemaining?: number;
  errorDetail?: string;
  timestampMs: number;
}

export const FLOW_NET_HANDSHAKE_EVENT = 'gcb:flow-net-handshake';
export const FLOW_NET_MESSAGE_SOURCE = 'gcb-flow-net-hook-v1';

export interface FlowNetPostMessageEnvelope {
  source: typeof FLOW_NET_MESSAGE_SOURCE;
  nonce: string;
  payload: FlowNetHookEvent;
}

export type FlowBatchQueueState =
  | 'idle'
  | 'running'
  | 'cooling_down'
  | 'paused_needs_human'
  | 'completed'
  | 'failed';

export interface FlowBatchStatusSnapshot {
  active: boolean;
  projectId?: string;
  title?: string;
  stage?: 'images' | 'videos' | 'postprod' | 'idle';
  state: FlowBatchQueueState;
  completedShots: number;
  totalShots: number;
  currentShotId?: string | null;
  managedTabId?: number | null;
  pauseReason?: FlowPauseReason | null;
  pauseDetail?: string | null;
  degradedAnchors?: string[];
  brokenAnchors?: string[];
  sanitizedDomSummary?: string | null;
  updatedAtMs: number;
}

export type FlowContentCommandMessage =
  | {
      channel: 'gcb:flow-cmd';
      command: Extract<FlowHostCommand, { type: 'flow.inspect' | 'flow.exec_shot' | 'flow.pause_queue' }>;
    };

export interface FlowLoopbackFetchRequestMessage {
  channel: 'gcb:flow-fetch-loopback';
  port: number;
  path: string;
}

export type FlowLoopbackFetchResponseMessage =
  | {
      ok: true;
      mimeType: string;
      base64Data: string;
    }
  | {
      ok: false;
      error: string;
    };

export interface FlowContentEventMessage {
  channel: 'gcb:flow-event';
  event: FlowExtensionEvent;
}

export interface FlowSlotAssetsMessage {
  channel: 'gcb:flow-slot-assets';
  requestId: string;
  assetIds: string[];
}

export interface FlowLoopbackSaveMediaRequestMessage {
  channel: 'gcb:flow-save-media-loopback';
  requestId: string;
  shotId: string;
  ticket: FlowLoopbackUploadTicket;
  mediaUrl?: string;
  base64Data?: string;
  mimeType?: string;
  inProjectAssetId?: string;
}

export type FlowLoopbackSaveMediaResponseMessage =
  | {
      ok: true;
      savedRelPath: string;
      bytes: number;
    }
  | {
      ok: false;
      error: string;
      wrongMediaType?: boolean;
    };

export type FlowTrustedInputAction =
  | 'nudge_prompt'
  | 'click'
  | 'nudge_and_click'
  | 'replace_prompt_and_click';

export interface FlowTrustedInputRequestMessage {
  channel: 'gcb:flow-trusted-input';
  action: FlowTrustedInputAction;
  promptX?: number;
  promptY?: number;
  /** Temporary `data-gcb-trusted-target` token on the prompt element so CDP re-measures coordinates after debugger infobar reflow. */
  promptMarker?: string;
  promptText?: string;
  buttonX?: number;
  buttonY?: number;
  /** Temporary `data-gcb-trusted-target` token on the target button so CDP re-measures coordinates after debugger infobar reflow. */
  buttonMarker?: string;
}

export type FlowTrustedInputResponseMessage =
  | {
      ok: true;
      action: FlowTrustedInputAction;
    }
  | {
      ok: false;
      error: string;
      /** Set only when the background knows it never reached the Generate click. */
      clickNotDispatched?: true;
    };
