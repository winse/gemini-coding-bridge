import { isButtonInteractable, isInsideGcbUi } from '../common/dom';
import {
  createLiveSelectorTable,
  DomHealthReport,
  runDomSelectorHealthProbe,
  TieredSelectorChain,
} from '../common/selector-health';

export const AISTUDIO_RETRY_LABEL_RE =
  /\b(?:retry|try\s+again|rerun|re-run|regenerate|redo)\b|重试|重試|重新运行|重新执行|重新生成|再试一次/i;

export const AISTUDIO_NON_RETRY_LABEL_RE =
  /\b(?:copy|share|feedback|report|stop|cancel|delete|remove|edit|more|close|dismiss)\b|复制|分享|反馈|举报|停止|取消|删除|编辑|更多|关闭/i;

export const AISTUDIO_STOP_LABEL_RE = /\b(?:stop|cancel|abort)\b|停止|取消/i;

export const AISTUDIO_STOP_ICON_RE = /^(?:stop|stop_circle|stop_circle_outline|cancel|square)$/i;

export const AISTUDIO_GENERATING_CODE_LABEL_RE =
  /^(?:generating\s+code|生成代码中|正在生成代码)(?:\s+(?:show|hide)\s+code)?(?:\s*[.…]+)?$/i;

export const AISTUDIO_INLINE_PLATFORM_ERROR_RE =
  /^(?:error[:：\s]*)?(?:you(?:'ve| have)\s+reached\s+your\s+rate\s+limit\b|rate\s+limit\s+exceeded\b|quota\s+exceeded\b|you(?:'ve| have)\s+exceeded\s+your\s+(?:current\s+)?quota\b|resource\s+has\s+been\s+exhausted\b|the\s+model\s+is\s+overloaded\b|an\s+internal\s+error\s+has\s+occurred\b|failed\s+to\s+generate\s+content\b|too\s+many\s+requests\b|额度已用完|配额已用尽|请求过于频繁|达到(?:速率|频率|配额)上限)/i;

export const AISTUDIO_BUSY_DOC_SELECTOR = [
  'ms-chat-turn[aria-busy="true"]',
  'ms-chat-turn .thinking-indicator',
  'ms-thought-chunk[data-streaming="true"]',
  'ms-thought-chunk[aria-busy="true"]',
].join(', ');

export const AISTUDIO_TURN_BUSY_SELECTOR = [
  'mat-progress-spinner',
  'mat-spinner',
  'mat-progress-bar',
  '[role="progressbar"]',
  '.thinking-indicator',
  '.thinking-progress-icon',
  '[data-streaming="true"]',
  '[aria-busy="true"]',
  '[class*="generating-code" i]',
  '[class*="code-generating" i]',
  '[data-test-id*="generating-code" i]',
].join(', ');

export const AISTUDIO_GENERATING_CODE_CARD_SELECTOR = [
  '[class*="generating-code" i]',
  '[class*="code-generating" i]',
  '[data-test-id*="generating-code" i]',
  'ms-code-block[data-streaming="true"]',
  'ms-code-block.generating',
].join(', ');

export const AISTUDIO_RESPONSE_ACTIONS_SELECTOR = [
  'ms-turn-footer',
  'ms-chat-turn-options',
  '.turn-footer',
  '.turn-options',
  '.actions-container',
  '.response-footer',
  'message-actions',
  'response-actions',
].join(', ');

export const AISTUDIO_TIERED_SELECTORS = {
  // Standard `/prompts/*` Chat + `/apps/*` Build Assistant inputs (Monaco code editor explicitly excluded!)
  composerInputs: {
    primary: [
      'ms-code-assistant-chat textarea',
      'ms-applet-generator-form textarea',
      'ms-code-assistant-chat [contenteditable="true"][role="textbox"]',
      'ms-prompt-box textarea',
      '.prompt-box-container textarea.textarea',
    ],
    fallback: [
      'textarea.textarea[aria-label*="Enter a prompt" i]',
      'textarea.textarea[aria-label*="prompt" i]',
      'textarea.textarea[placeholder^="Start typing a prompt" i]',
    ],
    semantic: ['footer textarea', '[data-gcb-role="aistudio-composer"]'],
  },
  runButtons: {
    primary: [
      'ms-code-assistant-chat button[type="submit"]',
      'ms-code-assistant-chat button[aria-label*="Send" i]',
      'ms-run-button button',
      'button.run-button',
    ],
    fallback: ['button[aria-label="Run" i]', 'button[aria-label*="Run prompt" i]'],
    semantic: ['[data-gcb-role="aistudio-run-button"]'],
  },
  stopButtons: {
    primary: [
      'ms-run-button button.stoppable',
      'ms-run-button button[aria-label*="Stop" i]',
      'ms-run-button button[aria-label*="Cancel" i]',
    ],
    fallback: [
      'button[aria-label="Stop" i]',
      'button[aria-label*="Stop generating" i]',
      'button[aria-label*="Stop response" i]',
      'button[aria-label*="Stop run" i]',
      'button[aria-label*="Cancel" i]',
      'button[aria-label*="停止"]',
    ],
    semantic: ['button[mattooltip*="Stop" i]', '[data-gcb-role="aistudio-stop-button"]'],
  },
  turnContainers: {
    primary: ['ms-chat-turn'],
    fallback: ['[data-turn-role]'],
    semantic: [],
  },
  gcbCodeBlocks: {
    primary: [
      'pre code.language-gcb',
      'code[data-language="gcb"]',
      'ms-code-block[language="gcb"] pre',
      'ms-code-block[data-language="gcb"] pre',
    ],
    fallback: ['ms-code-block code.language-gcb'],
    semantic: ['pre[data-gcb-fence="true"]'],
  },
  alertBanners: {
    primary: ['ms-error-message', '.error-banner'],
    fallback: ['[role="alert"]'],
    semantic: ['[data-gcb-role="platform-error"]'],
  },
} as const satisfies Record<string, TieredSelectorChain>;

export const AISTUDIO_SELECTORS = /*#__PURE__*/ createLiveSelectorTable('aistudio', AISTUDIO_TIERED_SELECTORS);

export function probeAIStudioDomHealth(doc: Document, locationHref: string): DomHealthReport {
  return runDomSelectorHealthProbe('aistudio', doc, locationHref, [
    { anchor: 'composerInputs', chain: AISTUDIO_TIERED_SELECTORS.composerInputs, required: true },
    { anchor: 'runButtons', chain: AISTUDIO_TIERED_SELECTORS.runButtons, required: false },
    { anchor: 'turnContainers', chain: AISTUDIO_TIERED_SELECTORS.turnContainers, required: false },
    { anchor: 'stopButtons', chain: AISTUDIO_TIERED_SELECTORS.stopButtons, required: false },
  ]);
}

export function isInsideMonacoEditor(el: Element): boolean {
  return Boolean(
    isInsideGcbUi(el) || el.closest('.monaco-editor') || el.closest('.monaco-diff-editor'),
  );
}

export function isSafeAIStudioRetryButton(btn: HTMLButtonElement): boolean {
  if (isInsideMonacoEditor(btn) || !isButtonInteractable(btn)) return false;
  const label = [
    btn.getAttribute('aria-label') ?? '',
    btn.getAttribute('mattooltip') ?? '',
    btn.getAttribute('title') ?? '',
    btn.textContent ?? '',
  ]
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!label || AISTUDIO_NON_RETRY_LABEL_RE.test(label)) return false;
  return AISTUDIO_RETRY_LABEL_RE.test(label);
}
