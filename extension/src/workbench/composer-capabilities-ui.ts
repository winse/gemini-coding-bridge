import {
  GeminiComposerToolItem,
  GeminiComposerToolsSnapshot,
  KNOWN_GEMINI_TOOL_DEFS,
} from '../adapter/gemini/composer-tools';
import { DEFAULT_WEB_MODEL_PLATFORM, getPlatformDescriptor } from '../platform/registry';
import { BridgeDashboardState } from '../runtime-messages';

export interface WorkbenchComposerCapabilitiesController {
  onTriggerAtFileSuggest: () => void;
  /** Opens the attachment file chooser (images / PDF / Office / media / code). Menu item hidden when omitted. */
  onOpenAttachmentPicker?: () => void;
  fetchGeminiComposerTools: (openMenu?: boolean) => Promise<GeminiComposerToolsSnapshot | null>;
  toggleGeminiComposerTool: (toolIdOrLabel: string) => Promise<GeminiComposerToolsSnapshot | null>;
}

export interface WorkbenchComposerCapabilitiesHandle {
  updateState(state: BridgeDashboardState | null): void;
  dispose(): void;
}

type SpeechRecognitionLike = {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((ev: {
    resultIndex?: number;
    results: ArrayLike<{ isFinal?: boolean; 0?: { transcript?: string } }>;
  }) => void) | null;
  onsoundstart?: (() => void) | null;
  onsoundend?: (() => void) | null;
  onspeechstart?: (() => void) | null;
  onspeechend?: (() => void) | null;
  onerror: ((ev?: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
};

function getSpeechRecognitionCtor(
  win: Window,
): (new () => SpeechRecognitionLike) | null {
  const anyWin = win as Window & {
    SpeechRecognition?: new () => SpeechRecognitionLike;
    webkitSpeechRecognition?: new () => SpeechRecognitionLike;
  };
  return anyWin.SpeechRecognition ?? anyWin.webkitSpeechRecognition ?? null;
}

type SvgShape =
  | {
      tag: 'path';
      d: string;
      fill?: string;
      stroke?: string;
      strokeWidth?: number;
      strokeDasharray?: string;
    }
  | { tag: 'circle'; cx: number; cy: number; r: number; fill?: string; stroke?: string }
  | { tag: 'rect'; x: number; y: number; width: number; height: number; rx?: number; fill?: string; stroke?: string }
  | { tag: 'ellipse'; cx: number; cy: number; rx: number; ry: number; transform?: string };

function createStrokeIcon(
  doc: Document,
  shapes: readonly SvgShape[],
  size = 16,
  strokeWidth = 1.8,
): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = doc.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', String(strokeWidth));
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  for (const shape of shapes) {
    const node = doc.createElementNS(ns, shape.tag);
    if (shape.tag === 'path') {
      node.setAttribute('d', shape.d);
      if (shape.fill) node.setAttribute('fill', shape.fill);
      if (shape.stroke) node.setAttribute('stroke', shape.stroke);
      if (shape.strokeWidth !== undefined) node.setAttribute('stroke-width', String(shape.strokeWidth));
      if (shape.strokeDasharray) node.setAttribute('stroke-dasharray', shape.strokeDasharray);
    } else if (shape.tag === 'circle') {
      node.setAttribute('cx', String(shape.cx));
      node.setAttribute('cy', String(shape.cy));
      node.setAttribute('r', String(shape.r));
      if (shape.fill) node.setAttribute('fill', shape.fill);
      if (shape.stroke) node.setAttribute('stroke', shape.stroke);
    } else if (shape.tag === 'rect') {
      node.setAttribute('x', String(shape.x));
      node.setAttribute('y', String(shape.y));
      node.setAttribute('width', String(shape.width));
      node.setAttribute('height', String(shape.height));
      if (shape.rx !== undefined) node.setAttribute('rx', String(shape.rx));
      if (shape.fill) node.setAttribute('fill', shape.fill);
      if (shape.stroke) node.setAttribute('stroke', shape.stroke);
    } else {
      node.setAttribute('cx', String(shape.cx));
      node.setAttribute('cy', String(shape.cy));
      node.setAttribute('rx', String(shape.rx));
      node.setAttribute('ry', String(shape.ry));
      if (shape.transform) node.setAttribute('transform', shape.transform);
    }
    svg.appendChild(node);
  }
  return svg;
}

// Gemini-matched "+" button & menu icons
const ICON_PLUS: readonly SvgShape[] = [
  { tag: 'path', d: 'M12 4.5v15' },
  { tag: 'path', d: 'M4.5 12h15' },
];
const ICON_UPLOAD_PAPERCLIP: readonly SvgShape[] = [
  { tag: 'path', d: 'M16 7.5v9a4 4 0 0 1-8 0V6a2.7 2.7 0 0 1 5.4 0v9.5a1.4 1.4 0 0 1-2.8 0V7.2' },
];
const ICON_AT: readonly SvgShape[] = [
  { tag: 'circle', cx: 12, cy: 12, r: 3.8 },
  { tag: 'path', d: 'M15.8 8.2v4.6a2.7 2.7 0 0 0 5.4 0v-.8a9.2 9.2 0 1 0-3.5 7.2' },
];
const ICON_SEARCH: readonly SvgShape[] = [
  { tag: 'circle', cx: 10.5, cy: 10.5, r: 6.2 },
  { tag: 'path', d: 'M15.1 15.1L20 20' },
];
const ICON_CREATE_IMAGE: readonly SvgShape[] = [
  { tag: 'rect', x: 3.5, y: 3.5, width: 17, height: 17, rx: 3.2 },
  { tag: 'path', d: 'M7.2 15.6c3.5.5 7.2-1.8 8.3-6 .3-1 .1-1.7-.4-2-.7 2.8-3 5.2-6.5 5.7-.9.15-1.7 1.2-1.4 2.3z' },
  { tag: 'circle', cx: 8.4, cy: 8.6, r: 1.05, fill: 'currentColor', stroke: 'none' },
];
const ICON_CREATE_VIDEO: readonly SvgShape[] = [
  { tag: 'rect', x: 3.5, y: 5.5, width: 17, height: 13, rx: 2.6 },
  { tag: 'path', d: 'M3.5 9.8h17' },
  { tag: 'path', d: 'M8.8 5.5l-1.4 4.3' },
  { tag: 'path', d: 'M14.8 5.5l-1.4 4.3' },
];
const ICON_CREATE_MUSIC: readonly SvgShape[] = [
  { tag: 'circle', cx: 7.4, cy: 17.5, r: 2.2 },
  { tag: 'circle', cx: 16.6, cy: 15.8, r: 2.2 },
  { tag: 'path', d: 'M9.6 17.5V6.6l9.2-2v11.2' },
  { tag: 'path', d: 'M9.6 10.1l9.2-2' },
];
const ICON_CANVAS: readonly SvgShape[] = [
  { tag: 'path', d: 'M15 7.5V5.7A1.7 1.7 0 0 0 13.3 4H5.7A1.7 1.7 0 0 0 4 5.7v7.6A1.7 1.7 0 0 0 5.7 15h1.8' },
  { tag: 'rect', x: 8.5, y: 8.5, width: 11.5, height: 11.5, rx: 2.2 },
  { tag: 'path', d: 'M14.25 11.5v5.5' },
  { tag: 'path', d: 'M11.5 14.25h5.5' },
];
const ICON_DEEP_RESEARCH: readonly SvgShape[] = [
  { tag: 'ellipse', cx: 12, cy: 12, rx: 8.6, ry: 3.9, transform: 'rotate(45 12 12)' },
  { tag: 'ellipse', cx: 12, cy: 12, rx: 8.6, ry: 3.9, transform: 'rotate(-45 12 12)' },
];
const ICON_GUIDED_LEARNING: readonly SvgShape[] = [
  {
    tag: 'path',
    d: 'M12 9c-2-1.3-4.8-1.5-7.5-.7v10c2.7-.8 5.5-.6 7.5.7m0-10c2-1.3 4.8-1.5 7.5-.7v10c-2.7-.8-5.5-.6-7.5.7m0-10v10',
  },
  { tag: 'path', d: 'M12 3.4v2.3' },
  { tag: 'path', d: 'M10.85 4.55h2.3' },
];
const ICON_PERSONAL_INTELLIGENCE: readonly SvgShape[] = [
  { tag: 'circle', cx: 10, cy: 7.6, r: 3.1 },
  { tag: 'path', d: 'M4.2 19.2a5.8 5.8 0 0 1 9.5-4.4' },
  {
    tag: 'path',
    d: 'M17.6 13.2l.85 2.15 2.15.85-2.15.85-.85 2.15-.85-2.15-2.15-.85 2.15-.85z',
    fill: 'currentColor',
    stroke: 'none',
  },
];
const ICON_SLIDERS: readonly SvgShape[] = [
  'M4 21v-7', 'M4 10V3', 'M12 21v-9', 'M12 8V3', 'M20 21v-5', 'M20 12V3', 'M1 14h6', 'M9 8h6', 'M17 16h6',
].map((d) => ({ tag: 'path' as const, d }));
const ICON_MIC: readonly SvgShape[] = [
  { tag: 'path', d: 'M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3z' },
  { tag: 'path', d: 'M19 10v2a7 7 0 0 1-14 0v-2' },
  { tag: 'path', d: 'M12 19v3' },
  { tag: 'path', d: 'M8 22h8' },
];
const ICON_STOP_SQUARE: readonly SvgShape[] = [
  { tag: 'rect', x: 6.5, y: 6.5, width: 11, height: 11, rx: 2.4, fill: 'currentColor', stroke: 'none' },
];
const ICON_CHECK: readonly SvgShape[] = [{ tag: 'path', d: 'M20 6L9 17l-5-5' }];
const ICON_CLOSE: readonly SvgShape[] = [
  { tag: 'path', d: 'M18 6L6 18' },
  { tag: 'path', d: 'M6 6l12 12' },
];

const GEMINI_TOOL_ICONS: Record<string, readonly SvgShape[]> = {
  'search-google': ICON_SEARCH,
  'create-images': ICON_CREATE_IMAGE,
  'create-video': ICON_CREATE_VIDEO,
  'create-music': ICON_CREATE_MUSIC,
  canvas: ICON_CANVAS,
  'deep-research': ICON_DEEP_RESEARCH,
  'guided-learning': ICON_GUIDED_LEARNING,
  'personal-intelligence': ICON_PERSONAL_INTELLIGENCE,
};

const DEFAULT_GEMINI_TOOLS: readonly GeminiComposerToolItem[] = KNOWN_GEMINI_TOOL_DEFS.map((def) => ({
  id: def.id,
  label: def.canonicalLabel,
  ...(def.subtitle ? { subtitle: def.subtitle } : {}),
  controlType: def.controlType,
  active: false,
  conflictsWithGcbProtocol: def.conflictsWithGcbProtocol,
}));

const VOICE_WAVE_BAR_COUNT = 28;
const VOICE_WAVE_PEAKS = [
  0.35, 0.55, 0.42, 0.78, 0.92, 0.5, 0.68, 0.85, 0.45, 0.74,
  0.96, 0.62, 0.48, 0.88, 1.0, 0.72, 0.52, 0.82, 0.64, 0.4,
  0.76, 0.9, 0.58, 0.44, 0.7, 0.52, 0.42, 0.32,
];

function resolveGeminiToolsForMenu(snapshot: GeminiComposerToolsSnapshot | null): GeminiComposerToolItem[] {
  if (snapshot?.inspectedFromMenu && snapshot.available.length > 0) {
    return snapshot.available;
  }
  const byId = new Map<string, GeminiComposerToolItem>();
  for (const def of DEFAULT_GEMINI_TOOLS) {
    byId.set(def.id, { ...def });
  }
  if (snapshot?.available) {
    for (const live of snapshot.available) {
      const existing = byId.get(live.id);
      if (existing) {
        byId.set(live.id, { ...existing, ...live });
      } else {
        byId.set(live.id, live);
      }
    }
  }
  return Array.from(byId.values());
}

/**
 * Modular V9 Workbench Composer enhancer (`composer-capabilities-ui.ts`):
 * - Upgrades the left-sidebar `.wb-brand-bar` generation badge to `V9`
 * - Adds a Gemini-style `+` / `×` menu button at the far left of `.wb-composer-left` (before the
 *   Agent pill) containing only fully supported resources: local `Upload files`, `@` workspace
 *   file reference, and all Gemini native composer tools (`Search Google`, `Create image`,
 *   `Create video`, `Create music`, `Canvas`, `Deep Research`, `Guided Learning`, and
 *   `Personal Intelligence` Labs switch)
 * - Displays active per-prompt Gemini tools as visible removable `[icon label ×]` chips inside the
 *   workbench composer
 * - Adds a Gemini-style voice input button inside `.wb-composer-right` (immediately before the
 *   send button) with live recording waveform bar and stop-vs-send controls
 * - Shows a protocol-conflict banner when a conflicting Gemini tool is active in `Edit`/`Agent` modes
 * - Enhances `.md-file-mention` chips in timeline bubbles with click-to-Diff jump when the file has active changes
 */
export function mountWorkbenchComposerCapabilities(
  root: HTMLElement,
  controller: WorkbenchComposerCapabilitiesController,
  doc: Document = document,
): WorkbenchComposerCapabilitiesHandle {
  let latestState: BridgeDashboardState | null = null;
  let toolsSnapshot: GeminiComposerToolsSnapshot | null = null;
  let plusMenuEl: HTMLDivElement | null = null;
  let recognition: SpeechRecognitionLike | null = null;
  let dictating = false;
  let speakingActive = false;
  let committedResultCount = 0;
  let liveInterimText = '';
  let speakingCalmTimer: ReturnType<typeof setTimeout> | null = null;
  let voiceErrorText: string | null = null;
  let voiceErrorTimer: ReturnType<typeof setTimeout> | null = null;
  let lastToolsPollMs = 0;

  function resolveAppVersionBadge(): string {
    const manifestVer =
      typeof chrome !== 'undefined' && typeof chrome.runtime?.getManifest === 'function'
        ? chrome.runtime.getManifest()?.version
        : undefined;
    const raw = manifestVer ?? latestState?.hostInfo?.hostVersion ?? '0.3.11';
    return raw.startsWith('v') ? raw : `v${raw}`;
  }

  function syncWorkbenchBrandPill(): void {
    const brandPill = root.querySelector<HTMLElement>('.wb-brand-bar > .wb-brand-title + .wb-pill');
    const verLabel = resolveAppVersionBadge();
    if (brandPill && brandPill.textContent !== verLabel) {
      brandPill.textContent = verLabel;
    }
  }

  function findComposer(): HTMLElement | null {
    return root.querySelector<HTMLElement>('.wb-composer');
  }

  function findPlusBtn(): HTMLButtonElement | null {
    return root.querySelector<HTMLButtonElement>(
      '.wb-composer .wb-composer-left [data-testid="wb-composer-plus-btn"]',
    );
  }

  function findVoiceBtn(): HTMLButtonElement | null {
    return root.querySelector<HTMLButtonElement>(
      '.wb-composer .wb-composer-right [data-testid="wb-composer-voice-btn"]',
    );
  }

  function isGeminiActivePlatform(): boolean {
    const plat =
      latestState?.activeTabGemini?.platform ??
      latestState?.preferences?.preferredPlatform ??
      DEFAULT_WEB_MODEL_PLATFORM;
    return getPlatformDescriptor(plat).capabilities.supportsNativeComposerTools;
  }

  function hasSpeechSupport(): boolean {
    return Boolean(getSpeechRecognitionCtor(doc.defaultView ?? window));
  }

  function getActivePromptTools(): GeminiComposerToolItem[] {
    if (!isGeminiActivePlatform() || !toolsSnapshot) return [];
    return toolsSnapshot.available.filter((t) => t.active && t.controlType !== 'switch');
  }

  function closePlusMenu(): void {
    if (plusMenuEl) {
      plusMenuEl.remove();
      plusMenuEl = null;
    }
    const btn = findPlusBtn();
    if (btn) {
      btn.classList.remove('open');
      btn.setAttribute('aria-expanded', 'false');
    }
  }

  function notifyVoiceState(): void {
    const comp = findComposer();
    if (!comp) return;
    comp.classList.toggle('is-voice-dictating', dictating);
    comp.dispatchEvent(
      new CustomEvent('gcb:composer-voice-change', {
        bubbles: true,
        detail: {
          dictating,
          hasInterim: liveInterimText.trim().length > 0,
        },
      }),
    );
  }

  function clearVoiceError(): void {
    voiceErrorText = null;
    if (voiceErrorTimer) {
      clearTimeout(voiceErrorTimer);
      voiceErrorTimer = null;
    }
    root.querySelector('[data-testid="wb-composer-voice-error"]')?.remove();
  }

  function showVoiceError(msg: string): void {
    clearVoiceError();
    voiceErrorText = msg;
    syncVoiceWaveDom();
    voiceErrorTimer = setTimeout(() => {
      clearVoiceError();
    }, 4500);
  }

  function appendToComposerTextarea(text: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    const liveTa = root.querySelector<HTMLTextAreaElement>('[data-testid="wb-composer-input"]');
    if (!liveTa) return;
    const prev = liveTa.value;
    const needsSpace =
      prev.length > 0 &&
      !/\s$/.test(prev) &&
      /[A-Za-z0-9]$/.test(prev) &&
      /^[A-Za-z0-9]/.test(trimmed);
    const nextVal = `${prev}${needsSpace ? ' ' : ''}${trimmed}`;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
    if (setter) {
      setter.call(liveTa, nextVal);
    } else {
      liveTa.value = nextVal;
    }
    liveTa.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function pulseSpeakingEnergy(): void {
    speakingActive = true;
    const wave = root.querySelector<HTMLElement>('[data-testid="wb-composer-voice-wave"]');
    wave?.classList.add('is-speaking');
    if (speakingCalmTimer) clearTimeout(speakingCalmTimer);
    speakingCalmTimer = setTimeout(() => {
      speakingCalmTimer = null;
      speakingActive = false;
      root.querySelector<HTMLElement>('[data-testid="wb-composer-voice-wave"]')?.classList.remove('is-speaking');
    }, 750);
  }

  function syncVoiceButtonVisual(btn: HTMLButtonElement): void {
    const targetMode = dictating ? 'recording' : 'idle';
    btn.classList.toggle('is-recording', dictating);
    btn.setAttribute('aria-pressed', String(dictating));
    const label = dictating ? '停止语音输入' : '语音输入';
    btn.title = label;
    btn.setAttribute('aria-label', label);
    if (btn.dataset.voiceMode !== targetMode) {
      btn.dataset.voiceMode = targetMode;
      btn.replaceChildren(
        createStrokeIcon(doc, dictating ? ICON_STOP_SQUARE : ICON_MIC, dictating ? 14 : 15, 2),
      );
    }
  }

  function syncVoiceWaveDom(): void {
    const comp = findComposer();
    if (!comp) return;
    comp.classList.toggle('is-voice-dictating', dictating);

    const existingWave = comp.querySelector<HTMLElement>('[data-testid="wb-composer-voice-wave"]');
    if (dictating) {
      let wave = existingWave;
      if (!wave) {
        wave = doc.createElement('div');
        wave.className = 'wb-voice-wave-bar';
        wave.dataset.testid = 'wb-composer-voice-wave';
        wave.setAttribute('role', 'status');
        wave.setAttribute('aria-live', 'polite');

        const bars = doc.createElement('div');
        bars.className = 'wb-voice-wave-bars';
        bars.setAttribute('aria-hidden', 'true');
        for (let i = 0; i < VOICE_WAVE_BAR_COUNT; i += 1) {
          const item = doc.createElement('span');
          item.className = 'wb-voice-wave-bar-item';
          item.style.setProperty('--wb-bar-delay', `${(i * 45) % 900}ms`);
          item.style.setProperty('--wb-bar-peak', String(VOICE_WAVE_PEAKS[i % VOICE_WAVE_PEAKS.length]));
          bars.appendChild(item);
        }

        const interimEl = doc.createElement('span');
        interimEl.className = 'wb-voice-wave-interim';
        interimEl.dataset.testid = 'wb-composer-voice-interim';
        interimEl.hidden = true;

        wave.append(bars, interimEl);
        const compBar = comp.querySelector('.wb-composer-bar');
        if (compBar) {
          comp.insertBefore(wave, compBar);
        } else {
          comp.appendChild(wave);
        }
      }
      wave.classList.toggle('is-speaking', speakingActive);
      const interimEl = wave.querySelector<HTMLElement>('[data-testid="wb-composer-voice-interim"]');
      if (interimEl) {
        const trimmed = liveInterimText.trim();
        interimEl.textContent = trimmed;
        interimEl.hidden = trimmed.length === 0;
      }
    } else if (existingWave) {
      existingWave.remove();
    }

    const existingErr = comp.querySelector<HTMLElement>('[data-testid="wb-composer-voice-error"]');
    if (voiceErrorText) {
      const errEl = existingErr ?? doc.createElement('div');
      if (!existingErr) {
        errEl.className = 'wb-voice-error-hint';
        errEl.dataset.testid = 'wb-composer-voice-error';
        errEl.setAttribute('role', 'alert');
        const compBar = comp.querySelector('.wb-composer-bar');
        if (compBar) {
          comp.insertBefore(errEl, compBar);
        } else {
          comp.appendChild(errEl);
        }
      }
      errEl.textContent = voiceErrorText;
    } else if (existingErr) {
      existingErr.remove();
    }
  }

  function stopVoiceDictation(opts?: { commitInterim?: boolean }): void {
    const rec = recognition;
    const pendingInterim = opts?.commitInterim !== false ? liveInterimText.trim() : '';
    const wasActive = dictating || Boolean(rec) || pendingInterim.length > 0;
    if (!wasActive) return;

    dictating = false;
    speakingActive = false;
    committedResultCount = 0;
    liveInterimText = '';
    recognition = null;
    if (speakingCalmTimer) {
      clearTimeout(speakingCalmTimer);
      speakingCalmTimer = null;
    }

    if (rec) {
      try {
        rec.stop();
      } catch {
        // ignore stop errors when recognition already ended
      }
    }

    if (pendingInterim) {
      appendToComposerTextarea(pendingInterim);
    }

    const btn = findVoiceBtn();
    if (btn) syncVoiceButtonVisual(btn);
    syncVoiceWaveDom();
    notifyVoiceState();
  }

  function startVoiceDictation(): void {
    const win = doc.defaultView ?? window;
    const Ctor = getSpeechRecognitionCtor(win);
    if (!Ctor) return;
    if (dictating) {
      stopVoiceDictation({ commitInterim: true });
      return;
    }

    const ta = root.querySelector<HTMLTextAreaElement>('[data-testid="wb-composer-input"]');
    if (!ta) return;

    clearVoiceError();
    const rec = new Ctor();
    rec.lang = doc.documentElement.lang || win.navigator?.language || 'zh-CN';
    rec.continuous = true;
    rec.interimResults = true;
    committedResultCount = 0;
    liveInterimText = '';

    rec.onsoundstart = () => {
      if (recognition === rec && dictating) pulseSpeakingEnergy();
    };
    rec.onspeechstart = () => {
      if (recognition === rec && dictating) pulseSpeakingEnergy();
    };
    rec.onspeechend = () => {
      if (recognition !== rec) return;
      speakingActive = false;
      root.querySelector<HTMLElement>('[data-testid="wb-composer-voice-wave"]')?.classList.remove('is-speaking');
    };
    rec.onsoundend = rec.onspeechend;

    rec.onresult = (ev) => {
      if (recognition !== rec || !dictating) return;
      pulseSpeakingEnergy();
      const newFinals: string[] = [];
      const interims: string[] = [];
      const startIdx = Math.max(0, committedResultCount);
      for (let i = startIdx; i < ev.results.length; i += 1) {
        const res = ev.results[i];
        const transcript = res?.[0]?.transcript?.trim() ?? '';
        if (!transcript) continue;
        if (res?.isFinal) {
          newFinals.push(transcript);
          committedResultCount = i + 1;
        } else {
          interims.push(transcript);
        }
      }
      if (newFinals.length > 0) {
        appendToComposerTextarea(newFinals.join(' '));
      }
      liveInterimText = interims.join(' ').trim();
      syncVoiceWaveDom();
      notifyVoiceState();
    };

    rec.onerror = (ev) => {
      if (recognition !== rec) return;
      const errCode = ev?.error ?? '';
      stopVoiceDictation({ commitInterim: true });
      if (errCode === 'not-allowed' || errCode === 'service-not-allowed') {
        showVoiceError('麦克风权限未开启，请在浏览器地址栏允许麦克风访问后重试。');
      } else if (errCode === 'audio-capture') {
        showVoiceError('未检测到可用麦克风设备，请检查系统音频输入设置。');
      } else if (errCode === 'network') {
        showVoiceError('语音识别服务暂不可用，请检查网络连接后重试。');
      }
    };

    rec.onend = () => {
      if (recognition === rec && dictating) {
        stopVoiceDictation({ commitInterim: true });
      }
    };

    try {
      recognition = rec;
      dictating = true;
      const btn = findVoiceBtn();
      if (btn) syncVoiceButtonVisual(btn);
      syncVoiceWaveDom();
      notifyVoiceState();
      rec.start();
    } catch {
      stopVoiceDictation({ commitInterim: false });
      showVoiceError('无法启动语音输入，请确认浏览器已授予麦克风权限。');
    }
  }

  function applyToolSnapshot(snap: GeminiComposerToolsSnapshot): void {
    // Preserve inspected tool list when a passive poll returns chip-only updates
    if (!snap.inspectedFromMenu && toolsSnapshot?.inspectedFromMenu) {
      const activeMap = new Map(snap.available.map((t) => [t.id, t.active]));
      const merged = toolsSnapshot.available.map((item) =>
        item.controlType === 'switch'
          ? item
          : { ...item, active: activeMap.get(item.id) ?? false },
      );
      toolsSnapshot = {
        available: merged,
        activeLabels: merged
          .filter((t) => t.active && t.controlType !== 'switch')
          .map((t) => t.label),
        hasProtocolConflict: merged.some((t) => t.active && t.conflictsWithGcbProtocol),
        inspectedFromMenu: true,
      };
    } else {
      toolsSnapshot = snap;
    }
  }

  function pollToolsIfDue(openMenu = false): void {
    if (!isGeminiActivePlatform()) {
      toolsSnapshot = null;
      return;
    }
    const now = Date.now();
    if (!openMenu && now - lastToolsPollMs < 3500) return;
    lastToolsPollMs = now;
    void controller
      .fetchGeminiComposerTools(openMenu)
      .then((snap) => {
        if (snap) {
          applyToolSnapshot(snap);
          syncComposerControls();
          if (plusMenuEl) {
            const anchor = findPlusBtn();
            if (anchor) renderPlusMenu(anchor);
          }
        }
      })
      .catch(() => undefined);
  }

  function syncPlusIndicator(btn: HTMLButtonElement): void {
    const activeTools = getActivePromptTools();
    btn.classList.toggle('has-active-tool', activeTools.length > 0);
    const parts = ['添加文件与工具'];
    if (activeTools.length > 0) {
      parts.push(`已开启 Gemini 工具：${activeTools.map((t) => t.label).join(', ')}`);
    }
    btn.title = parts.join(' · ');
    btn.setAttribute('aria-label', btn.title);
  }

  function syncActiveToolChips(comp: HTMLElement): void {
    const activeTools = getActivePromptTools();
    const existingRow = comp.querySelector<HTMLElement>('[data-testid="wb-composer-active-tools"]');
    if (activeTools.length === 0) {
      if (existingRow) existingRow.remove();
      return;
    }
    const sig = activeTools.map((t) => `${t.id}:${t.label}`).join('|');
    if (existingRow && existingRow.dataset.gcbToolSig === sig) {
      return;
    }

    const row = doc.createElement('div');
    row.className = 'wb-composer-active-tools';
    row.dataset.testid = 'wb-composer-active-tools';
    row.dataset.gcbToolSig = sig;
    row.setAttribute('aria-label', '已激活的 Gemini 工具');

    for (const tool of activeTools) {
      const chip = doc.createElement('span');
      chip.className = `wb-composer-active-tool-chip${tool.conflictsWithGcbProtocol ? ' is-conflict' : ''}`;
      chip.dataset.testid = `wb-composer-active-tool-${tool.id}`;

      const iconWrap = doc.createElement('span');
      iconWrap.className = 'wb-composer-active-tool-icon';
      iconWrap.appendChild(createStrokeIcon(doc, GEMINI_TOOL_ICONS[tool.id] ?? ICON_SLIDERS, 13, 1.9));

      const labelEl = doc.createElement('span');
      labelEl.className = 'wb-composer-active-tool-label';
      labelEl.textContent = tool.label;

      const closeBtn = doc.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'wb-composer-active-tool-close';
      closeBtn.dataset.testid = `wb-composer-active-tool-remove-${tool.id}`;
      closeBtn.title = `关闭 ${tool.label}`;
      closeBtn.setAttribute('aria-label', `关闭 ${tool.label}`);
      closeBtn.appendChild(createStrokeIcon(doc, ICON_CLOSE, 11, 2.2));
      closeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        void controller.toggleGeminiComposerTool(tool.id).then((next) => {
          if (next) applyToolSnapshot(next);
          syncComposerControls();
          if (plusMenuEl) {
            const anchor = findPlusBtn();
            if (anchor) renderPlusMenu(anchor);
          }
        });
      });

      chip.append(iconWrap, labelEl, closeBtn);
      row.appendChild(chip);
    }

    if (existingRow) {
      existingRow.replaceWith(row);
    } else {
      const insertBeforeEl =
        comp.querySelector('[data-testid="wb-composer-voice-wave"]') ??
        comp.querySelector('.wb-composer-bar');
      if (insertBeforeEl) {
        comp.insertBefore(row, insertBeforeEl);
      } else {
        comp.appendChild(row);
      }
    }
  }

  function createMenuRow(opts: {
    testid: string;
    icon: readonly SvgShape[];
    label: string;
    subtitle?: string;
    hint?: string;
    checked?: boolean;
    controlType?: 'option' | 'switch';
    onSelect: () => void;
  }): HTMLButtonElement {
    const row = doc.createElement('button');
    row.type = 'button';
    const isSwitch = opts.controlType === 'switch';
    row.className = `wb-mode-popover-opt wb-composer-plus-opt${
      opts.subtitle ? ' has-subtitle' : ''
    }${opts.checked && !isSwitch ? ' active' : ''}`;
    row.dataset.testid = opts.testid;
    row.setAttribute(
      'role',
      isSwitch ? 'menuitemcheckbox' : opts.checked === undefined ? 'menuitem' : 'menuitemcheckbox',
    );
    if (opts.checked !== undefined) row.setAttribute('aria-checked', String(opts.checked));

    const iconWrap = doc.createElement('span');
    iconWrap.className = 'wb-mode-popover-icon wb-composer-plus-icon';
    iconWrap.appendChild(createStrokeIcon(doc, opts.icon, 16, 1.8));

    const main = doc.createElement('span');
    main.className = opts.subtitle ? 'wb-composer-plus-text-col' : 'wb-mode-popover-main';
    const lbl = doc.createElement('span');
    lbl.className = 'wb-mode-popover-label';
    lbl.textContent = opts.label;
    main.appendChild(lbl);
    if (opts.subtitle) {
      const sub = doc.createElement('span');
      sub.className = 'wb-composer-plus-subtitle';
      sub.textContent = opts.subtitle;
      main.appendChild(sub);
    } else if (opts.hint) {
      const hint = doc.createElement('span');
      hint.className = 'wb-mode-popover-hint';
      hint.textContent = opts.hint;
      main.appendChild(hint);
    }

    row.append(iconWrap, main);

    if (isSwitch) {
      const sw = doc.createElement('span');
      sw.className = `wb-composer-plus-switch${opts.checked ? ' is-on' : ''}`;
      sw.dataset.testid = `${opts.testid}-switch`;
      sw.setAttribute('aria-hidden', 'true');
      const thumb = doc.createElement('span');
      thumb.className = 'wb-composer-plus-switch-thumb';
      if (opts.checked) {
        thumb.appendChild(createStrokeIcon(doc, ICON_CHECK, 10, 2.6));
      }
      sw.appendChild(thumb);
      row.appendChild(sw);
    } else {
      const check = doc.createElement('span');
      check.className = 'wb-mode-popover-check';
      if (opts.checked) check.appendChild(createStrokeIcon(doc, ICON_CHECK, 13, 2.1));
      row.appendChild(check);
    }

    row.addEventListener('click', (e) => {
      e.stopPropagation();
      opts.onSelect();
    });
    return row;
  }

  function renderPlusMenu(anchorBtn: HTMLButtonElement): void {
    const prevScrollTop = plusMenuEl?.scrollTop ?? 0;
    if (plusMenuEl) {
      plusMenuEl.remove();
      plusMenuEl = null;
    }

    const pop = doc.createElement('div');
    pop.className = 'wb-mode-popover wb-composer-plus-menu';
    pop.dataset.testid = 'wb-composer-plus-menu';
    pop.setAttribute('role', 'menu');
    pop.setAttribute('aria-label', '添加与工具');
    pop.setAttribute('data-gcb-ui', 'true');

    if (controller.onOpenAttachmentPicker) {
      const openPicker = controller.onOpenAttachmentPicker;
      pop.appendChild(
        createMenuRow({
          testid: 'wb-composer-plus-attach',
          icon: ICON_UPLOAD_PAPERCLIP,
          label: 'Upload files',
          hint: '上传附件',
          onSelect: () => {
            closePlusMenu();
            openPicker();
          },
        }),
      );
    }

    pop.appendChild(
      createMenuRow({
        testid: 'wb-composer-plus-at',
        icon: ICON_AT,
        label: '引用本地文件',
        hint: '@',
        onSelect: () => {
          closePlusMenu();
          controller.onTriggerAtFileSuggest();
        },
      }),
    );

    if (isGeminiActivePlatform()) {
      const sep = doc.createElement('div');
      sep.className = 'wb-composer-plus-sep';
      sep.setAttribute('role', 'separator');
      pop.appendChild(sep);

      const items = resolveGeminiToolsForMenu(toolsSnapshot);
      for (const tool of items) {
        const icon = GEMINI_TOOL_ICONS[tool.id] ?? ICON_SLIDERS;
        pop.appendChild(
          createMenuRow({
            testid: `wb-composer-tool-opt-${tool.id}`,
            icon,
            label: tool.label,
            subtitle: tool.subtitle,
            hint: !tool.subtitle && tool.conflictsWithGcbProtocol && !tool.active ? '问答用' : undefined,
            checked: tool.active,
            controlType: tool.controlType ?? 'option',
            onSelect: () => {
              void controller.toggleGeminiComposerTool(tool.id).then((next) => {
                if (next) applyToolSnapshot(next);
                syncComposerControls();
                if (plusMenuEl) {
                  const anchor = findPlusBtn();
                  if (anchor) renderPlusMenu(anchor);
                }
              });
            },
          }),
        );
      }
    }

    (doc.body ?? root).appendChild(pop);
    plusMenuEl = pop;
    anchorBtn.classList.add('open');
    anchorBtn.setAttribute('aria-expanded', 'true');

    const win = doc.defaultView ?? window;
    const r = anchorBtn.getBoundingClientRect();
    const winW = win.innerWidth || doc.documentElement?.clientWidth || 1280;
    const winH = win.innerHeight || doc.documentElement?.clientHeight || 800;
    const maxAvailAbove = Math.max(180, Math.round(r.top - 16));
    pop.style.maxHeight = `${Math.min(440, maxAvailAbove)}px`;
    const popW = pop.offsetWidth || 242;
    const popH = Math.min(pop.offsetHeight || 340, Math.min(440, maxAvailAbove));
    const left = Math.max(8, Math.min(r.left, winW - popW - 8));
    const top = Math.max(8, Math.min(r.top - popH - 6, winH - popH - 8));
    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(top)}px`;
    if (prevScrollTop > 0) {
      pop.scrollTop = prevScrollTop;
    }
  }

  function ensurePlusButton(compLeft: HTMLElement): HTMLButtonElement {
    let btn = compLeft.querySelector<HTMLButtonElement>('[data-testid="wb-composer-plus-btn"]');
    if (!btn) {
      const next = doc.createElement('button');
      next.type = 'button';
      next.className = 'wb-composer-plus-btn';
      next.dataset.testid = 'wb-composer-plus-btn';
      next.setAttribute('aria-haspopup', 'menu');
      next.setAttribute('aria-expanded', 'false');
      const dot = doc.createElement('span');
      dot.className = 'wb-composer-plus-dot';
      dot.setAttribute('aria-hidden', 'true');
      next.append(createStrokeIcon(doc, ICON_PLUS, 16, 1.85), dot);
      next.addEventListener('click', () => {
        if (plusMenuEl) {
          closePlusMenu();
        } else {
          renderPlusMenu(next);
          pollToolsIfDue(true);
        }
      });
      btn = next;
    }
    if (compLeft.firstElementChild !== btn) {
      compLeft.prepend(btn);
    }
    syncPlusIndicator(btn);
    return btn;
  }

  function ensureVoiceButton(compRight: HTMLElement): void {
    const existing = compRight.querySelector<HTMLButtonElement>('[data-testid="wb-composer-voice-btn"]');
    if (!hasSpeechSupport()) {
      if (existing) existing.remove();
      return;
    }
    let btn = existing;
    if (!btn) {
      const next = doc.createElement('button');
      next.type = 'button';
      next.className = 'wb-composer-voice-btn';
      next.dataset.testid = 'wb-composer-voice-btn';
      next.addEventListener('click', (e) => {
        e.stopPropagation();
        closePlusMenu();
        if (dictating) {
          stopVoiceDictation({ commitInterim: true });
        } else {
          startVoiceDictation();
        }
      });
      btn = next;
    }
    const submitBtn = compRight.querySelector<HTMLElement>('[data-testid="wb-composer-submit"]');
    if (submitBtn) {
      if (btn.nextElementSibling !== submitBtn) {
        compRight.insertBefore(btn, submitBtn);
      }
    } else if (btn.parentElement !== compRight) {
      compRight.appendChild(btn);
    }
    syncVoiceButtonVisual(btn);
  }

  function syncComposerControls(): void {
    syncWorkbenchBrandPill();
    const comp = findComposer();
    const compLeft = comp?.querySelector<HTMLElement>('.wb-composer-left') ?? null;
    const compRight = comp?.querySelector<HTMLElement>('.wb-composer-right') ?? null;
    if (!comp || !compLeft) return;

    ensurePlusButton(compLeft);
    if (compRight) {
      ensureVoiceButton(compRight);
    }
    syncActiveToolChips(comp);
    syncVoiceWaveDom();

    // Protocol conflict warning banner if `Deep Research` / video / music is active in `Edit` / `Agent` mode
    const mode = latestState?.preferences?.mode ?? 'edit';
    const showConflict =
      isGeminiActivePlatform() &&
      Boolean(toolsSnapshot?.hasProtocolConflict) &&
      (mode === 'edit' || mode === 'agent');
    const existingBanner = comp.querySelector<HTMLElement>('[data-testid="wb-tool-conflict-banner"]');
    if (showConflict && !existingBanner) {
      const banner = doc.createElement('div');
      banner.className = 'wb-tool-conflict-banner';
      banner.dataset.testid = 'wb-tool-conflict-banner';
      const msgSpan = doc.createElement('span');
      msgSpan.textContent =
        '检测到 Gemini 原生输入框已开启 Deep Research / 视频 / 音乐模式，这会阻止模型按约输出 GCB 代码编辑块。';
      const offBtn = doc.createElement('button');
      offBtn.type = 'button';
      offBtn.className = 'wb-btn wb-btn-ghost';
      offBtn.textContent = '一键关闭冲突工具';
      offBtn.addEventListener('click', () => {
        const conflicting =
          toolsSnapshot?.available.filter((t) => t.active && t.conflictsWithGcbProtocol) ?? [];
        for (const t of conflicting) {
          void controller.toggleGeminiComposerTool(t.id).then((next) => {
            if (next) {
              applyToolSnapshot(next);
              syncComposerControls();
            }
          });
        }
      });
      banner.append(msgSpan, offBtn);
      comp.prepend(banner);
    } else if (!showConflict && existingBanner) {
      existingBanner.remove();
    }
  }

  function decorateTimelineFileMentions(): void {
    const chips = root.querySelectorAll<HTMLElement>('.md-file-mention:not([data-gcb-v9-chip])');
    if (chips.length === 0) return;
    const modifiedSet = new Set(latestState?.checkpoint?.modifiedFiles ?? []);
    chips.forEach((chip) => {
      chip.setAttribute('data-gcb-v9-chip', '1');
      const raw = (chip.textContent ?? '').trim();
      const rel = raw.replace(/^@"?|"?$/g, '').split(':')[0] ?? '';
      if (!rel) return;
      const isModified = modifiedSet.has(rel);
      chip.title = isModified
        ? `本地文件 ${rel}（本会话已修改，点击在右侧 Diff 页签查看）`
        : `本地文件引用 ${raw}`;
      if (isModified) {
        chip.classList.add('is-clickable-diff');
      }
    });
  }

  const onRootClickCapture = (e: MouseEvent) => {
    if (!dictating) return;
    const target = e.target as HTMLElement | null;
    const submitBtn = target?.closest<HTMLButtonElement>('[data-testid="wb-composer-submit"]');
    if (!submitBtn || submitBtn.dataset.composerAction !== 'submit') return;
    stopVoiceDictation({ commitInterim: true });
    const ta = root.querySelector<HTMLTextAreaElement>('[data-testid="wb-composer-input"]');
    const comp = findComposer();
    const hasAttachments = Number(comp?.dataset.gcbImgCount ?? '0') > 0;
    if (!ta?.value.trim() && !hasAttachments) {
      e.preventDefault();
      e.stopPropagation();
    }
  };

  const onDocClickCapture = (e: MouseEvent) => {
    if (!plusMenuEl) return;
    const target = e.target as Node | null;
    if (target && plusMenuEl.contains(target)) return;
    const btn = findPlusBtn();
    if (target && btn && btn.contains(target)) return;
    closePlusMenu();
  };

  const onDocKeyDownCapture = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      if (plusMenuEl) {
        e.preventDefault();
        e.stopPropagation();
        closePlusMenu();
        findPlusBtn()?.focus();
        return;
      }
      if (dictating) {
        e.preventDefault();
        e.stopPropagation();
        stopVoiceDictation({ commitInterim: true });
        return;
      }
    }
    if (dictating && e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      const target = e.target as HTMLElement | null;
      if (target?.matches('[data-testid="wb-composer-input"]')) {
        stopVoiceDictation({ commitInterim: true });
      }
    }
  };

  const onRootClick = (e: MouseEvent) => {
    const target = e.target as HTMLElement | null;
    const mentionChip = target?.closest<HTMLElement>('.md-file-mention');
    if (mentionChip) {
      const diffTabBtn = Array.from(
        root.querySelectorAll<HTMLButtonElement>('.wb-tab-btn, [role="tab"], button'),
      ).find((b) => /\bDiff\b/i.test(b.textContent ?? ''));
      diffTabBtn?.click();
    }
  };

  const observer = new MutationObserver(() => {
    syncWorkbenchBrandPill();
    const comp = findComposer();
    const compLeft = comp?.querySelector<HTMLElement>('.wb-composer-left') ?? null;
    const compRight = comp?.querySelector<HTMLElement>('.wb-composer-right') ?? null;
    const needsPlus =
      Boolean(compLeft) && compLeft!.firstElementChild?.getAttribute('data-testid') !== 'wb-composer-plus-btn';
    const submitBtn = compRight?.querySelector<HTMLElement>('[data-testid="wb-composer-submit"]') ?? null;
    const voiceBtn = compRight?.querySelector<HTMLElement>('[data-testid="wb-composer-voice-btn"]') ?? null;
    const needsVoice =
      Boolean(compRight) &&
      hasSpeechSupport() &&
      (!voiceBtn || (submitBtn !== null && voiceBtn.nextElementSibling !== submitBtn));
    const needsToolChips =
      Boolean(comp) &&
      getActivePromptTools().length > 0 &&
      !comp!.querySelector('[data-testid="wb-composer-active-tools"]');
    const needsWave =
      Boolean(comp) &&
      ((dictating && !comp!.querySelector('[data-testid="wb-composer-voice-wave"]')) ||
        (Boolean(voiceErrorText) && !comp!.querySelector('[data-testid="wb-composer-voice-error"]')));

    if (needsPlus || needsVoice || needsToolChips || needsWave) {
      syncComposerControls();
    }
    if (plusMenuEl && !findPlusBtn()) {
      closePlusMenu();
    }
    decorateTimelineFileMentions();
  });
  observer.observe(root, { childList: true, subtree: true });
  root.addEventListener('click', onRootClickCapture, true);
  doc.addEventListener('click', onDocClickCapture, true);
  doc.addEventListener('keydown', onDocKeyDownCapture, true);
  doc.addEventListener('click', onRootClick);
  syncWorkbenchBrandPill();
  syncComposerControls();

  return {
    updateState(state) {
      latestState = state;
      syncWorkbenchBrandPill();
      pollToolsIfDue(false);
      syncComposerControls();
      decorateTimelineFileMentions();
    },
    dispose() {
      closePlusMenu();
      stopVoiceDictation({ commitInterim: false });
      clearVoiceError();
      observer.disconnect();
      root.removeEventListener('click', onRootClickCapture, true);
      doc.removeEventListener('click', onDocClickCapture, true);
      doc.removeEventListener('keydown', onDocKeyDownCapture, true);
      doc.removeEventListener('click', onRootClick);
    },
  };
}
