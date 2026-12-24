// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import {
  extractAllFileMentionsFromText,
  formatCompletedMentionToken,
  parseActiveAtMentionAtCaret,
  parseActiveSlashCommandAtCaret,
} from '../src/workbench/at-mention-parser';
import { mountWorkbenchAtFileSuggest } from '../src/workbench/at-file-suggest-ui';
import { mountWorkbenchComposerImages } from '../src/workbench/composer-images';
import { mountWorkbenchComposerCapabilities } from '../src/workbench/composer-capabilities-ui';
import {
  inspectGeminiComposerToolsWithMenu,
  toggleGeminiComposerTool,
} from '../src/adapter/gemini/composer-tools';

describe('V9 @mention parser, /slash commands, multi-format attachments, and Workbench @suggest UI', () => {
  it('triggers @ after start, whitespace, punctuation, and CJK chars while ignoring emails, SSH, and code fences', () => {
    expect(parseActiveAtMentionAtCaret('@host/src/rpc.rs', 16)?.cleanPathQuery).toBe(
      'host/src/rpc.rs',
    );
    expect(parseActiveAtMentionAtCaret('请分析一下@extension\\src\\main.ts:12-40', 33)).toMatchObject({
      cleanPathQuery: 'extension/src/main.ts',
      lineRangeSuffix: ':12-40',
      startLine: 12,
      endLine: 40,
    });

    // Strips pasted absolute workspace root prefix
    expect(
      parseActiveAtMentionAtCaret('看 @E:\\winsegit\\gemini-coding-bridge\\host\\src\\rpc.rs#L10-L25', 59, {
        workspaceRootHints: ['E:\\winsegit\\gemini-coding-bridge'],
      }),
    ).toMatchObject({
      cleanPathQuery: 'host/src/rpc.rs',
      lineRangeSuffix: '#L10-L25',
      startLine: 10,
      endLine: 25,
    });

    // Never triggers on emails or git SSH remotes or inside unclosed ``` fences
    expect(parseActiveAtMentionAtCaret('联系 user@gmail.com', 17)).toBeNull();
    expect(parseActiveAtMentionAtCaret('git@github.com:winse/repo.git', 14)).toBeNull();
    expect(parseActiveAtMentionAtCaret('```ts\nimport x from @scope/pkg', 30)).toBeNull();
    expect(
      parseActiveAtMentionAtCaret('```ts\n@host/src/rpc.rs', 22, {
        forceOpenInCodeFence: true,
      })?.cleanPathQuery,
    ).toBe('host/src/rpc.rs');
  });

  it('formats single-folder, multi-folder, quoted space-paths, directory drilldowns, and extracts prose mentions', () => {
    expect(
      formatCompletedMentionToken({
        relativePath: 'src/rpc.rs',
        lineRangeSuffix: ':10-30',
      }),
    ).toBe('@src/rpc.rs:10-30 ');

    expect(
      formatCompletedMentionToken({
        relativePath: 'src/proto.ts',
        folderName: 'shared-sdk',
        isMultiFolder: true,
        isPrimaryWorkspace: false,
      }),
    ).toBe('@shared-sdk/src/proto.ts ');

    expect(
      formatCompletedMentionToken({
        relativePath: 'my docs/design spec.md',
      }),
    ).toBe('@"my docs/design spec.md" ');

    expect(
      formatCompletedMentionToken({
        relativePath: 'host/src',
        isDir: true,
        drillDownDir: true,
      }),
    ).toBe('@host/src/');

    const extracted = extractAllFileMentionsFromText(
      '对比 @host/src/rpc.rs:180-245、@"docs/my spec.md" 和 @Google Drive，忽略 foo@bar.com 与 ```\n@ignored/in_fence.ts\n``` 以及 @sub-1',
      { knownSubagentIds: new Set(['sub-1']) },
    );
    expect(extracted.map((m) => [m.relativePath, m.startLine, m.endLine])).toEqual([
      ['host/src/rpc.rs', 180, 245],
      ['docs/my spec.md', undefined, undefined],
    ]);

    expect(parseActiveSlashCommandAtCaret('/rev', 4)).toEqual({
      startOffset: 0,
      endOffset: 4,
      query: 'rev',
    });
    expect(parseActiveSlashCommandAtCaret('hello /rev', 10)).toBeNull();
  });

  it('supports keyboard navigation, IME composing guard, Tab directory drilldown, and /command completion in Workbench', async () => {
    document.body.innerHTML = '';
    const root = document.createElement('div');
    const comp = document.createElement('div');
    comp.className = 'wb-composer';
    const ta = document.createElement('textarea');
    ta.dataset.testid = 'wb-composer-input';
    const left = document.createElement('div');
    left.className = 'wb-composer-left';
    comp.append(ta, left);
    root.appendChild(comp);
    document.body.appendChild(root);

    const suggestSpy = vi.fn(async ({ query }: { query: string }) => {
      if (query === 'host/') {
        return {
          items: [
            {
              workspaceId: 'ws-1',
              folderName: 'gcb',
              isPrimaryWorkspace: true,
              relativePath: 'host/src',
              isDir: true,
              size: 0,
              mtimeMs: 100,
              gitActive: false,
              score: 2000,
              matchIndices: [0, 1, 2, 3, 4],
            },
          ],
          isMultiFolder: false,
        };
      }
      if (query === 'host/src/') {
        return {
          items: [
            {
              workspaceId: 'ws-1',
              folderName: 'gcb',
              isPrimaryWorkspace: true,
              relativePath: 'host/src/rpc.rs',
              isDir: false,
              size: 67600,
              mtimeMs: 200,
              gitActive: true,
              score: 1800,
              matchIndices: [0, 1, 2, 3, 4, 5, 6, 7, 8],
            },
          ],
          isMultiFolder: false,
        };
      }
      return { items: [], isMultiFolder: false };
    });

    const handle = mountWorkbenchAtFileSuggest(root, { suggestWorkspaceFiles: suggestSpy }, document);
    handle.updateDashboardState({
      hostConnected: true,
      hostError: null,
      hostInfo: null,
      workspaces: [
        {
          workspaceId: 'ws-1',
          name: 'gcb',
          displayHint: '.../winse/gcb',
          allowSendToGemini: true,
          lastUsedAtMs: 1,
        },
      ],
      preferences: {
        mode: 'edit',
        approvalPolicy: 'smart',
        agentAllowedCommands: [],
        followUpBehavior: 'queue',
        autoSend: true,
        selectedWorkspaceId: 'ws-1',
      },
      activeTabGemini: {
        tabId: 1,
        platform: 'gemini',
        conversationKey: 'conv:1',
        documentId: 'doc-1',
        generating: false,
        hasDraft: false,
      },
      checkpoint: null,
    });

    ta.value = '检查 @host/';
    ta.setSelectionRange(ta.value.length, ta.value.length);
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 45));

    expect(handle.isOpen()).toBe(true);

    // During IME composition (`isComposing: true`), Enter MUST NOT hijack or close the suggest menu
    const imeEnter = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
      isComposing: true,
    });
    ta.dispatchEvent(imeEnter);
    expect(ta.value).toBe('检查 @host/');
    expect(handle.isOpen()).toBe(true);

    // Pressing Tab on directory `host/src` drills down into `@host/src/` and loads `host/src/rpc.rs`
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    expect(ta.value).toBe('检查 @host/src/');
    await new Promise((r) => setTimeout(r, 40));
    expect(suggestSpy).toHaveBeenCalledWith(expect.objectContaining({ query: 'host/src/' }));

    // Pressing Enter confirms `@host/src/rpc.rs `
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(ta.value).toBe('检查 @host/src/rpc.rs ');
    expect(handle.isOpen()).toBe(false);

    // Typing `/rev` triggers slash command suggest and completes `/review`
    ta.value = '/rev';
    ta.setSelectionRange(4, 4);
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    expect(handle.isOpen()).toBe(true);
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(ta.value).toBe('/review');

    handle.dispose();
  });

  it('syncs left-sidebar brand badge to app version, accepts code/PDF attachments, and renders tools conflict banner', async () => {
    document.body.innerHTML = '';
    const root = document.createElement('div');
    const brandBar = document.createElement('div');
    brandBar.className = 'wb-brand-bar';
    const brandTitle = document.createElement('span');
    brandTitle.className = 'wb-brand-title';
    brandTitle.textContent = 'Gemini Coding Bridge';
    const brandPill = document.createElement('span');
    brandPill.className = 'wb-pill';
    brandPill.textContent = 'V7';
    brandBar.append(brandTitle, brandPill);
    const comp = document.createElement('div');
    comp.className = 'wb-composer';
    const ta = document.createElement('textarea');
    ta.dataset.testid = 'wb-composer-input';
    const bar = document.createElement('div');
    bar.className = 'wb-composer-bar';
    const left = document.createElement('div');
    left.className = 'wb-composer-left';
    bar.appendChild(left);
    comp.append(ta, bar);
    root.append(brandBar, comp);
    document.body.appendChild(root);

    const imgs = mountWorkbenchComposerImages(root, { doc: document });
    const rsFile = new File(['pub fn demo() {}\n'], 'rpc.rs', { type: 'text/plain' });
    const pdfFile = new File(['%PDF-1.4'], 'spec.pdf', { type: 'application/pdf' });
    const addedCount = await imgs.addFiles([rsFile, pdfFile]);
    expect(addedCount).toBe(2);
    expect(imgs.getImages()[0]?.uploadFileName).toBe('rpc.rs.txt');
    expect(imgs.getImages()[1]?.uploadFileName).toBe('spec.pdf');
    expect(root.querySelectorAll('[data-testid="wb-composer-file-chip"]')).toHaveLength(2);

    const toggleSpy = vi.fn(async () => ({
      available: [{ id: 'deep-research', label: 'Deep Research', active: false, conflictsWithGcbProtocol: true }],
      activeLabels: [],
      hasProtocolConflict: false,
    }));
    const openPickerSpy = vi.fn();
    const atSpy = vi.fn();
    const caps = mountWorkbenchComposerCapabilities(
      root,
      {
        onTriggerAtFileSuggest: atSpy,
        onOpenAttachmentPicker: openPickerSpy,
        fetchGeminiComposerTools: async () => ({
          available: [{ id: 'deep-research', label: 'Deep Research', active: true, conflictsWithGcbProtocol: true }],
          activeLabels: ['Deep Research'],
          hasProtocolConflict: true,
        }),
        toggleGeminiComposerTool: toggleSpy,
      },
      document,
    );
    expect(brandPill.textContent).toMatch(/^v\d+\.\d+\.\d+/);
    // Simulate left pane rebuild recreating legacy V7 pill -> MutationObserver restores real version
    brandPill.textContent = 'V7';
    const rebuiltMarker = document.createElement('span');
    brandBar.appendChild(rebuiltMarker);
    await new Promise((r) => setTimeout(r, 10));
    expect(brandPill.textContent).toMatch(/^v\d+\.\d+\.\d+/);
    // When extension manifest version is available, brand badge must reflect manifest version
    // rather than being downgraded by an older running hostVersion.
    const prevChrome = (globalThis as { chrome?: unknown }).chrome;
    (globalThis as { chrome?: unknown }).chrome = {
      runtime: {
        getManifest: () => ({ version: '0.3.8' }),
      },
    };
    try {
      caps.updateState({
        hostConnected: true,
        hostError: null,
        hostInfo: {
          hostName: 'com.geminicoding.bridge',
          hostVersion: '0.3.4',
          protocolVersion: 1,
          os: 'windows',
          arch: 'x86_64',
          maxFrameBytes: 768 * 1024,
          privilegeNotice: 'local',
          capabilities: [],
        },
        workspaces: [],
        preferences: {
          mode: 'edit',
          approvalPolicy: 'smart',
          agentAllowedCommands: [],
          followUpBehavior: 'queue',
          autoSend: true,
          selectedWorkspaceId: null,
        },
        activeTabGemini: {
          tabId: 1,
          platform: 'gemini',
          conversationKey: 'conv:1',
          documentId: 'doc-1',
          generating: false,
          hasDraft: false,
        },
        checkpoint: null,
      });
      expect(brandPill.textContent).toBe('v0.3.8');
    } finally {
      if (prevChrome === undefined) {
        delete (globalThis as { chrome?: unknown }).chrome;
      } else {
        (globalThis as { chrome?: unknown }).chrome = prevChrome;
      }
    }
    caps.updateState({
      hostConnected: true,
      hostError: null,
      hostInfo: null,
      workspaces: [],
      preferences: {
        mode: 'edit',
        approvalPolicy: 'smart',
        agentAllowedCommands: [],
        followUpBehavior: 'queue',
        autoSend: true,
        selectedWorkspaceId: null,
      },
      activeTabGemini: {
        tabId: 1,
        platform: 'gemini',
        conversationKey: 'conv:1',
        documentId: 'doc-1',
        generating: false,
        hasDraft: false,
      },
      checkpoint: null,
    });
    await new Promise((r) => setTimeout(r, 30));
    const banner = root.querySelector('[data-testid="wb-tool-conflict-banner"]');
    expect(banner).not.toBeNull();
    banner?.querySelector('button')?.click();
    await new Promise((r) => setTimeout(r, 20));
    expect(toggleSpy).toHaveBeenCalledWith('deep-research');

    // All composer capabilities are folded into one "+" menu at the far left of the toolbar
    left.appendChild(document.createElement('span'));
    await new Promise((r) => setTimeout(r, 10));
    const plusBtn = left.querySelector<HTMLButtonElement>('[data-testid="wb-composer-plus-btn"]')!;
    expect(plusBtn).not.toBeNull();
    expect(left.firstElementChild).toBe(plusBtn);
    for (const legacy of ['wb-composer-at-btn', 'wb-composer-tools-btn', 'wb-composer-add-image']) {
      expect(root.querySelector(`[data-testid="${legacy}"]`)).toBeNull();
    }
    plusBtn.click();
    const menu = document.querySelector<HTMLElement>('[data-testid="wb-composer-plus-menu"]')!;
    expect(menu).not.toBeNull();
    expect(menu.querySelector('[data-testid="wb-composer-tool-opt-deep-research"]')).not.toBeNull();
    menu.querySelector<HTMLButtonElement>('[data-testid="wb-composer-plus-attach"]')!.click();
    expect(openPickerSpy).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[data-testid="wb-composer-plus-menu"]')).toBeNull();
    plusBtn.click();
    document
      .querySelector<HTMLButtonElement>('[data-testid="wb-composer-plus-at"]')!
      .click();
    expect(atSpy).toHaveBeenCalledTimes(1);
    // Outside click closes the menu
    plusBtn.click();
    expect(document.querySelector('[data-testid="wb-composer-plus-menu"]')).not.toBeNull();
    ta.click();
    expect(document.querySelector('[data-testid="wb-composer-plus-menu"]')).toBeNull();

    caps.dispose();
    imgs.dispose();
  });

  it('places Gemini-style voice input on the right, auto-hides empty send button, and handles live waveform stop vs send', async () => {
    const anyWin = window as unknown as {
      webkitSpeechRecognition?: new () => unknown;
    };
    const prevSpeechCtor = anyWin.webkitSpeechRecognition;

    const instances: Array<{
      lang: string;
      continuous: boolean;
      interimResults: boolean;
      onresult: ((ev: { results: Array<{ isFinal?: boolean; 0?: { transcript?: string } }> }) => void) | null;
      onspeechstart?: (() => void) | null;
      onspeechend?: (() => void) | null;
      onerror: ((ev?: { error?: string }) => void) | null;
      onend: (() => void) | null;
      start: ReturnType<typeof vi.fn>;
      stop: ReturnType<typeof vi.fn>;
    }> = [];

    class FakeSpeechRecognition {
      lang = '';
      continuous = false;
      interimResults = false;
      onresult = null;
      onspeechstart = null;
      onspeechend = null;
      onerror = null;
      onend = null;
      start = vi.fn();
      stop = vi.fn();
      constructor() {
        instances.push(this);
      }
    }
    anyWin.webkitSpeechRecognition = FakeSpeechRecognition;

    try {
      document.body.innerHTML = '';
      const root = document.createElement('div');
      document.body.appendChild(root);

      const comp = document.createElement('div');
      comp.className = 'wb-composer';
      const ta = document.createElement('textarea');
      ta.dataset.testid = 'wb-composer-input';
      const bar = document.createElement('div');
      bar.className = 'wb-composer-bar';
      const left = document.createElement('div');
      left.className = 'wb-composer-left';
      const right = document.createElement('div');
      right.className = 'wb-composer-right';
      const modelBtn = document.createElement('button');
      modelBtn.type = 'button';
      modelBtn.dataset.testid = 'wb-composer-model-btn';
      modelBtn.textContent = 'Carbon High';
      const submitBtn = document.createElement('button');
      submitBtn.type = 'button';
      submitBtn.dataset.testid = 'wb-composer-submit';
      submitBtn.dataset.composerAction = 'submit';
      submitBtn.hidden = true;

      let voiceDictating = false;
      let voiceHasInterim = false;
      const syncSubmit = () => {
        const hasInput = ta.value.trim().length > 0 || voiceHasInterim;
        submitBtn.hidden = !hasInput && !voiceDictating;
      };
      ta.addEventListener('input', syncSubmit);
      comp.addEventListener('gcb:composer-voice-change', (ev) => {
        const detail = (ev as CustomEvent<{ dictating?: boolean; hasInterim?: boolean }>).detail;
        voiceDictating = Boolean(detail?.dictating);
        voiceHasInterim = Boolean(detail?.hasInterim);
        syncSubmit();
      });
      const submitSpy = vi.fn();
      submitBtn.addEventListener('click', () => {
        if (ta.value.trim()) submitSpy(ta.value.trim());
      });

      right.append(modelBtn, submitBtn);
      bar.append(left, right);
      comp.append(ta, bar);
      root.appendChild(comp);

      const caps = mountWorkbenchComposerCapabilities(
        root,
        {
          onTriggerAtFileSuggest: vi.fn(),
          onOpenAttachmentPicker: vi.fn(),
          fetchGeminiComposerTools: async () => null,
          toggleGeminiComposerTool: async () => null,
        },
        document,
      );

      // 1. Voice button sits between model picker and submit button; NOT inside "+" menu
      const rightChildren = Array.from(right.children);
      const voiceBtn = right.querySelector<HTMLButtonElement>('[data-testid="wb-composer-voice-btn"]')!;
      expect(voiceBtn).not.toBeNull();
      expect(rightChildren).toEqual([modelBtn, voiceBtn, submitBtn]);
      expect(submitBtn.hidden).toBe(true);

      left.querySelector<HTMLButtonElement>('[data-testid="wb-composer-plus-btn"]')!.click();
      expect(document.querySelector('[data-testid="wb-composer-plus-voice"]')).toBeNull();
      ta.click();

      // 2. Typing reveals send button on the right of voice icon; clearing hides it again
      ta.value = '继续';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      expect(submitBtn.hidden).toBe(false);
      ta.value = '';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      expect(submitBtn.hidden).toBe(true);

      // 3. Starting voice dictation displays waveform bar, flips mic to stop square, and shows send button
      voiceBtn.click();
      expect(instances).toHaveLength(1);
      const rec1 = instances[0]!;
      expect(rec1.continuous).toBe(true);
      expect(rec1.interimResults).toBe(true);
      expect(rec1.start).toHaveBeenCalledTimes(1);
      expect(voiceBtn.classList.contains('is-recording')).toBe(true);
      expect(voiceBtn.getAttribute('aria-pressed')).toBe('true');
      expect(comp.querySelector('[data-testid="wb-composer-voice-wave"]')).not.toBeNull();
      expect(submitBtn.hidden).toBe(false);

      // Cumulative continuous results append each final phrase once without duplication
      rec1.onresult?.({
        results: [{ isFinal: true, 0: { transcript: '检查一下' } }],
      });
      expect(ta.value).toBe('检查一下');
      rec1.onresult?.({
        results: [
          { isFinal: true, 0: { transcript: '检查一下' } },
          { isFinal: false, 0: { transcript: '构建报错' } },
        ],
      });
      expect(ta.value).toBe('检查一下');
      expect(comp.querySelector('[data-testid="wb-composer-voice-interim"]')?.textContent).toBe('构建报错');

      // Clicking Stop commits pending interim text without submitting, and keeps send visible
      voiceBtn.click();
      expect(rec1.stop).toHaveBeenCalledTimes(1);
      expect(ta.value).toBe('检查一下构建报错');
      expect(voiceBtn.classList.contains('is-recording')).toBe(false);
      expect(comp.querySelector('[data-testid="wb-composer-voice-wave"]')).toBeNull();
      expect(submitBtn.hidden).toBe(false);

      // 4. Starting a new dictation and clicking Send commits interim text, stops recording, and submits
      ta.value = '';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      expect(submitBtn.hidden).toBe(true);
      voiceBtn.click();
      const rec2 = instances[1]!;
      rec2.onresult?.({
        results: [{ isFinal: false, 0: { transcript: '直接发送这段语音' } }],
      });
      submitBtn.click();
      expect(rec2.stop).toHaveBeenCalledTimes(1);
      expect(submitSpy).toHaveBeenCalledWith('直接发送这段语音');
      expect(comp.querySelector('[data-testid="wb-composer-voice-wave"]')).toBeNull();

      // 5. Clicking Send while dictating with NO text stops recording cleanly without firing submit
      ta.value = '';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      voiceBtn.click();
      const rec3 = instances[2]!;
      submitSpy.mockClear();
      submitBtn.click();
      expect(rec3.stop).toHaveBeenCalledTimes(1);
      expect(submitSpy).not.toHaveBeenCalled();
      expect(submitBtn.hidden).toBe(true);

      caps.dispose();
    } finally {
      if (prevSpeechCtor === undefined) {
        delete anyWin.webkitSpeechRecognition;
      } else {
        anyWin.webkitSpeechRecognition = prevSpeechCtor;
      }
    }
  });

  it('renders Gemini-matched + menu icons, active tool chips, multi-format file/bubble chips, and omits unsupported cloud menus', async () => {
    document.body.innerHTML = '';
    const root = document.createElement('div');
    const comp = document.createElement('div');
    comp.className = 'wb-composer';
    const bar = document.createElement('div');
    bar.className = 'wb-composer-bar';
    const left = document.createElement('div');
    left.className = 'wb-composer-left';
    bar.appendChild(left);
    comp.appendChild(bar);
    root.appendChild(comp);
    document.body.appendChild(root);

    let personalOn = false;
    let canvasOn = false;
    const toggleSpy = vi.fn(async (id: string) => {
      if (id === 'personal-intelligence') personalOn = !personalOn;
      if (id === 'canvas') canvasOn = !canvasOn;
      return {
        available: [
          {
            id: 'canvas',
            label: 'Canvas',
            controlType: 'option' as const,
            active: canvasOn,
            conflictsWithGcbProtocol: false,
          },
          {
            id: 'personal-intelligence',
            label: 'Personal Intelligence',
            subtitle: 'Labs',
            controlType: 'switch' as const,
            active: personalOn,
            conflictsWithGcbProtocol: false,
          },
        ],
        activeLabels: canvasOn ? ['Canvas'] : [],
        hasProtocolConflict: false,
      };
    });

    const caps = mountWorkbenchComposerCapabilities(
      root,
      {
        onTriggerAtFileSuggest: vi.fn(),
        onOpenAttachmentPicker: vi.fn(),
        fetchGeminiComposerTools: async () => null,
        toggleGeminiComposerTool: toggleSpy,
      },
      document,
    );

    const plusBtn = left.querySelector<HTMLButtonElement>('[data-testid="wb-composer-plus-btn"]')!;
    plusBtn.click();

    const menu = document.querySelector<HTMLElement>('[data-testid="wb-composer-plus-menu"]')!;
    expect(menu).not.toBeNull();
    // Unsupported cloud upload pickers are intentionally omitted
    expect(menu.querySelector('[data-testid="wb-composer-plus-drive"]')).toBeNull();
    expect(menu.querySelector('[data-testid="wb-composer-plus-more-uploads"]')).toBeNull();

    const expectedToolTestIds = [
      'wb-composer-tool-opt-search-google',
      'wb-composer-tool-opt-create-images',
      'wb-composer-tool-opt-create-video',
      'wb-composer-tool-opt-create-music',
      'wb-composer-tool-opt-canvas',
      'wb-composer-tool-opt-deep-research',
      'wb-composer-tool-opt-guided-learning',
      'wb-composer-tool-opt-personal-intelligence',
    ];
    const iconSignatures = new Set<string>();
    for (const id of expectedToolTestIds) {
      const row = menu.querySelector<HTMLElement>(`[data-testid="${id}"]`);
      expect(row).not.toBeNull();
      const svgHtml = row!.querySelector('svg')?.innerHTML ?? '';
      expect(svgHtml.length).toBeGreaterThan(10);
      iconSignatures.add(svgHtml);
    }
    // Every single Gemini tool has its own distinct Gemini-matched SVG icon
    expect(iconSignatures.size).toBe(expectedToolTestIds.length);

    // Personal Intelligence renders Labs subtitle and pill switch, without creating a composer chip
    const piRow = menu.querySelector<HTMLButtonElement>(
      '[data-testid="wb-composer-tool-opt-personal-intelligence"]',
    )!;
    expect(piRow.textContent).toContain('Labs');
    piRow.click();
    await vi.waitFor(() => {
      const updatedSwitch = document.querySelector(
        '[data-testid="wb-composer-tool-opt-personal-intelligence-switch"]',
      );
      expect(updatedSwitch?.classList.contains('is-on')).toBe(true);
    });
    expect(comp.querySelector('[data-testid="wb-composer-active-tools"]')).toBeNull();

    // Activating Canvas shows a visible removable `[icon Canvas ×]` chip inside the workbench composer
    document.querySelector<HTMLButtonElement>('[data-testid="wb-composer-tool-opt-canvas"]')!.click();
    await vi.waitFor(() => {
      const chip = comp.querySelector<HTMLElement>('[data-testid="wb-composer-active-tool-canvas"]');
      expect(chip).not.toBeNull();
      expect(chip!.textContent).toContain('Canvas');
      expect(chip!.querySelector('svg')).not.toBeNull();
    });
    // Clicking the chip's `×` closes Canvas and removes the active tool chip row
    comp.querySelector<HTMLButtonElement>('[data-testid="wb-composer-active-tool-remove-canvas"]')!.click();
    await vi.waitFor(() => {
      expect(comp.querySelector('[data-testid="wb-composer-active-tools"]')).toBeNull();
    });
    expect(toggleSpy).toHaveBeenCalledWith('canvas');
    caps.dispose();

    // Multi-format local attachments (Office, audio, video, zip) preserve binary names & render file chips
    const imgs = mountWorkbenchComposerImages(root, { doc: document });
    const docx = new File(['PK\x03\x04'], 'plan.docx', {
      type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    });
    const mp3 = new File(['ID3'], 'meeting.mp3', { type: 'audio/mpeg' });
    const mp4 = new File(['ftyp'], 'demo.mp4', { type: 'video/mp4' });
    const zip = new File(['PK\x03\x04'], 'bundle.zip', { type: 'application/zip' });
    expect(await imgs.addFiles([docx, mp3, mp4, zip])).toBe(4);
    expect(imgs.getImages().map((a) => a.uploadFileName)).toEqual([
      'plan.docx',
      'meeting.mp3',
      'demo.mp4',
      'bundle.zip',
    ]);
    const badges = Array.from(root.querySelectorAll('.wb-composer-file-badge')).map((b) => b.textContent);
    expect(badges).toEqual(['DOC', 'AUD', 'VID', 'ZIP']);

    // Sent user bubble renders clean file chips (NOT broken <img> tags) for non-image attachments
    imgs.consumeImagesForSubmit('帮我分析这些资料');
    const bubble = document.createElement('div');
    bubble.className = 'wb-user-bubble';
    const content = document.createElement('div');
    content.className = 'wb-user-bubble-content';
    content.textContent = '帮我分析这些资料';
    bubble.appendChild(content);
    root.appendChild(bubble);
    await new Promise((r) => setTimeout(r, 15));
    expect(bubble.querySelectorAll('[data-testid="wb-user-bubble-file-chip"]')).toHaveLength(4);
    expect(bubble.querySelectorAll('img')).toHaveLength(0);
    imgs.dispose();

    // Verify Gemini native `+` menu DOM adapter (inspect + toggle switch)
    document.body.innerHTML = `
      <input-area-v2>
        <button type="button" class="upload-card-button" aria-label="Open upload file menu">
          <mat-icon fonticon="add"></mat-icon>
        </button>
      </input-area-v2>
      <div class="cdk-overlay-container"></div>
    `;
    const overlay = document.querySelector<HTMLElement>('.cdk-overlay-container')!;
    const nativePlus = document.querySelector<HTMLButtonElement>('.upload-card-button')!;
    const rectStub = () => ({ left: 10, top: 10, right: 80, bottom: 40, width: 70, height: 30 });
    Object.defineProperty(nativePlus, 'getBoundingClientRect', { value: rectStub });

    let nativePersonalOn = true;
    nativePlus.addEventListener('click', () => {
      overlay.innerHTML = `
        <div class="cdk-overlay-backdrop"></div>
        <div class="cdk-overlay-pane">
          <button role="menuitem">Search Google</button>
          <button role="menuitem">Canvas</button>
          <button role="menuitem">Guided Learning</button>
          <div role="menuitem">
            <span>Personal Intelligence</span><span>Labs</span>
            <button role="switch" aria-checked="${nativePersonalOn}">toggle</button>
          </div>
        </div>
      `;
      overlay.querySelectorAll<HTMLElement>('button, [role="menuitem"], [role="switch"]').forEach((el) => {
        Object.defineProperty(el, 'getBoundingClientRect', { value: rectStub });
      });
      overlay.querySelector('.cdk-overlay-backdrop')?.addEventListener('click', () => {
        overlay.innerHTML = '';
      });
      overlay.querySelector('[role="switch"]')?.addEventListener('click', (e) => {
        e.stopPropagation();
        nativePersonalOn = !nativePersonalOn;
        (e.currentTarget as HTMLElement).setAttribute('aria-checked', String(nativePersonalOn));
      });
    });

    const inspected = await inspectGeminiComposerToolsWithMenu(document);
    expect(inspected.inspectedFromMenu).toBe(true);
    expect(inspected.available.map((t) => t.id)).toEqual([
      'search-google',
      'canvas',
      'guided-learning',
      'personal-intelligence',
    ]);
    expect(inspected.available.find((t) => t.id === 'personal-intelligence')?.active).toBe(true);
    // Switch-type Labs setting doesn't pollute per-prompt activeLabels
    expect(inspected.activeLabels).toEqual([]);
    expect(overlay.innerHTML).toBe('');

    const afterToggle = await toggleGeminiComposerTool(document, 'personal-intelligence');
    expect(afterToggle.available.find((t) => t.id === 'personal-intelligence')?.active).toBe(false);
  });
});
