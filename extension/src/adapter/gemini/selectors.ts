import {
  createLiveSelectorTable,
  DomHealthReport,
  runDomSelectorHealthProbe,
  TieredSelectorChain,
} from '../common/selector-health';

export const GEMINI_TIERED_SELECTORS = {
  composerInputs: {
    primary: [
      'rich-textarea [contenteditable="true"][role="textbox"]',
      'rich-textarea .ql-editor[contenteditable="true"]',
      'rich-textarea [contenteditable="true"]',
      // 2026-12 Gemini redesigned home page (/app, React UI): no <rich-textarea> wrapper.
      '[data-testid="prompt-input"][contenteditable="true"]',
    ],
    fallback: [
      'div[contenteditable="true"][role="textbox"]',
      '[contenteditable="true"][aria-label*="Gemini" i]',
      '[contenteditable="true"][aria-label*="提示"]',
      '[contenteditable="true"][aria-label*="prompt" i]',
    ],
    semantic: [
      'textarea[aria-label*="Gemini"]',
      'textarea[aria-label*="提示"]',
      'textarea[aria-label*="prompt" i]',
      '[data-gcb-role="composer-input"]',
    ],
  },
  sendButtons: {
    primary: [
      'button.send-button:not(.stop)',
      'button[data-test-id="send-button"]',
      'button[data-testid="send-button"]',
      '.send-button-container button:not(.stop)',
    ],
    fallback: [
      'button[aria-label*="Send message" i]',
      'button[aria-label*="Send" i]',
      'button[aria-label*="Submit" i]',
      'button[aria-label*="发送"]',
      'button[aria-label*="傳送"]',
      'button[aria-label*="提交"]',
    ],
    semantic: [
      'button[mattooltip*="Send" i]',
      'button[mattooltip*="发送"]',
      'button.submit',
      '[data-gcb-role="send-button"]',
    ],
  },
  stopButtons: {
    primary: [
      'button.send-button.stop',
      'button[data-test-id="stop-button"]',
      'button[data-testid="stop-button"]',
    ],
    fallback: [
      'button[aria-label*="Stop response" i]',
      'button[aria-label*="Stop generating" i]',
      'button[aria-label="Stop" i]',
      'button[aria-label*="停止生成"]',
      'button[aria-label*="停止回应"]',
      'button[aria-label*="停止回答"]',
      'button[aria-label*="停止回應"]',
      'button[aria-label="停止"]',
    ],
    semantic: ['[data-gcb-role="stop-button"]'],
  },
  assistantMessages: {
    primary: ['model-response'],
    fallback: ['[data-message-author-role="model"]', '[data-test-id="model-response"]'],
    semantic: ['[data-gcb-role="assistant-message"]'],
  },
  userMessages: {
    primary: ['user-query'],
    fallback: ['[data-message-author-role="user"]', '[data-test-id="user-query"]'],
    semantic: ['[data-gcb-role="user-message"]'],
  },
  streamingIndicators: {
    primary: ['model-response[data-streaming="true"]', 'model-response[aria-busy="true"]'],
    fallback: ['[data-message-author-role="model"][aria-busy="true"]', '.response-streaming'],
    semantic: ['[data-gcb-role="assistant-message"][aria-busy="true"]', '[data-generating="true"]'],
  },
  cloudConnectorBusyIndicators: {
    primary: ['tool-call-step[data-status="running"]', 'mcp-tool-call[data-status="running"]'],
    fallback: ['extension-processing', 'mat-progress-spinner', 'mat-spinner'],
    semantic: ['[data-gcb-role="cloud-connector-busy"]'],
  },
  nativeConnectorConfirmCards: {
    primary: [
      'action-confirmation-card',
      'tool-confirmation-card',
      'mcp-confirmation-card',
      'extension-confirmation-card',
    ],
    fallback: ['[data-test-id*="confirmation-card"]', '[class*="confirmation-card" i]'],
    semantic: ['[data-gcb-role="native-connector-confirm"]'],
  },
  gcbCodeBlocks: {
    primary: ['pre code.language-gcb', 'code[data-language="gcb"]'],
    fallback: ['code-block[data-lang="gcb"] pre'],
    semantic: ['pre[data-gcb-fence="true"]'],
  },
  platformAlertBanners: {
    primary: ['[role="alert"]'],
    fallback: [],
    semantic: ['[data-gcb-role="platform-error"]'],
  },
} as const satisfies Record<string, TieredSelectorChain>;

export const GEMINI_SELECTORS = /*#__PURE__*/ createLiveSelectorTable('gemini', GEMINI_TIERED_SELECTORS);

export function probeGeminiDomHealth(doc: Document, locationHref: string): DomHealthReport {
  return runDomSelectorHealthProbe('gemini', doc, locationHref, [
    { anchor: 'composerInputs', chain: GEMINI_TIERED_SELECTORS.composerInputs, required: true },
    { anchor: 'sendButtons', chain: GEMINI_TIERED_SELECTORS.sendButtons, required: false },
    { anchor: 'assistantMessages', chain: GEMINI_TIERED_SELECTORS.assistantMessages, required: false },
    { anchor: 'userMessages', chain: GEMINI_TIERED_SELECTORS.userMessages, required: false },
    { anchor: 'stopButtons', chain: GEMINI_TIERED_SELECTORS.stopButtons, required: false },
  ]);
}
