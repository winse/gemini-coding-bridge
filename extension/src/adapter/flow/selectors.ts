import { isElementVisible, isInsideGcbUi } from '../common/dom';
import {
  AnchorProbeSpec,
  createLiveSelectorTable,
  DomHealthReport,
  recordLearnedSelector,
  resolveEffectiveSelectorChain,
  querySelectorAllDeep,
  runDomSelectorHealthProbe,
  SelectorTier,
  TieredSelectorChain,
} from '../common/selector-health';

export const FLOW_PLATFORM_ID = 'flow';

export const FLOW_TIERED_SELECTORS = {
  promptInput: {
    primary: [
      '[data-flow-anchor="prompt-input"]',
      'main [contenteditable="true"][role="textbox"]',
      '[contenteditable="true"][role="textbox"].ProseMirror',
      '[contenteditable="true"][aria-label*="Describe" i]',
      '[contenteditable="true"][aria-label*="prompt" i]',
      '[contenteditable="true"][aria-label*="video" i]',
      'flow-creative-agent-prompt-box [contenteditable="true"]',
      'flow-base-prompt-box [contenteditable="true"]',
      'flow-prompt-box [contenteditable="true"]',
      'flow-creative-agent-prompt-box input',
      'flow-base-prompt-box input',
      'flow-prompt-box input',
      'flow-creative-agent-prompt-box [role="textbox"]',
      'flow-base-prompt-box [role="textbox"]',
      'flow-prompt-box [role="textbox"]',
      'textarea[data-testid*="prompt" i]',
      '[data-testid*="flow-prompt" i] textarea',
      '[data-testid*="prompt-input" i]',
    ],
    fallback: [
      'flow-creative-agent-prompt-box textarea',
      'flow-base-prompt-box textarea',
      'flow-prompt-box textarea',
      'textarea[placeholder*="Describe" i]',
      'textarea[placeholder*="prompt" i]',
      'textarea[placeholder*="generate" i]',
      'textarea[placeholder*="scene" i]',
      'textarea[aria-label*="Describe" i]',
      'textarea[aria-label*="prompt" i]',
      'textarea[aria-label*="video" i]',
      'textarea[placeholder*="输入"]',
      'textarea[placeholder*="描述"]',
      'main form textarea',
    ],
    semantic: [
      'main textarea:not([readonly]):not([disabled])',
      '[role="textbox"][aria-label*="prompt" i]',
      '[role="textbox"][aria-label*="describe" i]',
      '[role="textbox"][aria-label*="描述"]',
      '[contenteditable="true"].ProseMirror',
      '[contenteditable="true"][role="textbox"]',
      'textarea[aria-label]',
    ],
  },
  generateButton: {
    primary: [
      '[data-flow-anchor="generate-button"]',
      'flow-generate-icon-button button',
      'button.generate-icon-button',
      'button[aria-label="Start generation" i]',
      'button[aria-label*="Start generation" i]',
      'button[title*="Start generation" i]',
      'button[aria-label="开始生成"]',
      'button[aria-label*="开始生成"]',
      'flow-creative-agent-prompt-box button[type="submit"]',
      'flow-base-prompt-box button[type="submit"]',
      'flow-prompt-box button[type="submit"]',
      'button[data-testid*="generate" i]',
      'button[data-testid*="create-media" i]',
      'button[data-testid*="submit-prompt" i]',
      'flow-base-prompt-box flow-generate-icon-button',
      'flow-creative-agent-prompt-box flow-generate-icon-button',
      'flow-prompt-box flow-generate-icon-button',
      'flow-generate-icon-button',
      'main form button[type="submit"]:not([aria-label*="search" i])',
      'button[type="submit"]:not([aria-label*="search" i])',
    ],
    fallback: [
      'button[aria-label*="Generate" i]',
      'button[aria-label*="Create image" i]',
      'button[aria-label*="Create video" i]',
      'button[title*="Generate" i]',
      'button[aria-label*="生成"]',
      'main form button[type="submit"]',
    ],
    semantic: [
      'main button[aria-label*="Send" i]',
      'main button[aria-label*="Run" i]',
    ],
  },
  modeSwitcher: {
    primary: [
      '[data-flow-anchor="mode-switcher"]',
      '[data-testid*="mode-selector" i]',
      '[data-testid*="generation-mode" i]',
      '[data-testid*="tool-mode" i]',
      'button[aria-haspopup="menu"][aria-label*="mode" i]:not([aria-label*="view mode" i]):not([aria-label*="display mode" i]):not([aria-label*="layout" i]):not([aria-label*="theme" i]):not([aria-label*="dark mode" i]):not([aria-label*="light mode" i])',
      '[role="tablist"][aria-label*="mode" i]',
    ],
    fallback: [
      'button[aria-haspopup="listbox"][aria-label*="mode" i]:not([aria-label*="view mode" i]):not([aria-label*="display mode" i]):not([aria-label*="layout" i]):not([aria-label*="theme" i]):not([aria-label*="dark mode" i]):not([aria-label*="light mode" i])',
      '[data-testid*="frames-to-video" i]',
      '[data-testid*="text-to-image" i]',
      '[role="tab"][data-flow-mode]',
    ],
    semantic: [
      '[role="tab"][aria-label*="Text to" i]',
      '[role="tab"][aria-label*="Frames to" i]:not([aria-label*="Add frame" i])',
      '[role="tab"][aria-label*="Ingredients to" i]:not([aria-label*="Add ingredient" i])',
      '[role="tab"][aria-label*="Create image" i]',
      'button[aria-label*="Text to" i]',
      'button[aria-label*="Frames to" i]:not([aria-label*="Add frame" i])',
      'button[aria-label*="Ingredients to" i]:not([aria-label*="Add ingredient" i])',
      'button[aria-label*="Create image" i]',
    ],
  },
  agentModeToggle: {
    primary: [
      '[data-flow-anchor="agent-toggle"]',
      'flow-agent-mode-switch button.switch',
      '[data-testid*="agent-mode" i]',
      'button[data-testid*="agent-toggle" i]',
      '[role="switch"][data-testid*="agent" i]',
    ],
    fallback: [
      '[role="switch"][aria-label*="Agent" i]',
      'button[aria-pressed][aria-label*="Agent" i]',
      'button[aria-label*="Flow Agent" i]',
      '[role="switch"][aria-label*="对话模式"]',
    ],
    semantic: [
      '[aria-label*="Agent mode" i]',
      'input[type="checkbox"][aria-label*="Agent" i]',
    ],
  },
  modelSelector: {
    primary: [
      '[data-flow-anchor="model-selector"]',
      'button[aria-label="Select model family" i]',
      'button.settings-trigger-button',
      '[data-testid*="model-selector" i]',
      'button[data-testid*="model-picker" i]',
    ],
    fallback: [
      'button[aria-haspopup="listbox"][aria-label*="model" i]',
      'button[aria-haspopup="menu"][aria-label*="model" i]',
      'button[aria-label*="Veo" i]',
      'button[aria-label*="Nano Banana" i]',
      'button[aria-label*="Omni" i]',
      'button[aria-label*="Imagen" i]',
    ],
    semantic: [
      '[role="combobox"][aria-label*="model" i]',
      'button[aria-label*="Model" i]',
      'button[aria-label*="模型"]',
    ],
  },
  aspectRatioSelector: {
    primary: [
      '[data-flow-anchor="aspect-ratio"]',
      'button.aspect-ratio-menu-trigger',
      'flow-toggles[aria-label="Aspect ratio" i]',
      '[data-testid*="aspect-ratio" i]',
    ],
    fallback: [
      'button[aria-label*="Aspect ratio" i]',
      '[role="radiogroup"][aria-label*="aspect" i]',
      'button[aria-label*="16:9"]',
      'button[aria-label*="9:16"]',
    ],
    semantic: [
      '[aria-label*="比例"]',
      'button[title*="16:9"]',
      'button[title*="9:16"]',
    ],
  },
  outputCountSelector: {
    primary: [
      '[data-flow-anchor="output-count"]',
      'flow-toggles[aria-label="Output count" i]',
      '[data-testid*="output-count" i]',
      '[data-testid*="candidate-count" i]',
    ],
    fallback: [
      'button[aria-label*="Outputs" i]',
      'button[aria-label*="Outputs per prompt" i]',
      '[role="radiogroup"][aria-label*="output" i]',
    ],
    semantic: [
      'button[aria-label*="数量"]',
      '[aria-label*="count" i][role="combobox"]',
    ],
  },
  frameUploadSlot: {
    primary: [
      '[data-flow-anchor="frame-upload"]',
      '[data-testid*="frame-upload" i]',
      '[data-testid*="start-frame" i]',
      '[data-testid*="ingredient-upload" i]',
      'flow-ingredient-bar button.empty-chip',
      'button[aria-label*="Add ingredient" i]',
      'button[aria-label="Upload" i]',
      'button[aria-label*="Add media" i]',
    ],
    fallback: [
      'input[type="file"][accept*="image" i]',
      'button[aria-label*="Start frame" i]',
      'button[aria-label*="First frame" i]',
      'button[aria-label*="Add frame" i]',
      '[aria-label*="首帧"]',
      '[aria-label*="添加素材"]',
      '[aria-label*="上传"]',
    ],
    semantic: [
      'input[type="file"]',
      '[role="button"][aria-label*="upload" i]',
      '[role="button"][aria-label*="frame" i]',
    ],
  },
  assetCard: {
    primary: [
      '[data-flow-asset-id]',
      'flow-grid-tile-container',
      'flow-chat-media-gallery .media-card[data-tile-id]',
      'flow-image-tile',
      'flow-video-tile',
      'flow-generated-video',
      'flow-video-card',
      '[data-flow-media-type="video" i]',
      '[data-media-type="video" i]',
      '[data-kind="video" i]',
      '[data-stage="video" i]',
      '[data-tile-id]',
      '[data-testid*="asset-card" i]',
      '[data-testid*="generation-card" i]',
      '[data-testid*="media-card" i]',
      '[data-testid*="video" i]',
    ],
    fallback: [
      'article[data-asset-id]',
      '[data-asset-id]',
      'main figure[data-id]',
      'main [role="listitem"][data-id]',
    ],
    semantic: [
      'main article:has(video), main article:has(img)',
      'main figure:has(video), main figure:has(img)',
    ],
  },
  downloadButton: {
    primary: [
      '[data-flow-anchor="download-button"]',
      'button.download-button',
      'button[data-testid*="download" i]',
      'a[data-testid*="download" i]',
    ],
    fallback: [
      'button[aria-label*="Download" i]',
      'button[mattooltip*="Download" i]',
      'a[aria-label*="Download" i]',
      'a[download]',
      'button[aria-label*="下载"]',
    ],
    semantic: [
      '[role="menuitem"][aria-label*="Download" i]',
      'button[title*="Download" i]',
      'button[title*="下载"]',
    ],
  },
  creditsBadge: {
    primary: [
      '[data-flow-anchor="credits-badge"]',
      '[data-testid*="credits" i]',
      '[data-testid*="quota-badge" i]',
    ],
    fallback: [
      '[aria-label*="credits" i]',
      '[aria-label*="AI credits" i]',
      '[aria-label*="积分"]',
    ],
    semantic: [
      'header [title*="credit" i]',
      'nav [title*="credit" i]',
    ],
  },
  signInTrigger: {
    primary: [
      '[data-flow-anchor="sign-in"]',
      'a[href*="accounts.google.com/ServiceLogin"]',
      'a[href*="accounts.google.com/v3/signin"]',
      'a[href*="accounts.google.com/AccountChooser"]',
      'a[href*="accounts.google.com/InteractiveLogin"]',
      'a[href*="/auth/signin"]',
      'a[href*="/api/auth/signin"]',
    ],
    fallback: [
      'button[data-testid*="sign-in" i]',
      'button[aria-label*="Sign in" i]',
      'a[aria-label*="Sign in" i]',
    ],
    semantic: [
      'button[aria-label*="登录"]',
      'a[aria-label*="登录"]',
    ],
  },
  captchaChallenge: {
    primary: [
      'iframe[src*="google.com/recaptcha" i]',
      'iframe[src*="recaptcha.net/recaptcha" i]',
      'iframe[src*="recaptcha/api2" i]',
      'iframe[src*="recaptcha/enterprise" i]',
      'iframe[src*="challenges.cloudflare.com" i]',
      'iframe[src*="hcaptcha.com" i]',
      '#captcha-form',
    ],
    fallback: [
      '[data-sitekey]',
      '.g-recaptcha',
      'iframe[title*="reCAPTCHA" i]',
    ],
    semantic: [
      '[aria-label*="Verify you are human" i]',
      '[aria-label*="人机身份验证"]',
    ],
  },
} as const satisfies Record<string, TieredSelectorChain>;

export type FlowSelectorKey = keyof typeof FLOW_TIERED_SELECTORS;

export const FLOW_SELECTORS = /*#__PURE__*/ createLiveSelectorTable(
  FLOW_PLATFORM_ID,
  FLOW_TIERED_SELECTORS,
);

export const FLOW_ANCHOR_PROBES: readonly AnchorProbeSpec[] = [
  { anchor: 'promptInput', chain: FLOW_TIERED_SELECTORS.promptInput, required: true },
  { anchor: 'generateButton', chain: FLOW_TIERED_SELECTORS.generateButton, required: true },
  { anchor: 'modeSwitcher', chain: FLOW_TIERED_SELECTORS.modeSwitcher, required: false },
  { anchor: 'agentModeToggle', chain: FLOW_TIERED_SELECTORS.agentModeToggle, required: false },
  { anchor: 'modelSelector', chain: FLOW_TIERED_SELECTORS.modelSelector, required: false },
  { anchor: 'aspectRatioSelector', chain: FLOW_TIERED_SELECTORS.aspectRatioSelector, required: false },
  { anchor: 'outputCountSelector', chain: FLOW_TIERED_SELECTORS.outputCountSelector, required: false },
  { anchor: 'frameUploadSlot', chain: FLOW_TIERED_SELECTORS.frameUploadSlot, required: false, visibleOnly: false },
  { anchor: 'creditsBadge', chain: FLOW_TIERED_SELECTORS.creditsBadge, required: false },
];

export interface FlowSelectorMatch<T extends Element = HTMLElement> {
  element: T;
  tier: SelectorTier;
  selector: string;
}

/**
 * Resolves the first matching DOM element for a Flow anchor across
 * `Override -> Learned -> Primary -> Fallback -> Semantic/ARIA` tiers,
 * automatically recording the winning selector for self-learning persistence.
 */
export function queryFlowAnchor<T extends Element = HTMLElement>(
  doc: Document,
  anchor: FlowSelectorKey,
  opts?: { visibleOnly?: boolean; root?: ParentNode },
): FlowSelectorMatch<T> | null {
  const visibleOnly = opts?.visibleOnly !== false;
  const scope = opts?.root ?? doc;
  const eff = resolveEffectiveSelectorChain(
    FLOW_PLATFORM_ID,
    anchor,
    FLOW_TIERED_SELECTORS[anchor],
  );

  const orderedTiers: Array<[SelectorTier, readonly string[]]> = [
    ['override', eff.override],
    ['learned', eff.learned],
    ['primary', eff.primary],
    ['fallback', eff.fallback],
    ['semantic', eff.semantic],
  ];

  for (const [tier, selectors] of orderedTiers) {
    for (const sel of selectors) {
      let nodes: Element[] = [];
      try {
        nodes = querySelectorAllDeep(scope, sel);
      } catch {
        continue;
      }
      for (const el of nodes) {
        if (isInsideGcbUi(el)) continue;
        if (visibleOnly && !isElementVisible(el)) continue;
        if (tier !== 'override') {
          recordLearnedSelector(FLOW_PLATFORM_ID, anchor, sel);
        }
        return {
          element: el as T,
          tier,
          selector: sel,
        };
      }
    }
  }
  return null;
}

export function queryAllFlowAnchors<T extends Element = HTMLElement>(
  doc: Document,
  anchor: FlowSelectorKey,
  opts?: { visibleOnly?: boolean; root?: ParentNode },
): T[] {
  const visibleOnly = opts?.visibleOnly !== false;
  const scope = opts?.root ?? doc;
  const selectors = FLOW_SELECTORS[anchor];
  const seen = new Set<Element>();
  const out: T[] = [];

  for (const sel of selectors) {
    let nodes: Element[] = [];
    try {
      nodes = querySelectorAllDeep(scope, sel);
    } catch {
      continue;
    }
    for (const el of nodes) {
      if (seen.has(el) || isInsideGcbUi(el)) continue;
      if (visibleOnly && !isElementVisible(el)) continue;
      seen.add(el);
      out.push(el as T);
    }
  }
  return out;
}

/**
 * Runs Flow's 3-tier DOM selector health probe, additionally populating `degradedAnchors`
 * whenever an anchor only matched on `fallback` or `semantic` tiers without a `primary` or `override` hit.
 */
export function probeFlowDomHealth(doc: Document, locationHref: string): DomHealthReport {
  const baseReport = runDomSelectorHealthProbe(
    FLOW_PLATFORM_ID,
    doc,
    locationHref,
    FLOW_ANCHOR_PROBES,
  );

  const degraded: string[] = [...baseReport.degradedAnchors];
  for (const entry of baseReport.anchors) {
    if (entry.status !== 'ok') continue;
    const spec = FLOW_ANCHOR_PROBES.find((s) => s.anchor === entry.anchor);
    if (!spec) continue;
    const eff = resolveEffectiveSelectorChain(FLOW_PLATFORM_ID, entry.anchor, spec.chain);
    const hasPrimaryHit = [...eff.override, ...eff.primary].some((sel) => {
      try {
        return querySelectorAllDeep(doc, sel).some(
          (el) => !isInsideGcbUi(el) && (spec.visibleOnly === false || isElementVisible(el)),
        );
      } catch {
        return false;
      }
    });
    if (!hasPrimaryHit && (entry.matchedTier === 'fallback' || entry.matchedTier === 'semantic' || entry.matchedTier === 'learned')) {
      if (!degraded.includes(entry.anchor)) {
        degraded.push(entry.anchor);
      }
    }
  }

  const nextStatus: DomHealthReport['status'] =
    baseReport.failedAnchors.length > 0
      ? 'broken'
      : degraded.length > 0
        ? 'degraded'
        : 'healthy';

  let sanitizedSummary = baseReport.sanitizedSummary;
  if (nextStatus !== baseReport.status || degraded.length > baseReport.degradedAnchors.length) {
    sanitizedSummary = sanitizedSummary.replace(
      `- Status: \`${baseReport.status}\``,
      `- Status: \`${nextStatus}\``,
    );
    if (degraded.length > 0 && !sanitizedSummary.includes('- Degraded anchors:')) {
      sanitizedSummary = sanitizedSummary.replace(
        `- Checked at:`,
        `- Degraded anchors: ${degraded.map((a) => `\`${a}\``).join(', ')}\n- Checked at:`,
      );
    }
  }

  return {
    ...baseReport,
    status: nextStatus,
    degradedAnchors: degraded,
    sanitizedSummary,
  };
}
