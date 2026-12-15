import { GeminiComposerToolsSnapshot } from '../adapter/gemini/composer-tools';
import { BridgeDashboardState } from '../runtime-messages';

export interface WorkbenchComposerCapabilitiesController {
  onTriggerAtFileSuggest: () => void;
  fetchGeminiComposerTools: () => Promise<GeminiComposerToolsSnapshot | null>;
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
  onresult: ((ev: { results: ArrayLike<{ isFinal?: boolean; 0?: { transcript?: string } }> }) => void) | null;
  onerror: (() => void) | null;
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

function createAtIconSvg(doc: Document): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = doc.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '14');
  svg.setAttribute('height', '14');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');

  const circle = doc.createElementNS(ns, 'circle');
  circle.setAttribute('cx', '12');
  circle.setAttribute('cy', '12');
  circle.setAttribute('r', '4');

  const path = doc.createElementNS(ns, 'path');
  path.setAttribute('d', 'M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-3.92 7.94');

  svg.append(circle, path);
  return svg;
}

function createSlidersIconSvg(doc: Document): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = doc.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '14');
  svg.setAttribute('height', '14');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');

  for (const d of ['M4 21v-7', 'M4 10V3', 'M12 21v-9', 'M12 8V3', 'M20 21v-5', 'M20 12V3', 'M1 14h6', 'M9 8h6', 'M17 16h6']) {
    const p = doc.createElementNS(ns, 'path');
    p.setAttribute('d', d);
    svg.appendChild(p);
  }
  return svg;
}

function createMicIconSvg(doc: Document): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = doc.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '14');
  svg.setAttribute('height', '14');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');

  for (const d of [
    'M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z',
    'M19 10v2a7 7 0 0 1-14 0v-2',
    'M12 19v4',
    'M8 23h8',
  ]) {
    const p = doc.createElementNS(ns, 'path');
    p.setAttribute('d', d);
    svg.appendChild(p);
  }
  return svg;
}

/**
 * Modular V9 Workbench Composer enhancer (`composer-capabilities-ui.ts`):
 * - Upgrades the left-sidebar `.wb-brand-bar` generation badge to `V9`
 * - Adds `@ 引用` 1-click file reference trigger button inside `.wb-composer-left`
 * - Bridges Gemini native composer Tools (`Canvas`, `Deep Research`, etc.) with protocol-conflict banner in `Edit`/`Agent` modes
 * - Adds optional Web Speech voice dictation button when supported by the browser
 * - Enhances `.md-file-mention` chips in timeline bubbles with click-to-Diff jump when the file has active changes
 */
export function mountWorkbenchComposerCapabilities(
  root: HTMLElement,
  controller: WorkbenchComposerCapabilitiesController,
  doc: Document = document,
): WorkbenchComposerCapabilitiesHandle {
  let latestState: BridgeDashboardState | null = null;
  let toolsSnapshot: GeminiComposerToolsSnapshot | null = null;
  let toolsPopoverEl: HTMLDivElement | null = null;
  let recognition: SpeechRecognitionLike | null = null;
  let dictating = false;
  let lastToolsPollMs = 0;

  function syncWorkbenchBrandPill(): void {
    const brandPill = root.querySelector<HTMLElement>('.wb-brand-bar > .wb-brand-title + .wb-pill');
    if (brandPill && brandPill.textContent !== 'V9') {
      brandPill.textContent = 'V9';
    }
  }

  function closeToolsPopover(): void {
    if (toolsPopoverEl) {
      toolsPopoverEl.remove();
      toolsPopoverEl = null;
    }
  }

  function isGeminiActivePlatform(): boolean {
    const plat =
      latestState?.activeTabGemini?.platform ?? latestState?.preferences?.preferredPlatform ?? 'gemini';
    return plat === 'gemini';
  }

  function pollToolsIfDue(force = false): void {
    if (!isGeminiActivePlatform()) {
      toolsSnapshot = null;
      return;
    }
    const now = Date.now();
    if (!force && now - lastToolsPollMs < 3500) return;
    lastToolsPollMs = now;
    void controller
      .fetchGeminiComposerTools()
      .then((snap) => {
        if (snap) {
          toolsSnapshot = snap;
          syncComposerControls();
        }
      })
      .catch(() => undefined);
  }

  function openToolsPopover(anchorBtn: HTMLElement): void {
    closeToolsPopover();
    const pop = doc.createElement('div');
    pop.className = 'wb-composer-tools-popover';
    pop.dataset.testid = 'wb-composer-tools-popover';
    pop.setAttribute('data-gcb-ui', 'true');

    const title = doc.createElement('div');
    title.className = 'wb-at-suggest-group';
    title.textContent = 'Gemini 原生输入框工具桥接';
    pop.appendChild(title);

    const items =
      toolsSnapshot?.available && toolsSnapshot.available.length > 0
        ? toolsSnapshot.available
        : [
            { id: 'canvas', label: 'Canvas', active: false, conflictsWithGcbProtocol: false },
            {
              id: 'deep-research',
              label: 'Deep Research',
              active: false,
              conflictsWithGcbProtocol: true,
            },
          ];

    for (const tool of items) {
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = `wb-composer-tool-option${tool.active ? ' is-active' : ''}`;
      btn.dataset.testid = `wb-composer-tool-opt-${tool.id}`;

      const nameSpan = doc.createElement('span');
      nameSpan.textContent = tool.label;
      const stateSpan = doc.createElement('span');
      stateSpan.className = 'wb-composer-tool-state';
      stateSpan.textContent = tool.active
        ? '已开启'
        : tool.conflictsWithGcbProtocol
          ? '仅适合直聊/问答'
          : '点击切换';
      btn.append(nameSpan, stateSpan);
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        void controller.toggleGeminiComposerTool(tool.id).then((next) => {
          if (next) toolsSnapshot = next;
          closeToolsPopover();
          syncComposerControls();
        });
      });
      pop.appendChild(btn);
    }

    (doc.body ?? root).appendChild(pop);
    const rect = anchorBtn.getBoundingClientRect();
    const vh = (doc.defaultView ?? window).innerHeight || 800;
    pop.style.left = `${Math.max(12, Math.round(rect.left))}px`;
    pop.style.bottom = `${Math.max(12, Math.round(vh - rect.top + 8))}px`;
    toolsPopoverEl = pop;
  }

  function toggleVoiceDictation(micBtn: HTMLButtonElement): void {
    const win = doc.defaultView ?? window;
    const Ctor = getSpeechRecognitionCtor(win);
    if (!Ctor) return;

    if (dictating && recognition) {
      dictating = false;
      try {
        recognition.stop();
      } catch {
        // ignore
      }
      micBtn.classList.remove('is-recording');
      return;
    }

    const ta = root.querySelector<HTMLTextAreaElement>('[data-testid="wb-composer-input"]');
    if (!ta) return;

    const rec = new Ctor();
    rec.lang = doc.documentElement.lang || 'zh-CN';
    rec.continuous = true;
    rec.interimResults = false;
    rec.onresult = (ev) => {
      const chunks: string[] = [];
      for (let i = 0; i < ev.results.length; i += 1) {
        const res = ev.results[i];
        if (res?.isFinal && res[0]?.transcript) {
          chunks.push(res[0].transcript.trim());
        }
      }
      const spoken = chunks.join(' ').trim();
      if (!spoken) return;
      const liveTa = root.querySelector<HTMLTextAreaElement>('[data-testid="wb-composer-input"]');
      if (!liveTa) return;
      const sep = liveTa.value && !/\s$/.test(liveTa.value) ? ' ' : '';
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
      const nextVal = `${liveTa.value}${sep}${spoken}`;
      if (setter) {
        setter.call(liveTa, nextVal);
      } else {
        liveTa.value = nextVal;
      }
      liveTa.dispatchEvent(new Event('input', { bubbles: true }));
    };
    rec.onerror = () => {
      dictating = false;
      micBtn.classList.remove('is-recording');
    };
    rec.onend = () => {
      dictating = false;
      micBtn.classList.remove('is-recording');
    };

    try {
      recognition = rec;
      dictating = true;
      micBtn.classList.add('is-recording');
      rec.start();
    } catch {
      dictating = false;
      micBtn.classList.remove('is-recording');
    }
  }

  function syncComposerControls(): void {
    syncWorkbenchBrandPill();
    const comp = root.querySelector<HTMLElement>('.wb-composer');
    const compLeft = comp?.querySelector<HTMLElement>('.wb-composer-left') ?? null;
    if (!comp || !compLeft) return;

    // 1. `@ 引用` local file trigger button
    let atBtn = compLeft.querySelector<HTMLButtonElement>('[data-testid="wb-composer-at-btn"]');
    if (!atBtn) {
      atBtn = doc.createElement('button');
      atBtn.type = 'button';
      atBtn.className = 'wb-btn wb-btn-ghost wb-composer-cap-btn';
      atBtn.dataset.testid = 'wb-composer-at-btn';
      atBtn.title = '引用本地工作区文件 / 子代理 / 云端连接器（快捷键 @ 或 Ctrl+Space）';
      const lbl = doc.createElement('span');
      lbl.textContent = '引用';
      atBtn.append(createAtIconSvg(doc), lbl);
      atBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        controller.onTriggerAtFileSuggest();
      });
      compLeft.appendChild(atBtn);
    }

    // 2. Gemini Native Tools pill (only on Gemini platform)
    const existingToolsBtn = compLeft.querySelector<HTMLButtonElement>(
      '[data-testid="wb-composer-tools-btn"]',
    );
    if (isGeminiActivePlatform()) {
      let toolsBtn = existingToolsBtn;
      if (!toolsBtn) {
        toolsBtn = doc.createElement('button');
        toolsBtn.type = 'button';
        toolsBtn.className = 'wb-btn wb-btn-ghost wb-composer-cap-btn';
        toolsBtn.dataset.testid = 'wb-composer-tools-btn';
        toolsBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          if (toolsPopoverEl) {
            closeToolsPopover();
          } else {
            pollToolsIfDue(true);
            openToolsPopover(toolsBtn!);
          }
        });
        compLeft.appendChild(toolsBtn);
      }
      const activeNames = toolsSnapshot?.activeLabels ?? [];
      const btnText = activeNames.length > 0 ? `工具: ${activeNames.join(', ')}` : '工具';
      toolsBtn.classList.toggle('is-active-tool', activeNames.length > 0);
      toolsBtn.title =
        activeNames.length > 0
          ? `当前已激活 Gemini 原生工具：${activeNames.join(', ')}（点击管理）`
          : '同步与切换底层 Gemini 输入框原生工具（Canvas / Deep Research 等）';
      toolsBtn.replaceChildren(
        createSlidersIconSvg(doc),
        Object.assign(doc.createElement('span'), { textContent: btnText }),
      );
    } else if (existingToolsBtn) {
      existingToolsBtn.remove();
    }

    // 3. Optional Web Speech Voice Input button
    const hasSpeech = Boolean(getSpeechRecognitionCtor(doc.defaultView ?? window));
    if (hasSpeech && !compLeft.querySelector('[data-testid="wb-composer-voice-btn"]')) {
      const micBtn = doc.createElement('button');
      micBtn.type = 'button';
      micBtn.className = `wb-btn wb-btn-ghost wb-composer-cap-btn${dictating ? ' is-recording' : ''}`;
      micBtn.dataset.testid = 'wb-composer-voice-btn';
      micBtn.title = '语音听写输入';
      micBtn.setAttribute('aria-label', '语音听写输入');
      micBtn.appendChild(createMicIconSvg(doc));
      micBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleVoiceDictation(micBtn);
      });
      compLeft.appendChild(micBtn);
    }

    // 4. Protocol conflict warning banner if `Deep Research` is active during `Edit` / `Agent` coding mode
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
        '检测到 Gemini 原生输入框已开启 Deep Research / 视频模式，这会阻止模型按约输出 GCB 代码编辑块。';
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
              toolsSnapshot = next;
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

  const onRootClick = (e: MouseEvent) => {
    const target = e.target as HTMLElement | null;
    if (toolsPopoverEl && (!target || !toolsPopoverEl.contains(target))) {
      closeToolsPopover();
    }
    const mentionChip = target?.closest<HTMLElement>('.md-file-mention');
    if (mentionChip) {
      // If a Diff tab button exists in Right Inspector, click it to jump straight to Diff inspection
      const diffTabBtn = Array.from(
        root.querySelectorAll<HTMLButtonElement>('.wb-tab-btn, [role="tab"], button'),
      ).find((b) => /\bDiff\b/i.test(b.textContent ?? ''));
      diffTabBtn?.click();
    }
  };

  const observer = new MutationObserver(() => {
    syncWorkbenchBrandPill();
    const compLeft = root.querySelector('.wb-composer .wb-composer-left');
    if (compLeft && !compLeft.querySelector('[data-testid="wb-composer-at-btn"]')) {
      syncComposerControls();
    }
    decorateTimelineFileMentions();
  });
  observer.observe(root, { childList: true, subtree: true });
  doc.addEventListener('click', onRootClick);
  syncWorkbenchBrandPill();

  return {
    updateState(state) {
      latestState = state;
      syncWorkbenchBrandPill();
      pollToolsIfDue(false);
      syncComposerControls();
      decorateTimelineFileMentions();
    },
    dispose() {
      closeToolsPopover();
      if (dictating && recognition) {
        try {
          recognition.stop();
        } catch {
          // ignore
        }
      }
      observer.disconnect();
      doc.removeEventListener('click', onRootClick);
    },
  };
}
