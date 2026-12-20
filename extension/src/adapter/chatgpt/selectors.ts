import { isButtonInteractable, isInsideGcbUi } from '../common/dom';
import {
  createLiveSelectorTable,
  DomHealthReport,
  runDomSelectorHealthProbe,
  TieredSelectorChain,
} from '../common/selector-health';

export const CHATGPT_RETRY_LABEL_RE =
  /\b(?:retry|try\s+again|rerun|re-run|regenerate|redo)\b|重试|重試|重新运行|重新生成|再试一次/i;

export const CHATGPT_NON_RETRY_LABEL_RE =
  /\b(?:copy|share|feedback|report|stop|cancel|delete|remove|edit|more|close|dismiss|good\s+response|bad\s+response|read\s+aloud|voice|switch\s+model)\b|复制|分享|反馈|停止|取消|删除|编辑|更多|关闭|朗读|语音|切换模型/i;

export const CHATGPT_STOP_LABEL_RE =
  /\bstop(?:\s+(?:streaming|generating|response|thinking))?\b|停止(?:生成|流式|回应|回答|思考|响应|输出)?/i;

export const CHATGPT_VOICE_OR_NON_SEND_BUTTON_RE =
  /\b(?:stop|voice|speech|dictate|dictation|microphone|audio|read\s+aloud|attach|upload|add\s+files|search|reason|deep\s+research|canvas)\b|停止|语音|語音|听写|聽寫|麦克风|上传|附件|联网|思考/i;

export const CHATGPT_CANVAS_OR_CODE_BUSY_LABEL_RE =
  /^(?:generating(?:\s+code)?|writing(?:\s+code)?|analyzing|searching(?:\s+the\s+web)?|正在(?:生成代码|编写|分析|搜索))(?:\s*[.…]+)?$/i;

export const CHATGPT_INLINE_PLATFORM_ERROR_RE =
  /^(?:error[:：\s]*)?(?:you(?:'ve| have)\s+(?:hit|reached)\s+(?:the\s+|your\s+|our\s+)?(?:[a-z0-9._+-]+\s+){0,5}(?:limit|usage\s+cap)\b|rate\s+limit\s+exceeded\b|too\s+many\s+requests\b|something\s+went\s+wrong\s+while\s+generating\b|hmm\.{2,}\s*something\s+seems\s+to\s+have\s+gone\s+wrong\b|a\s+network\s+error\s+occurred\b|error\s+in\s+message\s+stream\b|额度已用完|达到(?:使用|消息|速率|配额)上限|请求过于频繁|生成回复时出错)/i;

export const CHATGPT_BUSY_DOC_SELECTOR = [
  '.result-streaming',
  '.streaming-animation',
  'button[data-testid*="skip-thinking" i]',
  'article[data-testid^="conversation-turn-"][aria-busy="true"]',
  '[data-message-author-role="assistant"][aria-busy="true"]',
  '[data-testid*="thought" i][aria-busy="true"]',
  '[data-testid*="reasoning" i][aria-busy="true"]',
].join(', ');

export const CHATGPT_TURN_BUSY_SELECTOR = [
  '.result-streaming',
  '.streaming-animation',
  '.result-thinking',
  '[role="progressbar"]',
  '[data-streaming="true"]',
  '[aria-busy="true"]',
  '[data-testid*="streaming" i]',
].join(', ');

export const CHATGPT_CANVAS_BUSY_CARD_SELECTOR = [
  '[data-testid*="canvas" i][aria-busy="true"]',
  '[data-testid*="canvas" i] [role="progressbar"]',
  '[data-testid*="code-interpreter" i][aria-busy="true"]',
  '[class*="canvas-streaming" i]',
].join(', ');

export const CHATGPT_RESPONSE_ACTIONS_SELECTOR = [
  '[data-testid="copy-turn-action-button"]',
  '[data-testid="good-response-turn-action-button"]',
  '[data-testid="bad-response-turn-action-button"]',
  'button[aria-label="Copy" i]',
  'button[aria-label*="Good response" i]',
  'button[aria-label*="Bad response" i]',
  'button[aria-label*="Regenerate" i]',
  'button[aria-label*="Read aloud" i]',
  'button[aria-label*="Share" i]',
  'button[aria-label="Feedback" i]',
  'button[aria-label*="More actions" i]',
  'button[aria-label="复制"]',
  'button[aria-label*="复制消息"]',
  'button[aria-label*="好回复"]',
  'button[aria-label*="最佳回复"]',
  'button[aria-label*="差回复"]',
  'button[aria-label*="点赞"]',
  'button[aria-label*="点踩"]',
  'button[aria-label*="有帮助"]',
  'button[aria-label*="无帮助"]',
  'button[aria-label="反馈"]',
  'button[aria-label*="重新生成"]',
  'button[aria-label*="朗读"]',
  'button[aria-label*="分享"]',
  'button[aria-label="更多操作"]',
].join(', ');

export const CHATGPT_TIERED_SELECTORS = {
  // Visible ProseMirror `#prompt-textarea` is listed strictly ahead of fallback `<textarea>`
  // because ChatGPT Web often keeps a hidden `<textarea name="prompt-textarea" style="display:none">`
  // mounted right beside the live ProseMirror `contenteditable` editor.
  composerInputs: {
    primary: [
      '#prompt-textarea[contenteditable="true"]',
      'div.ProseMirror#prompt-textarea',
      'div.ProseMirror[contenteditable="true"]',
      '[data-testid="composer-text-input"] [contenteditable="true"]',
    ],
    fallback: [
      'form [contenteditable="true"][role="textbox"]',
      'form [contenteditable="true"][translate="no"]',
      'textarea#prompt-textarea',
      'textarea[name="prompt-textarea"]',
    ],
    semantic: ['form textarea[placeholder]', '[data-gcb-role="chatgpt-composer"]'],
  },
  sendButtons: {
    primary: [
      'button[data-testid="send-button"]',
      'button[data-testid="composer-send-button"]',
      'button#composer-submit-button',
    ],
    fallback: [
      'form button[aria-label*="Send prompt" i]',
      'form button[aria-label*="Send message" i]',
      'form button[aria-label="Send" i]',
      'form button[aria-label*="发送提示"]',
      'form button[aria-label*="发送消息"]',
      'form button[aria-label="发送"]',
      'form button[aria-label*="傳送"]',
    ],
    semantic: ['[data-gcb-role="chatgpt-send-button"]'],
  },
  stopButtons: {
    primary: [
      'button[data-testid="stop-button"]',
      'button[data-testid="composer-stop-button"]',
    ],
    fallback: [
      'button[aria-label*="Stop streaming" i]',
      'button[aria-label*="Stop generating" i]',
      'button[aria-label*="Stop response" i]',
      'button[aria-label="Stop" i]',
      'button[aria-label*="停止生成"]',
      'button[aria-label*="停止流式"]',
      'button[aria-label*="停止回应"]',
      'button[aria-label*="停止思考"]',
      'button[aria-label*="停止响应"]',
      'button[aria-label="停止"]',
    ],
    semantic: ['[data-gcb-role="chatgpt-stop-button"]'],
  },
  turnContainers: {
    primary: ['article[data-testid^="conversation-turn-"]', '[data-testid^="conversation-turn-"]'],
    fallback: ['article[data-turn]', '[data-turn="user"], [data-turn="assistant"]'],
    semantic: ['[data-turn-key]', '[data-message-author-role]'],
  },
  gcbCodeBlocks: {
    primary: [
      '[data-code-block="true"][data-language="gcb"] code',
      '[data-code-block-source="true"] code[data-language="gcb"]',
      'pre code.language-gcb',
      'pre code[class*="language-gcb"]',
    ],
    fallback: ['code.language-gcb', 'code[data-language="gcb"]', 'pre[data-language="gcb"] code'],
    semantic: ['pre[data-gcb-fence="true"]'],
  },
  alertBanners: {
    primary: ['[data-testid="thread-error-banner"]', '[data-testid*="error-banner" i]'],
    fallback: ['[role="alert"]'],
    semantic: ['[data-gcb-role="platform-error"]'],
  },
} as const satisfies Record<string, TieredSelectorChain>;

export const CHATGPT_SELECTORS = /*#__PURE__*/ createLiveSelectorTable('chatgpt', CHATGPT_TIERED_SELECTORS);

export function probeChatGptDomHealth(doc: Document, locationHref: string): DomHealthReport {
  return runDomSelectorHealthProbe('chatgpt', doc, locationHref, [
    { anchor: 'composerInputs', chain: CHATGPT_TIERED_SELECTORS.composerInputs, required: true },
    { anchor: 'sendButtons', chain: CHATGPT_TIERED_SELECTORS.sendButtons, required: false },
    { anchor: 'turnContainers', chain: CHATGPT_TIERED_SELECTORS.turnContainers, required: false },
    { anchor: 'stopButtons', chain: CHATGPT_TIERED_SELECTORS.stopButtons, required: false },
  ]);
}

export function isInsideChatGptTurn(el: Element): boolean {
  return Boolean(
    el.closest(
      'article[data-testid^="conversation-turn-"], [data-testid^="conversation-turn-"], [data-turn="user"], [data-turn="assistant"], [data-message-author-role], [data-turn-key], [data-chatgpt-assistant-response], [data-transcript-key^="user-message-"], [data-gcb-role="user-message"], [data-gcb-role="assistant-message"]',
    ),
  );
}

export function isVoiceOrNonSendChatGptButton(btn: HTMLButtonElement): boolean {
  const testId = (btn.getAttribute('data-testid') ?? '').toLowerCase();
  if (
    testId.includes('stop') ||
    testId.includes('speech') ||
    testId.includes('voice') ||
    testId.includes('attach') ||
    testId.includes('upload')
  ) {
    return true;
  }
  const label = [
    btn.getAttribute('aria-label') ?? '',
    btn.getAttribute('title') ?? '',
    btn.textContent ?? '',
  ]
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  return Boolean(label && CHATGPT_VOICE_OR_NON_SEND_BUTTON_RE.test(label));
}

export function isSafeChatGptRetryButton(btn: HTMLButtonElement): boolean {
  if (isInsideGcbUi(btn) || !isButtonInteractable(btn)) return false;
  const testId = (btn.getAttribute('data-testid') ?? '').toLowerCase();
  if (
    testId === 'regenerate-thread-error-button' ||
    testId === 'regenerate-turn-action-button'
  ) {
    return true;
  }
  const label = [
    btn.getAttribute('aria-label') ?? '',
    btn.getAttribute('title') ?? '',
    btn.textContent ?? '',
  ]
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!label || CHATGPT_NON_RETRY_LABEL_RE.test(label)) return false;
  return CHATGPT_RETRY_LABEL_RE.test(label);
}
