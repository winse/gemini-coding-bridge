export const GEMINI_SELECTORS = {
  composerInputs: [
    'rich-textarea [contenteditable="true"][role="textbox"]',
    'div[contenteditable="true"][role="textbox"]',
    'textarea[aria-label*="Gemini"]',
    'textarea[aria-label*="提示"]',
    'textarea[aria-label*="prompt" i]',
    '[data-gcb-role="composer-input"]',
  ],
  sendButtons: [
    'button.send-button',
    'button[data-test-id="send-button"]',
    'button[aria-label*="Send message" i]',
    'button[aria-label*="Send" i]',
    'button[aria-label*="Submit" i]',
    'button[aria-label*="发送"]',
    'button[aria-label*="傳送"]',
    'button[aria-label*="提交"]',
    'button[mattooltip*="Send" i]',
    'button[mattooltip*="发送"]',
    'button.submit',
    '[data-gcb-role="send-button"]',
  ],
  stopButtons: [
    'button[aria-label*="Stop response" i]',
    'button[aria-label*="Stop generating" i]',
    'button[aria-label*="Stop" i]',
    'button[aria-label*="停止生成"]',
    'button[aria-label*="停止回应"]',
    'button[aria-label*="停止"]',
    '[data-gcb-role="stop-button"]',
  ],
  assistantMessages: [
    'model-response',
    '[data-message-author-role="model"]',
    '[data-gcb-role="assistant-message"]',
  ],
  userMessages: [
    'user-query',
    '[data-message-author-role="user"]',
    '[data-gcb-role="user-message"]',
  ],
  streamingIndicators: [
    '[aria-busy="true"]',
    '[data-generating="true"]',
    'model-response[data-streaming="true"]',
  ],
  cloudConnectorBusyIndicators: [
    'tool-call-step[data-status="running"]',
    'extension-processing',
    'mat-progress-spinner',
    'mat-spinner',
    '[data-gcb-role="cloud-connector-busy"]',
  ],
  nativeConnectorConfirmCards: [
    'action-confirmation-card',
    'tool-confirmation-card',
    '[data-test-id*="confirmation-card"]',
    '[data-gcb-role="native-connector-confirm"]',
  ],
  gcbCodeBlocks: [
    'pre code.language-gcb',
    'code[data-language="gcb"]',
    'code-block[data-lang="gcb"] pre',
    'pre[data-gcb-fence="true"]',
  ],
  platformAlertBanners: [
    '[role="alert"]',
    '[data-gcb-role="platform-error"]',
  ],
} as const;

export const PLATFORM_BLOCK_KEYWORDS = [
  'quota',
  'rate limit',
  'unusual traffic',
  'captcha',
  'recaptcha',
  'verify you are human',
  '额度已用完',
  '达到上限',
  '验证码',
  '异常流量',
  '无法处理你的请求',
] as const;

export function queryFirstVisible<T extends Element = HTMLElement>(
  root: ParentNode,
  selectors: readonly string[],
): T | null {
  for (const sel of selectors) {
    const matches = root.querySelectorAll<T>(sel);
    for (const el of matches) {
      if (!el.hasAttribute('hidden') && el.getAttribute('aria-hidden') !== 'true') {
        return el;
      }
    }
  }
  return null;
}

export function queryAllOrdered(root: ParentNode, selectors: readonly string[]): HTMLElement[] {
  for (const sel of selectors) {
    const list = Array.from(root.querySelectorAll<HTMLElement>(sel));
    if (list.length > 0) {
      return list;
    }
  }
  return [];
}
