export const GCB_UI_ROOT_SELECTOR = '#gcb-inpage-workbench-host, [data-gcb-ui="true"]';

export const THOUGHTS_CONTAINER_SELECTOR =
  'model-thoughts, thoughts-container, thinking-process, .thoughts-container, .model-thoughts, [data-test-id="model-thoughts"], [data-test-id="thoughts-content"], [data-test-id="thought-block"], ms-thought-chunk';

export function isInsideGcbUi(el: Element | null): boolean {
  return Boolean(el && el.closest(GCB_UI_ROOT_SELECTOR));
}

export function isInsideThoughts(el: Element | null): boolean {
  return Boolean(el && el.closest(THOUGHTS_CONTAINER_SELECTOR));
}

/**
 * Checks whether `node` sits inside a hidden/screen-reader subtree strictly within `turnRoot`
 * (stopping before `turnRoot` so outer pane hiding such as Workbench full-page mode never suppresses extraction).
 */
export function isHiddenWithinTurn(node: Element, turnRoot: Element): boolean {
  let cur: Element | null = node;
  while (cur && cur !== turnRoot) {
    if (
      cur.hasAttribute('hidden') ||
      cur.getAttribute('aria-hidden') === 'true' ||
      cur.classList.contains('cdk-visually-hidden') ||
      cur.classList.contains('sr-only') ||
      cur.classList.contains('visually-hidden')
    ) {
      return true;
    }
    const htmlEl = cur as HTMLElement;
    if (htmlEl.style && (htmlEl.style.display === 'none' || htmlEl.style.visibility === 'hidden')) {
      return true;
    }
    cur = cur.parentElement;
  }
  return false;
}

export function isElementVisible(el: Element): boolean {
  if (isInsideGcbUi(el)) return false;
  if (el.hasAttribute('hidden') || el.getAttribute('aria-hidden') === 'true') {
    return false;
  }
  if (el.closest('[hidden], [aria-hidden="true"]')) {
    return false;
  }
  const view = el.ownerDocument?.defaultView;
  if (view && typeof view.getComputedStyle === 'function') {
    try {
      let cur: Element | null = el;
      let depth = 0;
      while (cur && depth < 12) {
        const style = view.getComputedStyle(cur);
        if (
          style.display === 'none' ||
          style.visibility === 'hidden' ||
          style.visibility === 'collapse' ||
          (style.opacity !== '' && Number(style.opacity) === 0)
        ) {
          return false;
        }
        cur = cur.parentElement;
        depth += 1;
      }
    } catch {
      // Ignore detached node style lookup errors
    }
  }
  return true;
}

export function isButtonInteractable(el: HTMLButtonElement): boolean {
  if (!isElementVisible(el)) return false;
  if (el.disabled || el.getAttribute('aria-disabled') === 'true') {
    return false;
  }
  if (
    el.classList.contains('disabled') ||
    el.classList.contains('mat-mdc-button-disabled') ||
    el.classList.contains('mdc-icon-button--disabled')
  ) {
    return false;
  }
  const view = el.ownerDocument?.defaultView;
  if (view && typeof view.getComputedStyle === 'function') {
    try {
      const style = view.getComputedStyle(el);
      if (style.pointerEvents === 'none') {
        return false;
      }
    } catch {
      // Ignore detached node style lookup errors
    }
  }
  return true;
}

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
    'button.send-button:not(.stop)',
    'button[data-test-id="send-button"]',
    '.send-button-container button:not(.stop)',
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
    'button.send-button.stop',
    'button[data-test-id="stop-button"]',
    'button[aria-label*="Stop response" i]',
    'button[aria-label*="Stop generating" i]',
    'button[aria-label="Stop" i]',
    'button[aria-label*="停止生成"]',
    'button[aria-label*="停止回应"]',
    'button[aria-label*="停止回答"]',
    'button[aria-label*="停止回應"]',
    'button[aria-label="停止"]',
    '[data-gcb-role="stop-button"]',
  ],
  assistantMessages: [
    'model-response',
    '[data-message-author-role="model"]',
    '[data-test-id="model-response"]',
    '[data-gcb-role="assistant-message"]',
  ],
  userMessages: [
    'user-query',
    '[data-message-author-role="user"]',
    '[data-test-id="user-query"]',
    '[data-gcb-role="user-message"]',
  ],
  streamingIndicators: [
    'model-response[data-streaming="true"]',
    'model-response[aria-busy="true"]',
    '[data-message-author-role="model"][aria-busy="true"]',
    '[data-gcb-role="assistant-message"][aria-busy="true"]',
    '[data-generating="true"]',
    '.response-streaming',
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
  predicate?: (el: T) => boolean,
): T | null {
  for (const sel of selectors) {
    const matches = root.querySelectorAll<T>(sel);
    for (const el of matches) {
      if (isElementVisible(el) && (!predicate || predicate(el))) {
        return el;
      }
    }
  }
  return null;
}

export function queryAllOrdered(root: ParentNode, selectors: readonly string[]): HTMLElement[] {
  for (const sel of selectors) {
    const list = Array.from(root.querySelectorAll<HTMLElement>(sel)).filter(
      (el) => !isInsideGcbUi(el),
    );
    if (list.length > 0) {
      return list;
    }
  }
  return [];
}
