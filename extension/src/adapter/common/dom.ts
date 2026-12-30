export const GCB_UI_ROOT_SELECTOR = '#gcb-inpage-workbench-host, [data-gcb-ui="true"]';

export const THOUGHTS_CONTAINER_SELECTOR =
  'model-thoughts, thoughts-container, thinking-process, .thoughts-container, .model-thoughts, .thought-container, .thought-panel, .thinking-summary, [class*="thought-chunk" i], [class*="thought-summary" i], [class*="thought-wrapper" i], [class*="thought-header" i], [class*="thought-content" i], [class*="thought-body" i], [class*="thought-panel" i], [class*="thought-container" i], [class*="thinking-process" i], [class*="thinking-block" i], [class*="thinking-wrapper" i], [class*="thinking-header" i], [class*="thinking-summary" i], [class*="thinking-content" i], [class*="thinking-panel" i], [class*="thinking-container" i], [class*="thinking-progress" i], [class*="reasoning-chunk" i], [class*="reasoning-panel" i], [data-test-id="model-thoughts"], [data-test-id="thoughts-content"], [data-test-id="thought-block"], [data-test-id*="thought" i], [data-test-id*="thinking" i], [data-testid*="thought" i], [data-testid*="thinking" i], [data-testid*="reasoning" i], ms-thought-chunk, ms-thought-summary, ms-thought-header, ms-thought-content, ms-thought-wrapper, ms-thinking-block, ms-thinking-chunk, ms-thinking-summary, ms-thinking-header, ms-thinking-progress, ms-thinking-process, ms-thought-panel, ms-thought, ms-reasoning-chunk';

const THOUGHTS_TAG_NAME_SET = new Set([
  'MODEL-THOUGHTS',
  'THOUGHTS-CONTAINER',
  'THINKING-PROCESS',
  'MS-THOUGHT-CHUNK',
  'MS-THOUGHT-SUMMARY',
  'MS-THOUGHT-HEADER',
  'MS-THOUGHT-CONTENT',
  'MS-THOUGHT-WRAPPER',
  'MS-THINKING-BLOCK',
  'MS-THINKING-CHUNK',
  'MS-THINKING-SUMMARY',
  'MS-THINKING-HEADER',
  'MS-THINKING-PROGRESS',
  'MS-THINKING-PROCESS',
  'MS-THOUGHT-PANEL',
  'MS-THOUGHT',
  'MS-REASONING-CHUNK',
]);

const THOUGHTS_CLASS_RE =
  /(?:^|\s)(?:thoughts-container|model-thoughts)(?:\s|$)|thought-(?:chunk|summary|wrapper|header|content|body|panel|container)|thinking-(?:process|block|wrapper|header|summary|content|panel|container|progress)|reasoning-(?:chunk|panel)/i;
const THOUGHTS_DATA_TEST_ID_RE = /thought|thinking/i;
const THOUGHTS_DATA_TESTID_RE = /thought|thinking|reasoning/i;
const THOUGHTS_WALK_SKIP_TAGS = new Set([
  'SVG',
  'STYLE',
  'SCRIPT',
  'NOSCRIPT',
  'PATH',
  'CODE-BLOCK',
  'MS-CODE-BLOCK',
  'PRE',
]);

/**
 * O(1) JS equivalent of `el.matches(THOUGHTS_CONTAINER_SELECTOR)` avoiding 48-clause
 * wildcard CSS selector matching on giant long-conversation DOMs.
 */
export function isThoughtsElement(el: Element): boolean {
  if (THOUGHTS_TAG_NAME_SET.has(el.tagName)) {
    return true;
  }
  const rawCls = (el as HTMLElement).className;
  const cls = typeof rawCls === 'string' ? rawCls : el.getAttribute('class');
  if (cls && cls.length >= 12 && THOUGHTS_CLASS_RE.test(cls)) {
    return true;
  }
  const dataTestId = el.getAttribute('data-test-id');
  if (dataTestId && THOUGHTS_DATA_TEST_ID_RE.test(dataTestId)) {
    return true;
  }
  const dataTestid = el.getAttribute('data-testid');
  if (dataTestid && THOUGHTS_DATA_TESTID_RE.test(dataTestid)) {
    return true;
  }
  return false;
}

/**
 * Single-pass linear DFS collecting only outermost thought containers inside `root`
 * (skipping nested descendants once a thought container matches).
 */
export function findTopLevelThoughtsContainers(root: Element): HTMLElement[] {
  const out: HTMLElement[] = [];
  const stack: Element[] = [];
  for (let c = root.lastElementChild; c; c = c.previousElementSibling) {
    stack.push(c);
  }
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (isThoughtsElement(cur)) {
      out.push(cur as HTMLElement);
      continue;
    }
    if (THOUGHTS_WALK_SKIP_TAGS.has(cur.tagName)) {
      continue;
    }
    for (let c = cur.lastElementChild; c; c = c.previousElementSibling) {
      stack.push(c);
    }
  }
  return out;
}

export function hasThoughtsContainer(root: Element): boolean {
  const stack: Element[] = [];
  for (let c = root.lastElementChild; c; c = c.previousElementSibling) {
    stack.push(c);
  }
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (isThoughtsElement(cur)) {
      return true;
    }
    if (THOUGHTS_WALK_SKIP_TAGS.has(cur.tagName)) {
      continue;
    }
    for (let c = cur.lastElementChild; c; c = c.previousElementSibling) {
      stack.push(c);
    }
  }
  return false;
}

export const PLATFORM_BLOCK_KEYWORDS = [
  'quota',
  'rate limit',
  'unusual traffic',
  'captcha',
  'recaptcha',
  'turnstile',
  'hcaptcha',
  'verify you are human',
  'human verification',
  'security check',
  'too many requests',
  'usage cap',
  '额度已用完',
  '达到上限',
  '验证码',
  '人机验证',
  '安全验证',
  '异常流量',
  '无法处理你的请求',
] as const;

const CAPTCHA_IFRAME_SRC_RE =
  /recaptcha|challenges\.cloudflare\.com|turnstile|hcaptcha|arkoselabs|funcaptcha/i;

const INTERVENTION_SKIP_SUBTREE_TAGS = new Set([
  'CODE-BLOCK',
  'MS-CODE-BLOCK',
  'PRE',
  'SVG',
  'STYLE',
  'SCRIPT',
  'NOSCRIPT',
  'TEMPLATE',
]);

const INTERVENTION_CAPTCHA_IDS = new Set([
  'cf-challenge-running',
  'challenge-running',
  'challenge-stage',
]);

function scanInterventionCandidates(
  doc: Document,
  collectLoginBtn: boolean,
): {
  captchaNodes: Element[];
  authMarkers: Element[];
  modalCandidates: Element[];
  loginBtns: Element[];
} {
  const captchaNodes: Element[] = [];
  const authMarkers: Element[] = [];
  const modalCandidates: Element[] = [];
  const loginBtns: Element[] = [];
  const root = doc.body ?? doc.documentElement;
  if (!root) {
    return { captchaNodes, authMarkers, modalCandidates, loginBtns };
  }
  const stack: Element[] = [];
  for (let c = root.lastElementChild; c; c = c.previousElementSibling) {
    stack.push(c);
  }
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur.id === 'gcb-inpage-workbench-host' || cur.getAttribute('data-gcb-ui') === 'true') {
      continue;
    }
    const tag = cur.tagName;
    if (INTERVENTION_SKIP_SUBTREE_TAGS.has(tag)) {
      continue;
    }
    const id = cur.id;
    const gcbRole = cur.getAttribute('data-gcb-role');
    const dataTestid = cur.getAttribute('data-testid');
    if (
      (id && INTERVENTION_CAPTCHA_IDS.has(id)) ||
      cur.classList.contains('cf-turnstile') ||
      gcbRole === 'captcha-challenge' ||
      (dataTestid && /captcha/i.test(dataTestid))
    ) {
      captchaNodes.push(cur);
    }
    if (gcbRole === 'auth-expired') {
      authMarkers.push(cur);
    }
    const role = cur.getAttribute('role');
    if (
      role === 'alertdialog' ||
      role === 'dialog' ||
      role === 'alert' ||
      tag === 'MAT-DIALOG-CONTAINER' ||
      (tag === 'DIALOG' && cur.hasAttribute('open'))
    ) {
      modalCandidates.push(cur);
    }
    if (collectLoginBtn) {
      if (tag === 'BUTTON' && dataTestid === 'login-button') {
        loginBtns.push(cur);
      } else if (tag === 'A') {
        const href = cur.getAttribute('href') ?? '';
        if (
          href.includes('accounts.google.com/ServiceLogin') ||
          href.includes('/auth/login')
        ) {
          loginBtns.push(cur);
        }
      }
    }
    for (let c = cur.lastElementChild; c; c = c.previousElementSibling) {
      stack.push(c);
    }
  }
  return { captchaNodes, authMarkers, modalCandidates, loginBtns };
}

const CAPTCHA_TEXT_RE =
  /\b(?:captcha|recaptcha|hcaptcha|turnstile|verify\s+you\s+are\s+human|human\s+verification|checking\s+your\s+browser|just\s+a\s+moment|unusual\s+traffic|security\s+check|are\s+you\s+a\s+robot|confirm\s+you(?:'re|\s+are)\s+human)\b|人机(?:身份)?验证|安全验证|验证码|异常流量/i;

const AUTH_EXPIRED_URL_RE =
  /(?:accounts\.google\.com\/(?:v3\/signin|ServiceLogin|InteractiveLogin)|\/auth\/(?:login|signin|error)\b|\/login(?:\?|$))/i;

const AUTH_EXPIRED_TEXT_RE =
  /\b(?:session\s+(?:has\s+)?expired|your\s+session\s+timed\s+out|please\s+(?:log|sign)\s+in\s+again|(?:log|sign)\s+in\s+to\s+continue|authentication\s+required|unauthorized\s+session|logged\s+out)\b|登录已过期|会话已过期|请重新登录|登录后继续|登录状态已失效/i;

const RATE_LIMIT_TEXT_RE =
  /\b(?:rate\s+limit|quota\s+exceeded|exceeded\s+your\s+(?:current\s+)?quota|too\s+many\s+requests|usage\s+cap|reached\s+your\s+(?:rate\s+)?limit|hit\s+(?:the\s+|your\s+)?(?:[a-z0-9._+-]+\s+){0,4}limit)\b|额度已用完|配额已用尽|达到(?:速率|频率|配额|使用|消息)?上限|请求过于频繁/i;

export interface PlatformHumanInterventionResult {
  blocked: boolean;
  kind: 'captcha' | 'auth_expired' | 'rate_limit' | 'platform_blocked' | null;
  reason: string | null;
}

/**
 * Returns true when an iframe is a passive/invisible Google reCAPTCHA v3 or Enterprise
 * badge/anchor iframe (not an interactive human verification challenge popup).
 */
export function isPassiveInvisibleRecaptchaIframe(frame: Element): boolean {
  if (frame.tagName !== 'IFRAME') return false;
  if (frame.closest('.grecaptcha-badge')) return true;
  const src = frame.getAttribute('src') ?? '';
  if (
    /(?:google\.com|recaptcha\.net)\/recaptcha\/(?:api2|enterprise)\/anchor/i.test(src) &&
    /[?&]size=invisible(?:&|$)/i.test(src)
  ) {
    return true;
  }
  return false;
}

/**
 * V12 P2.3: Classifies human-intervention conditions (Captcha / Cloudflare Turnstile,
 * login/session expiration, and rate-limit / quota banners) without scanning chat transcript prose
 * so user/assistant code discussions never trigger false positives.
 */
export function detectPlatformHumanIntervention(
  doc: Document,
  locationHref: string,
  opts: { existingError?: string | null; existingBlocked?: boolean; composerReady?: boolean } = {},
): PlatformHumanInterventionResult {
  // 1. Explicit Captcha / Turnstile challenge widgets or Cloudflare interstitial title
  let captchaNode: Element | undefined;
  const iframes = doc.getElementsByTagName('iframe');
  for (let i = 0; i < iframes.length; i += 1) {
    const frame = iframes[i]!;
    const src = frame.getAttribute('src') ?? '';
    if (
      src &&
      CAPTCHA_IFRAME_SRC_RE.test(src) &&
      !isInsideGcbUi(frame) &&
      !isPassiveInvisibleRecaptchaIframe(frame) &&
      isElementVisible(frame)
    ) {
      captchaNode = frame;
      break;
    }
  }
  // Single pruned linear DFS skipping code-block/pre/svg/GCB UI subtrees replaces 4 full-document querySelectorAll scans.
  const scanned = scanInterventionCandidates(doc, opts.composerReady === false);
  if (!captchaNode) {
    captchaNode = scanned.captchaNodes.find((el) => isElementVisible(el));
  }
  if (captchaNode) {
    const snippet = (captchaNode.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 140);
    return {
      blocked: true,
      kind: 'captcha',
      reason: snippet || '检测到人机验证（Captcha / Cloudflare Challenge），请在网页完成验证后继续。',
    };
  }
  const titleText = (doc.title ?? '').trim();
  if (/^(?:just a moment|attention required|verify you are human)/i.test(titleText)) {
    return {
      blocked: true,
      kind: 'captcha',
      reason: `网页进入人机安全验证页 (${titleText})，请完成验证后继续。`,
    };
  }

  // 2. Auth / Login redirect URLs
  if (locationHref && AUTH_EXPIRED_URL_RE.test(locationHref)) {
    return {
      blocked: true,
      kind: 'auth_expired',
      reason: '检测到网页已跳转至登录页面，登录状态已过期，请重新登录后继续。',
    };
  }

  // 3. Explicit auth-expired markers or visible login button when composer is absent
  const authMarker = scanned.authMarkers.find((el) => isElementVisible(el));
  if (authMarker) {
    const snippet = (authMarker.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 160);
    return {
      blocked: true,
      kind: 'auth_expired',
      reason: snippet || '登录状态已过期，请重新登录后继续。',
    };
  }

  if (opts.composerReady === false) {
    const loginBtn = scanned.loginBtns.find((el) => isElementVisible(el));
    if (loginBtn) {
      return {
        blocked: true,
        kind: 'auth_expired',
        reason: '未检测到输入框且页面显示登录入口，请先在浏览器标签页重新登录账号。',
      };
    }
  }

  // 4. Inspect active modals / alerts (outside GCB UI) for Captcha or Auth Expired prompts
  const modalCandidates = scanned.modalCandidates.filter((el) => isElementVisible(el));
  for (const modal of modalCandidates) {
    const text = (modal.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (!text || text.length > 1200) continue;
    if (CAPTCHA_TEXT_RE.test(text)) {
      return { blocked: true, kind: 'captcha', reason: text.slice(0, 180) };
    }
    if (AUTH_EXPIRED_TEXT_RE.test(text)) {
      return { blocked: true, kind: 'auth_expired', reason: text.slice(0, 180) };
    }
  }

  // 5. Classify existing platform alert / inline error banner
  const err = (opts.existingError ?? '').trim();
  if (err) {
    if (CAPTCHA_TEXT_RE.test(err)) {
      return { blocked: true, kind: 'captcha', reason: err };
    }
    if (AUTH_EXPIRED_TEXT_RE.test(err)) {
      return { blocked: true, kind: 'auth_expired', reason: err };
    }
    if (RATE_LIMIT_TEXT_RE.test(err)) {
      return { blocked: true, kind: 'rate_limit', reason: err };
    }
    if (opts.existingBlocked) {
      return { blocked: true, kind: 'platform_blocked', reason: err };
    }
  }

  if (opts.existingBlocked) {
    return {
      blocked: true,
      kind: 'platform_blocked',
      reason: '检测到平台限制或异常横幅，需要人工查看。',
    };
  }

  return { blocked: false, kind: null, reason: null };
}

export function isInsideGcbUi(el: Element | null): boolean {
  return Boolean(el && el.closest(GCB_UI_ROOT_SELECTOR));
}

const recentGcbClassByEl = new WeakMap<Element, string>();
let pendingGcbClassCleanups: Element[] = [];
let gcbClassCleanupScheduled = false;

function scheduleGcbClassCleanup(): void {
  if (gcbClassCleanupScheduled) return;
  gcbClassCleanupScheduled = true;
  setTimeout(() => {
    gcbClassCleanupScheduled = false;
    const batch = pendingGcbClassCleanups;
    pendingGcbClassCleanups = [];
    for (let i = 0; i < batch.length; i += 1) {
      recentGcbClassByEl.delete(batch[i]!);
    }
  }, 0);
}

/**
 * Toggles a GCB-managed CSS class on a host-page element only when the state actually
 * changes, and records the resulting `className` for the current microtask turn so
 * `hasExternalDomMutation` does not re-trigger adapter observers from our own compaction.
 */
export function setGcbInternalClass(el: Element, className: string, enabled: boolean): boolean {
  const has = el.classList.contains(className);
  if (has === enabled) return false;
  if (enabled) {
    el.classList.add(className);
  } else {
    el.classList.remove(className);
  }
  const nextClass = el.getAttribute('class') ?? '';
  recentGcbClassByEl.set(el, nextClass);
  pendingGcbClassCleanups.push(el);
  scheduleGcbClassCleanup();
  return true;
}

/**
 * Returns true if any `MutationRecord` in `records` reflects a host-page change outside GCB UI.
 * Filters out:
 * - Mutations whose target is inside `#gcb-inpage-workbench-host` / `[data-gcb-ui="true"]`
 * - `childList` insertions/removals where every added/removed node is a GCB UI node (e.g. compactor pills)
 * - `class` attribute mutations whose current value matches the exact class GCB just applied
 */
export function hasExternalDomMutation(records: readonly MutationRecord[]): boolean {
  for (let i = 0; i < records.length; i += 1) {
    const r = records[i]!;
    const node = r.target;
    const el = node.nodeType === 1 ? (node as Element) : node.parentElement;
    if (isInsideGcbUi(el)) {
      continue;
    }
    if (r.type === 'childList') {
      if (r.addedNodes.length > 0 || r.removedNodes.length > 0) {
        let hasExternalNode = false;
        for (let j = 0; j < r.addedNodes.length; j += 1) {
          const added = r.addedNodes[j]!;
          if (added.nodeType !== 1 || !isInsideGcbUi(added as Element)) {
            hasExternalNode = true;
            break;
          }
        }
        if (!hasExternalNode) {
          for (let j = 0; j < r.removedNodes.length; j += 1) {
            const removed = r.removedNodes[j]!;
            if (removed.nodeType !== 1 || !isInsideGcbUi(removed as Element)) {
              hasExternalNode = true;
              break;
            }
          }
        }
        if (!hasExternalNode) {
          continue;
        }
      }
      return true;
    }
    if (r.type === 'attributes' && r.attributeName === 'class' && el) {
      const expected = recentGcbClassByEl.get(el);
      if (expected !== undefined && (el.getAttribute('class') ?? '') === expected) {
        continue;
      }
    }
    return true;
  }
  return false;
}

export function isInsideThoughts(el: Element | null, stopAt?: Element | null): boolean {
  let cur: Element | null = el;
  while (cur) {
    if (isThoughtsElement(cur)) {
      return true;
    }
    if (cur === stopAt) {
      break;
    }
    cur = cur.parentElement;
  }
  return false;
}

/**
 * Checks whether `node` sits inside a screen-reader-only hidden subtree within `turnRoot`.
 * Unlike `isHiddenWithinTurn`, this ignores collapsed expansion panels (`visibility: hidden` / `hidden`)
 * so completed collapsed code blocks (e.g. AI Studio `Show code` / `mat-expansion-panel`) can still be read.
 */
export function isScreenReaderHiddenWithinTurn(node: Element, turnRoot: Element): boolean {
  let cur: Element | null = node;
  while (cur && cur !== turnRoot) {
    if (
      cur.classList.contains('cdk-visually-hidden') ||
      cur.classList.contains('sr-only') ||
      cur.classList.contains('visually-hidden')
    ) {
      return true;
    }
    cur = cur.parentElement;
  }
  return false;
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

const HOST_MODAL_DIALOG_SELECTOR =
  'mat-dialog-container, [role="dialog"], [role="alertdialog"], dialog[open]';

const HOST_MODAL_OVERLAY_SELECTOR = [
  HOST_MODAL_DIALOG_SELECTOR,
  '[aria-modal="true"]',
  '.cdk-overlay-container .cdk-overlay-backdrop.cdk-overlay-backdrop-showing',
  '.cdk-overlay-container .cdk-overlay-pane',
  '.mat-drawer-backdrop.mat-drawer-shown',
].join(', ');

function isOverlayNodeActive(node: Element): boolean {
  if (isInsideGcbUi(node)) return false;
  if (node.hasAttribute('hidden') || node.closest('[hidden]')) {
    return false;
  }
  if (node.classList.contains('cdk-overlay-pane') && node.childElementCount === 0) {
    return false;
  }
  const view = node.ownerDocument?.defaultView;
  if (view && typeof view.getComputedStyle === 'function') {
    try {
      let cur: Element | null = node;
      let depth = 0;
      while (cur && depth < 12) {
        const style = view.getComputedStyle(cur);
        if (
          style.display === 'none' ||
          style.visibility === 'hidden' ||
          style.visibility === 'collapse'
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

/**
 * Returns active host-page modal dialogs / overlay backdrops outside GCB UI
 * (e.g. Gemini Web / AI Studio Angular Material rename, delete, or share dialogs).
 */
export function collectActiveHostModalOverlays(doc: Document): Element[] {
  const candidates = Array.from(doc.querySelectorAll<Element>(HOST_MODAL_OVERLAY_SELECTOR));
  if (candidates.length === 0) return [];
  const active: Element[] = [];
  for (const node of candidates) {
    if (isOverlayNodeActive(node)) {
      active.push(node);
    }
  }
  return active;
}

export function hasActiveHostModalOverlay(doc: Document): boolean {
  return collectActiveHostModalOverlays(doc).length > 0;
}

export function isInsideHostModalDialog(el: Element | null): boolean {
  const dlg = el?.closest(HOST_MODAL_DIALOG_SELECTOR) ?? null;
  return Boolean(dlg && !isInsideGcbUi(dlg));
}

export function isElementVisible(el: Element): boolean {
  if (isInsideGcbUi(el)) return false;
  if (el.hasAttribute('hidden') || el.getAttribute('aria-hidden') === 'true') {
    return false;
  }
  const doc = el.ownerDocument;
  let cachedOverlays: Element[] | null = null;
  let ancestor: Element | null = el.parentElement;
  while (ancestor) {
    if (ancestor.hasAttribute('hidden')) {
      return false;
    }
    if (ancestor.getAttribute('aria-hidden') === 'true') {
      if (
        ancestor.classList.contains('cdk-visually-hidden') ||
        ancestor.classList.contains('sr-only') ||
        ancestor.classList.contains('visually-hidden')
      ) {
        return false;
      }
      // Angular Material / WAI-ARIA modal dialogs (e.g. Gemini sidebar Rename dialog)
      // set `aria-hidden="true"` on top-level background containers (such as `<chat-app>`)
      // for screen-reader isolation while keeping the chat UI visually visible behind the dialog.
      if (cachedOverlays === null) {
        cachedOverlays = doc ? collectActiveHostModalOverlays(doc) : [];
      }
      const parent = ancestor.parentElement;
      const isModalBackgroundHidden = Boolean(
        parent &&
          cachedOverlays.some(
            (overlay) => !ancestor!.contains(overlay) && parent.contains(overlay),
          ),
      );
      if (!isModalBackgroundHidden) {
        return false;
      }
    }
    ancestor = ancestor.parentElement;
  }
  // Chrome 105+ native C++ visibility check replaces up to 32 ancestor `getComputedStyle` calls
  // (avoiding forced synchronous style recalculation loops on huge long-thread DOMs).
  // Omit `contentVisibilityAuto` so off-screen turns with `content-visibility: auto` remain detectable.
  const checkVis = (el as Element & {
    checkVisibility?: (opts?: {
      checkOpacity?: boolean;
      checkVisibilityCSS?: boolean;
      opacityProperty?: boolean;
      visibilityProperty?: boolean;
    }) => boolean;
  }).checkVisibility;
  if (typeof checkVis === 'function') {
    try {
      return checkVis.call(el, {
        checkOpacity: true,
        checkVisibilityCSS: true,
        opacityProperty: true,
        visibilityProperty: true,
      });
    } catch {
      // Fall back to getComputedStyle walk below
    }
  }
  const view = doc?.defaultView;
  if (view && typeof view.getComputedStyle === 'function') {
    try {
      let cur: Element | null = el;
      let depth = 0;
      while (cur && cur !== doc?.documentElement && depth < 32) {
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

export function queryFirstVisible<T extends Element = HTMLElement>(
  root: ParentNode,
  selectors: readonly string[],
  predicate?: (el: T) => boolean,
): T | null {
  if (selectors.length === 0) return null;
  if (selectors.length > 1) {
    try {
      const firstAny = root.querySelector<T>(selectors.join(', '));
      if (!firstAny) return null;
      if (
        firstAny.matches(selectors[0]!) &&
        isElementVisible(firstAny) &&
        (!predicate || predicate(firstAny))
      ) {
        return firstAny;
      }
    } catch {
      // Fall back to per-selector loop if any runtime-overridden selector is invalid
    }
  }
  for (const sel of selectors) {
    let matches: NodeListOf<T>;
    try {
      matches = root.querySelectorAll<T>(sel);
    } catch {
      continue;
    }
    for (const el of matches) {
      if (isElementVisible(el) && (!predicate || predicate(el))) {
        return el;
      }
    }
  }
  return null;
}

const SIMPLE_TAG_SELECTOR_RE = /^[a-z][a-z0-9-]*$/i;

export function queryAllOrdered(root: ParentNode, selectors: readonly string[]): HTMLElement[] {
  const hasTagLookup =
    typeof (root as Document | Element).getElementsByTagName === 'function';
  for (const sel of selectors) {
    const raw = hasTagLookup && SIMPLE_TAG_SELECTOR_RE.test(sel)
      ? (root as Document | Element).getElementsByTagName(sel)
      : root.querySelectorAll<HTMLElement>(sel);
    if (raw.length === 0) continue;
    const list: HTMLElement[] = [];
    for (let i = 0; i < raw.length; i += 1) {
      const el = raw[i] as HTMLElement;
      if (!isInsideGcbUi(el)) {
        list.push(el);
      }
    }
    if (list.length > 0) {
      return list;
    }
  }
  return [];
}
