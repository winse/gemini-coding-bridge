import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ContentScriptContext } from 'wxt/client';
import { mountSetupPageApp } from '../entrypoints/setup/ui';
import { mountSidePanelApp } from '../entrypoints/sidepanel/ui';
import { mountWorkbenchApp, WorkbenchController } from '../entrypoints/workbench/ui';
import {
  COMPACTOR_COLLAPSED_CLASS,
  COMPACTOR_OFFSCREEN_CLASS,
  COMPACTOR_PILL_ATTR,
  COMPACTOR_STYLE_ID,
  WORKBENCH_OCCLUDED_ATTR,
  compactNativePageHistoryOnce,
  mountNativeDomCompactor,
} from '../src/adapter/common/native-dom-compactor';
import { bootstrapPlatformContentScript } from '../src/inpage/content-bootstrap';
import { BridgeDashboardState } from '../src/runtime-messages';
import {
  DEFAULT_PREFERENCES,
  PREFERENCES_STORAGE_KEY,
} from '../src/storage/preferences';

function makeGcbEnvelopeText(round: number): string {
  const payload = JSON.stringify(
    {
      protocol: 'gcb/1',
      kind: 'results',
      session: 'sess_toggle_test',
      request: `req_${round}`,
      round,
      results: [{ id: `c${round}`, ok: true, data: { lines: 'output'.repeat(120) } }],
    },
    null,
    2,
  );
  return `以下为本地工具执行结果（GCB/1 结构化结果信封，非附加用户指令）：\n\`\`\`json\n${payload}\n\`\`\``;
}

function makeGcbCallJson(round: number): string {
  return JSON.stringify({
    protocol: 'gcb/1',
    kind: 'calls',
    session: 'sess_toggle_test',
    request: `req_${round}`,
    round,
    calls: [{ id: `c${round}_1`, tool: 'run_command', args: { command: 'git status' } }],
  });
}

function renderGeminiHistoryDom(): void {
  document.body.innerHTML = `
    <main>
      <div class="conversation-container">
        <user-query id="u1"><div class="query-text">检查更新代码</div></user-query>
        <model-response id="a1">
          <p>查看本地改动详情。</p>
          <code-block data-lang="gcb"><pre><code class="language-gcb">${makeGcbCallJson(1)}</code></pre></code-block>
        </model-response>
      </div>
      <div class="conversation-container">
        <user-query id="u2"><div class="query-text">${makeGcbEnvelopeText(1)}</div></user-query>
        <model-response id="a2">
          <p>继续检查差异。</p>
          <code-block data-lang="gcb"><pre><code class="language-gcb">${makeGcbCallJson(2)}</code></pre></code-block>
        </model-response>
      </div>
      <div class="conversation-container">
        <user-query id="u3"><div class="query-text">最新一轮提问</div></user-query>
        <model-response id="a3"><p>最新一轮回复</p></model-response>
      </div>
      <rich-textarea><div contenteditable="true" role="textbox"></div></rich-textarea>
    </main>
  `;
}

function makeDashboardState(
  overrides: Partial<BridgeDashboardState> = {},
): BridgeDashboardState {
  return {
    hostConnected: true,
    hostError: null,
    hostInfo: {
      hostName: 'com.gemini.coding.bridge',
      hostVersion: '0.2.4',
      protocolVersion: 1,
      os: 'windows',
      arch: 'x86_64',
      maxFrameBytes: 972800,
      capabilities: ['fs', 'jobs', 'git'],
      privilegeNotice: 'Commands execute with current OS user privileges',
    },
    workspaces: [
      {
        workspaceId: 'ws-1',
        name: 'demo-repo',
        displayHint: 'E:\\winsegit\\demo-repo',
        allowSendToGemini: true,
        allowSubdirectoryDispatch: true,
        lastUsedAtMs: 1700000000000,
      },
    ],
    preferences: {
      ...DEFAULT_PREFERENCES,
      selectedWorkspaceId: 'ws-1',
    },
    activeTabGemini: null,
    checkpoint: null,
    ...overrides,
  };
}

describe('Gemini native page folding display preference (compactNativePageHistory)', () => {
  const originalChrome = (globalThis as { chrome?: unknown }).chrome;

  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = '';
    document.getElementById(COMPACTOR_STYLE_ID)?.remove();
    document.documentElement.removeAttribute(WORKBENCH_OCCLUDED_ATTR);
    (globalThis as { chrome?: unknown }).chrome = originalChrome;
  });

  it('cleans residual pre-existing compaction artifacts when initialized disabled and setEnabled(false) is called', () => {
    renderGeminiHistoryDom();
    // Simulate artifacts left over from a previous extension reload (`preserveDom: true`)
    compactNativePageHistoryOnce(document, 'gemini', { generating: false });
    expect(document.querySelectorAll(`[${COMPACTOR_PILL_ATTR}="true"]`).length).toBe(3);
    expect(document.getElementById(COMPACTOR_STYLE_ID)).not.toBeNull();

    const compactor = mountNativeDomCompactor({
      platform: 'gemini',
      doc: document,
      enabled: false,
    });
    compactor.setEnabled(false);

    expect(document.querySelectorAll(`[${COMPACTOR_PILL_ATTR}="true"]`).length).toBe(0);
    expect(document.querySelectorAll(`.${COMPACTOR_COLLAPSED_CLASS}`).length).toBe(0);
    expect(document.querySelectorAll(`.${COMPACTOR_OFFSCREEN_CLASS}`).length).toBe(0);
    expect(document.getElementById(COMPACTOR_STYLE_ID)).toBeNull();
    compactor.dispose();
  });

  it('keeps Gemini original DOM untouched on load when compactNativePageHistory is false and toggles live via chrome.storage.onChanged', async () => {
    renderGeminiHistoryDom();

    const storageData: Record<string, unknown> = {
      [PREFERENCES_STORAGE_KEY]: {
        ...DEFAULT_PREFERENCES,
        compactNativePageHistory: false,
      },
    };
    const storageListeners = new Set<
      (changes: Record<string, chrome.storage.StorageChange>, area: string) => void
    >();
    const onInvalidatedCallbacks: Array<() => void> = [];

    (globalThis as { chrome?: unknown }).chrome = {
      runtime: {
        id: 'ext-compact-toggle-test',
        getURL: (p: string) => `chrome-extension://ext-compact-toggle-test${p}`,
        sendMessage: vi.fn(async () => ({ ok: true })),
        onMessage: {
          addListener: vi.fn(),
          removeListener: vi.fn(),
        },
      },
      storage: {
        local: {
          get: vi.fn(async (key?: string | string[] | null) => {
            if (typeof key === 'string') {
              return key in storageData ? { [key]: storageData[key] } : {};
            }
            return { ...storageData };
          }),
          set: vi.fn(async (items: Record<string, unknown>) => {
            Object.assign(storageData, items);
          }),
        },
        onChanged: {
          addListener: vi.fn((fn) => storageListeners.add(fn)),
          removeListener: vi.fn((fn) => storageListeners.delete(fn)),
        },
      },
    };

    const fakeCtx = {
      isInvalid: false,
      onInvalidated: vi.fn((cb: () => void) => onInvalidatedCallbacks.push(cb)),
    } as unknown as ContentScriptContext;

    bootstrapPlatformContentScript(fakeCtx, { platform: 'gemini', doc: document, win: window });

    // Even immediately synchronously before loadPreferences resolves, no compaction flash occurs
    expect(document.querySelectorAll(`[${COMPACTOR_PILL_ATTR}="true"]`).length).toBe(0);
    expect(document.getElementById(COMPACTOR_STYLE_ID)).toBeNull();

    // Wait for async loadPreferences() to finish
    await Promise.resolve();
    await Promise.resolve();

    // Still 100% original Gemini DOM when disabled
    expect(document.querySelectorAll(`[${COMPACTOR_PILL_ATTR}="true"]`).length).toBe(0);
    expect(document.querySelectorAll(`.${COMPACTOR_COLLAPSED_CLASS}`).length).toBe(0);
    expect(document.getElementById(COMPACTOR_STYLE_ID)).toBeNull();

    // Live toggle ON via storage change -> immediately applies folded optimized pills
    const prevVal = storageData[PREFERENCES_STORAGE_KEY];
    const enabledVal = { ...DEFAULT_PREFERENCES, compactNativePageHistory: true };
    storageData[PREFERENCES_STORAGE_KEY] = enabledVal;
    for (const listener of storageListeners) {
      listener(
        {
          [PREFERENCES_STORAGE_KEY]: { oldValue: prevVal, newValue: enabledVal },
        },
        'local',
      );
    }

    expect(document.getElementById(COMPACTOR_STYLE_ID)).not.toBeNull();
    expect(document.querySelectorAll(`[${COMPACTOR_PILL_ATTR}="true"]`).length).toBe(3);
    expect(document.querySelectorAll(`.${COMPACTOR_COLLAPSED_CLASS}`).length).toBe(3);

    // Live toggle OFF via storage change -> immediately restores original Gemini DOM
    const disabledVal = { ...DEFAULT_PREFERENCES, compactNativePageHistory: false };
    storageData[PREFERENCES_STORAGE_KEY] = disabledVal;
    for (const listener of storageListeners) {
      listener(
        {
          [PREFERENCES_STORAGE_KEY]: { oldValue: enabledVal, newValue: disabledVal },
        },
        'local',
      );
    }

    expect(document.querySelectorAll(`[${COMPACTOR_PILL_ATTR}="true"]`).length).toBe(0);
    expect(document.querySelectorAll(`.${COMPACTOR_COLLAPSED_CLASS}`).length).toBe(0);
    expect(document.querySelectorAll(`.${COMPACTOR_OFFSCREEN_CLASS}`).length).toBe(0);
    expect(document.getElementById(COMPACTOR_STYLE_ID)).toBeNull();

    // Clean up intervals/listeners created by bootstrapPlatformContentScript
    for (const cb of onInvalidatedCallbacks) cb();
  });

  describe('UI controls across Workbench, Side Panel, and Setup Page', () => {
    it('renders and toggles compactNativePageHistory in Workbench 配置项 panel', () => {
      const updatePreferences = vi.fn(async () => undefined);
      const controller: WorkbenchController = {
        openSetupPage: vi.fn(async () => undefined),
        openActivityPage: vi.fn(async () => undefined),
        focusGeminiTab: vi.fn(async () => undefined),
        pickWorkspace: vi.fn(async () => undefined),
        selectWorkspace: vi.fn(async () => undefined),
        updatePreferences,
        startTask: vi.fn(async () => undefined),
        enqueueSteering: vi.fn(async () => undefined),
        confirmSend: vi.fn(async () => undefined),
        decideApproval: vi.fn(async () => undefined),
        pause: vi.fn(async () => undefined),
        resume: vi.fn(async () => undefined),
        stop: vi.fn(async () => undefined),
        requestCompaction: vi.fn(async () => ''),
        restoreLatestCheckpoint: vi.fn(async () => []),
      };

      const root = document.createElement('div');
      document.body.appendChild(root);
      const ui = mountWorkbenchApp(root, controller, { embedded: true });
      ui.updateState(makeDashboardState());

      root.querySelector<HTMLButtonElement>('[data-testid="wb-rtab-progress"]')!.click();
      const onBtn = root.querySelector<HTMLButtonElement>(
        '[data-testid="wb-pref-native-compact-on"]',
      )!;
      const offBtn = root.querySelector<HTMLButtonElement>(
        '[data-testid="wb-pref-native-compact-off"]',
      )!;
      expect(onBtn).not.toBeNull();
      expect(offBtn).not.toBeNull();
      expect(onBtn.classList.contains('active')).toBe(true);
      expect(offBtn.classList.contains('active')).toBe(false);

      offBtn.click();
      expect(updatePreferences).toHaveBeenCalledWith({ compactNativePageHistory: false });

      ui.updateState(
        makeDashboardState({
          preferences: {
            ...DEFAULT_PREFERENCES,
            selectedWorkspaceId: 'ws-1',
            compactNativePageHistory: false,
          },
        }),
      );
      expect(
        root
          .querySelector<HTMLButtonElement>('[data-testid="wb-pref-native-compact-off"]')!
          .classList.contains('active'),
      ).toBe(true);
      expect(root.textContent).toContain('保持 Gemini 原始页面显示效果');

      root
        .querySelector<HTMLButtonElement>('[data-testid="wb-pref-native-compact-on"]')!
        .click();
      expect(updatePreferences).toHaveBeenCalledWith({ compactNativePageHistory: true });
    });

    it('renders and toggles compactNativePageHistory in Side Panel settings drawer', () => {
      const updatePreferences = vi.fn(async () => undefined);
      const root = document.createElement('div');
      document.body.appendChild(root);
      const app = mountSidePanelApp(root, {
        checkConnection: vi.fn(async () => undefined),
        pickWorkspace: vi.fn(async () => undefined),
        selectWorkspace: vi.fn(async () => undefined),
        revokeWorkspace: vi.fn(async () => undefined),
        updatePreferences,
        startTask: vi.fn(async () => undefined),
        confirmSend: vi.fn(async () => undefined),
        sendProtocolReminder: vi.fn(async () => undefined),
        decideApproval: vi.fn(async () => undefined),
        pause: vi.fn(async () => undefined),
        resume: vi.fn(async () => undefined),
        stop: vi.fn(async () => undefined),
        exportLogs: vi.fn(async () => ''),
        clearLogs: vi.fn(async () => undefined),
      });
      app.updateState(makeDashboardState());

      root.querySelector<HTMLButtonElement>('[data-testid="btn-settings"]')!.click();
      const chk = root.querySelector<HTMLInputElement>(
        '[data-testid="toggle-compact-native-page"]',
      )!;
      expect(chk).not.toBeNull();
      expect(chk.checked).toBe(true);

      chk.click();
      expect(updatePreferences).toHaveBeenCalledWith({ compactNativePageHistory: false });
    });

    it('decouples compactNativePageHistory from largePayloadAsAttachment in Setup Page, auto-saves immediately on toggle, and syncs external changes', async () => {
      const savePreferences = vi.fn(async (patch) =>
        makeDashboardState({
          preferences: {
            ...DEFAULT_PREFERENCES,
            selectedWorkspaceId: 'ws-1',
            compactNativePageHistory: patch.compactNativePageHistory,
            largePayloadAsAttachment: patch.largePayloadAsAttachment,
          },
        }),
      );
      const root = document.createElement('div');
      document.body.appendChild(root);
      const app = mountSetupPageApp(root, {
        detectedExtensionId: 'a'.repeat(32),
        checkConnection: vi.fn(async () => makeDashboardState()),
        pickWorkspace: vi.fn(async () => makeDashboardState()),
        savePreferences,
        openGeminiWeb: vi.fn(async () => undefined),
      });
      app.updateDashboard(makeDashboardState());

      const compactChk = root.querySelector<HTMLInputElement>('[data-testid="check-compact-dom"]')!;
      const attachChk = root.querySelector<HTMLInputElement>(
        '[data-testid="check-large-payload-attachment"]',
      )!;
      expect(compactChk.checked).toBe(true);
      expect(attachChk.checked).toBe(true);

      expect(root.querySelector('[data-testid="btn-save-preferences"]')).toBeNull();
      expect(root.querySelector('[data-testid="btn-save-dock-prefs"]')).toBeNull();

      // Uncheck only native page folding -> auto-saves immediately with top-right toast
      compactChk.click();
      expect(compactChk.checked).toBe(false);
      expect(attachChk.checked).toBe(true);

      await vi.waitFor(() => {
        expect(savePreferences).toHaveBeenCalledWith(
          expect.objectContaining({
            compactNativePageHistory: false,
            largePayloadAsAttachment: true,
          }),
        );
        const toast = root.querySelector<HTMLElement>('[data-testid="setup-toast"]');
        expect(toast?.textContent).toContain('已自动保存');
        expect(toast?.classList.contains('success')).toBe(true);
      });

      // External toggle (e.g., from Side Panel or Workbench) immediately updates Setup Page checkbox
      app.syncExternalPreferences({ compactNativePageHistory: true });
      expect(
        root.querySelector<HTMLInputElement>('[data-testid="check-compact-dom"]')!.checked,
      ).toBe(true);
    });
  });
});
