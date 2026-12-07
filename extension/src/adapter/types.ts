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
  | { type: 'platform_blocked'; reason: string; snapshot: ConversationSnapshot };

export interface PlatformAdapter {
  snapshot(): Promise<ConversationSnapshot>;
  send(text: string, expected: Pick<ConversationBinding, 'documentId' | 'conversationKey'>): Promise<SendReceipt>;
  observe(listener: (event: AdapterEvent) => void): () => void;
  stopGeneration(): Promise<void>;
  markTurnBaseline(snapshot: ConversationSnapshot): void;
}
