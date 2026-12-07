export interface ConversationSnapshot {
  route: string;
  conversationKey: string;
  assistantMessageKey: string | null;
  userMessageKey: string | null;
  assistantTurnCount: number;
  userTurnCount: number;
  text: string;
  gcbCodeBlocks: string[];
  generating: boolean;
  /** True when Gemini Web is actively invoking a native Cloud Extension / Customize -> Connector */
  cloudToolBusy?: boolean;
  /** Non-null when Gemini Web is showing a native Cloud Connector confirmation card awaiting user click */
  nativeConfirmationPending?: string | null;
  draft: string;
  error: string | null;
  platformBlocked: boolean;
  documentId: string;
}

export interface ConversationBinding {
  tabId: number;
  documentId: string;
  conversationKey: string;
  workspaceId: string;
}

export interface SendReceipt {
  ok: boolean;
  submittedAtMs: number;
  userMessageKey: string | null;
  assistantBaselineKey: string | null;
  assistantBaselineCount: number;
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
  | { type: 'platform_blocked'; reason: string; snapshot: ConversationSnapshot }
  | { type: 'native_confirmation_pending'; summary: string; snapshot: ConversationSnapshot };

export interface PlatformAdapter {
  snapshot(): Promise<ConversationSnapshot>;
  send(text: string, expected: Pick<ConversationBinding, 'documentId' | 'conversationKey'>): Promise<SendReceipt>;
  observe(listener: (event: AdapterEvent) => void): () => void;
  stopGeneration(): Promise<void>;
  markTurnBaseline(snapshot: ConversationSnapshot): void;
}
