// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { mountSidePanelApp, SidePanelActions } from '../entrypoints/sidepanel/ui';
import {
  ensureModelSelectionApplied,
  inspectModelPickerWithMenu,
  readModelPickerSnapshot,
  selectModelPickerOption,
} from '../src/adapter/common/model-picker';
import { BridgeDashboardState } from '../src/runtime-messages';
import { TaskCheckpoint } from '../src/storage/indexeddb';
import { mountWorkbenchModelPicker } from '../src/workbench/model-picker-ui';

function makeSidePanelActions(): SidePanelActions {
  return {
    checkConnection: vi.fn(async () => undefined),
    pickWorkspace: vi.fn(async () => undefined),
    selectWorkspace: vi.fn(async () => undefined),
    revokeWorkspace: vi.fn(async () => undefined),
    updatePreferences: vi.fn(async () => undefined),
    startTask: vi.fn(async () => undefined),
    confirmSend: vi.fn(async () => undefined),
    sendProtocolReminder: vi.fn(async () => undefined),
    decideApproval: vi.fn(async () => undefined),
    pause: vi.fn(async () => undefined),
    resume: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    exportLogs: vi.fn(async () => ''),
    clearLogs: vi.fn(async () => undefined),
  };
}

function makeCheckpoint(convKey = 'conv:active'): TaskCheckpoint {
  return {
    sessionId: 's-status-test',
    projectName: 'gemini-coding-bridge',
    os: 'windows',
    binding: {
      tabId: 1,
      documentId: 'doc-1',
      conversationKey: convKey,
      workspaceId: 'ws-1',
    },
    mode: 'agent',
    autoSend: true,
    state: 'IDLE',
    round: 1,
    maxRounds: 30,
    requestId: 'r1',
    pendingOutboundText: null,
    pendingNextRequestId: null,
    pendingNextRound: null,
    pendingApproval: null,
    activeJobId: null,
    operations: [],
    currentActivity: null,
    phaseStartedAtMs: Date.now(),
    recentSummary: '',
    modifiedFiles: [],
    testStatus: 'not_run',
    pauseReason: null,
    aiQuestion: null,
    finalSummary: null,
    logs: [],
    updatedAtMs: Date.now(),
  };
}

function makeDashboardState(
  overrides: Partial<BridgeDashboardState> = {},
): BridgeDashboardState {
  return {
    hostConnected: true,
    hostError: null,
    hostInfo: {
      hostName: 'com.geminicoding.bridge',
      hostVersion: '0.2.0',
      protocolVersion: 1,
      os: 'windows',
      arch: 'x86_64',
      maxFrameBytes: 262144,
      capabilities: ['fs', 'jobs', 'git'],
      privilegeNotice: 'Current user privileges',
    },
    workspaces: [
      {
        workspaceId: 'ws-1',
        name: 'gemini-coding-bridge',
        displayHint: 'E:\\winsegit\\gemini-coding-bridge',
        allowSendToGemini: true,
        lastUsedAtMs: Date.now(),
      },
    ],
    preferences: {
      mode: 'agent',
      autoSend: true,
      selectedWorkspaceId: 'ws-1',
      agentAllowedCommands: [],
    },
    activeTabGemini: {
      tabId: 1,
      platform: 'aistudio',
      conversationKey: 'conv:active',
      documentId: 'doc-1',
      generating: false,
      hasDraft: false,
    },
    checkpoint: null,
    ...overrides,
  };
}

describe('SidePanel session status semantic color styling', () => {
  it('assigns distinct semantic status classes for ready, bound, other-tab, and offline states', () => {
    document.body.innerHTML = '';
    const root = document.createElement('div');
    document.body.appendChild(root);
    const app = mountSidePanelApp(root, makeSidePanelActions());

    // 1. Ready (green)
    app.updateState(makeDashboardState({ checkpoint: null }));
    let statusEl = root.querySelector<HTMLElement>('[data-testid="meta-session-status"]')!;
    expect(statusEl.textContent).toBe('就绪');
    expect(statusEl.dataset.sessionStatus).toBe('ready');
    expect(statusEl.classList.contains('status-ready')).toBe(true);

    // 2. Bound to current page (blue)
    app.updateState(makeDashboardState({ checkpoint: makeCheckpoint('conv:active') }));
    statusEl = root.querySelector<HTMLElement>('[data-testid="meta-session-status"]')!;
    expect(statusEl.textContent).toBe('已绑定');
    expect(statusEl.dataset.sessionStatus).toBe('bound');
    expect(statusEl.classList.contains('status-bound')).toBe(true);

    // 3. Bound to another page (amber)
    app.updateState(makeDashboardState({ checkpoint: makeCheckpoint('conv:other') }));
    statusEl = root.querySelector<HTMLElement>('[data-testid="meta-session-status"]')!;
    expect(statusEl.textContent).toBe('已绑定 (非当前页)');
    expect(statusEl.dataset.sessionStatus).toBe('other-tab');
    expect(statusEl.classList.contains('status-other-tab')).toBe(true);

    // 4. External (non-Workbench) conversation (amber)
    app.updateState(
      makeDashboardState({
        checkpoint: null,
        activeTabGemini: {
          tabId: 1,
          platform: 'gemini',
          conversationKey: 'conv:e58cc337',
          documentId: 'doc-1',
          generating: true,
          hasDraft: false,
          boundToCurrentTab: false,
          isExternalConversation: true,
        },
      }),
    );
    statusEl = root.querySelector<HTMLElement>('[data-testid="meta-session-status"]')!;
    expect(statusEl.textContent).toBe('外部会话 (不同步)');
    expect(statusEl.dataset.sessionStatus).toBe('other-tab');
    expect(statusEl.classList.contains('status-other-tab')).toBe(true);

    // 5. Gemini / AI Studio not opened (red)
    app.updateState(makeDashboardState({ checkpoint: null, activeTabGemini: null }));
    statusEl = root.querySelector<HTMLElement>('[data-testid="meta-session-status"]')!;
    expect(statusEl.textContent).toBe('未打开 Gemini');
    expect(statusEl.dataset.sessionStatus).toBe('offline');
    expect(statusEl.classList.contains('status-offline')).toBe(true);

    const css = readFileSync(resolve(__dirname, '../entrypoints/sidepanel/style.css'), 'utf8');
    expect(css).toContain('.gcb-session-status.status-ready');
    expect(css).toContain('.gcb-session-status.status-bound');
    expect(css).toContain('.gcb-session-status.status-other-tab');
    expect(css).toContain('.gcb-session-status.status-offline');

    root.remove();
  });

  it('shows an Open button at the end of task controls only when viewing the panel from another browser tab', () => {
    document.body.innerHTML = '';
    const root = document.createElement('div');
    document.body.appendChild(root);
    const openTaskTab = vi.fn(async () => undefined);
    const actions: SidePanelActions = {
      ...makeSidePanelActions(),
      openTaskTab,
    };
    const app = mountSidePanelApp(root, actions);

    const pausedCp: TaskCheckpoint = {
      ...makeCheckpoint('conv:active'),
      platform: 'gemini',
      binding: {
        tabId: 12,
        documentId: 'doc-12',
        conversationKey: 'conv:active',
        workspaceId: 'ws-1',
      },
      state: 'PAUSED',
      round: 10,
      timeoutPaused: true,
    };

    // 1. On another browser tab (e.g. GitHub tab 99) -> show Open button as the last control
    app.updateState(
      makeDashboardState({
        browserActiveTabId: 99,
        activeTabGemini: {
          tabId: 12,
          platform: 'gemini',
          conversationKey: 'conv:active',
          documentId: 'doc-12',
          generating: false,
          hasDraft: false,
        },
        checkpoint: pausedCp,
      }),
    );
    const openBtn = root.querySelector<HTMLButtonElement>('[data-testid="btn-open-task-tab"]');
    expect(openBtn).not.toBeNull();
    expect(openBtn!.textContent).toBe('打开 ↗');
    const controlsParent = openBtn!.parentElement!;
    const buttons = Array.from(controlsParent.querySelectorAll('button'));
    expect(buttons[buttons.length - 1]).toBe(openBtn);
    expect(buttons[buttons.length - 2]?.dataset.testid).toBe('btn-toggle-details');

    openBtn!.click();
    expect(openTaskTab).toHaveBeenCalledTimes(1);
    expect(openTaskTab).toHaveBeenCalledWith(12, 'gemini');

    // 2. When already on the task tab (tab 12) -> hide Open button
    app.updateState(
      makeDashboardState({
        browserActiveTabId: 12,
        activeTabGemini: {
          tabId: 12,
          platform: 'gemini',
          conversationKey: 'conv:active',
          documentId: 'doc-12',
          generating: false,
          hasDraft: false,
        },
        checkpoint: pausedCp,
      }),
    );
    expect(root.querySelector('[data-testid="btn-open-task-tab"]')).toBeNull();

    // 3. When no active task (IDLE) even on another tab -> hide Open button
    app.updateState(
      makeDashboardState({
        browserActiveTabId: 99,
        checkpoint: { ...pausedCp, state: 'IDLE' },
      }),
    );
    expect(root.querySelector('[data-testid="btn-open-task-tab"]')).toBeNull();

    root.remove();
  });
});

describe('AI Studio Run settings model detection and read-only Workbench display', () => {
  function mountAIStudioRunSettingsDom(opts?: { thinkingLevel?: string | null; hidden?: boolean }) {
    document.body.innerHTML = '';
    const panel = document.createElement('ms-right-side-panel');
    if (opts?.hidden) {
      panel.style.display = 'none';
    }
    const header = document.createElement('header');
    header.textContent = 'Run settings';
    panel.appendChild(header);

    const modelCard = document.createElement('button');
    modelCard.type = 'button';
    modelCard.className = 'model-selector-card';
    const titleDiv = document.createElement('div');
    titleDiv.className = 'title';
    titleDiv.textContent = 'Gemini 4 Neon';
    const slugDiv = document.createElement('div');
    slugDiv.className = 'subtitle';
    slugDiv.textContent = 'gemini-4-neon';
    const descDiv = document.createElement('div');
    descDiv.className = 'desc';
    descDiv.textContent =
      'Frontier-level intelligence with fast end-to-end task completion across complex software engineering, analytical, and science workflows.';
    modelCard.append(titleDiv, slugDiv, descDiv);
    panel.appendChild(modelCard);

    const sysCard = document.createElement('div');
    sysCard.innerHTML = '<div>System instructions</div><div>Optional tone and style instructions</div>';
    panel.appendChild(sysCard);

    if (opts?.thinkingLevel !== null) {
      const thinkingGroup = document.createElement('div');
      thinkingGroup.className = 'setting-group';
      const label = document.createElement('div');
      label.textContent = 'Thinking level';
      const matSelect = document.createElement('mat-select');
      matSelect.setAttribute('role', 'combobox');
      const valSpan = document.createElement('span');
      valSpan.className = 'mat-mdc-select-min-line';
      valSpan.textContent = opts?.thinkingLevel ?? 'High';
      matSelect.appendChild(valSpan);
      thinkingGroup.append(label, matSelect);
      panel.appendChild(thinkingGroup);
    }

    document.body.appendChild(panel);
    return { panel, modelCard };
  }

  it('extracts model name, modelId, and Thinking level from AI Studio Run settings panel and forbids mutations', async () => {
    const { modelCard } = mountAIStudioRunSettingsDom({ thinkingLevel: 'High' });
    const clickSpy = vi.fn();
    modelCard.addEventListener('click', clickSpy);

    const snap = readModelPickerSnapshot(document, 'aistudio');
    expect(snap).toEqual({
      currentLabel: 'Gemini 4 Neon High',
      modelId: 'gemini-4-neon',
      options: [],
      readOnly: true,
    });

    const inspected = await inspectModelPickerWithMenu(document, 'aistudio');
    expect(inspected).toEqual(snap);

    const selected = await selectModelPickerOption(document, 'aistudio', 'Gemini 2.5 Pro');
    expect(selected).toEqual({ ...snap, applied: false });

    const applied = await ensureModelSelectionApplied(document, 'aistudio', {
      currentLabel: 'Hydrogen High',
      primaryLabel: 'Hydrogen',
      submenuParent: 'Thinking level',
      submenuLabel: 'High',
    });
    expect(applied).toEqual({ ...snap, applied: false });
    expect(clickSpy).not.toHaveBeenCalled();
  });

  it('falls back to model name alone when Thinking level is absent and still detects hidden Run settings panel', () => {
    mountAIStudioRunSettingsDom({ thinkingLevel: null, hidden: true });
    const snap = readModelPickerSnapshot(document, 'aistudio');
    expect(snap).toEqual({
      currentLabel: 'Gemini 4 Neon',
      modelId: 'gemini-4-neon',
      options: [],
      readOnly: true,
    });
  });

  it('renders Workbench model button in read-only mode on AI Studio without menu popup or Gemini cache bleed', async () => {
    document.body.innerHTML = '';
    const root = document.createElement('div');
    const compRight = document.createElement('div');
    compRight.className = 'wb-composer-right';
    root.appendChild(compRight);
    document.body.appendChild(root);

    const fetchModelPicker = vi.fn(async () => ({
      currentLabel: 'Gemini 4 Neon High',
      modelId: 'gemini-4-neon',
      options: [],
      readOnly: true,
    }));
    const selectModel = vi.fn(async () => null);
    const applyModelSelection = vi.fn(async () => null);
    const onSelectionChanged = vi.fn();

    // Start on Gemini with a cached selection, then switch to AI Studio read-only mode
    const picker = mountWorkbenchModelPicker(
      root,
      { fetchModelPicker, selectModel, applyModelSelection, onSelectionChanged },
      document,
      {
        initialSelection: {
          currentLabel: 'Hydrogen High',
          primaryLabel: 'Hydrogen',
          submenuParent: 'Thinking level',
          submenuLabel: 'High',
        },
      },
    );

    const btn = root.querySelector<HTMLButtonElement>('[data-testid="wb-composer-model-btn"]')!;
    expect(btn.textContent).toContain('Hydrogen');
    expect(btn.classList.contains('is-readonly')).toBe(false);

    // Switch to AI Studio: must clear Gemini selection and fetch panel snapshot without opening menus
    picker.setPersistedContext({
      readOnly: true,
      selection: null,
      options: [],
      restoreOnNextSync: false,
    });
    expect(btn.classList.contains('is-readonly')).toBe(true);
    expect(btn.dataset.readonly).toBe('true');
    expect(btn.getAttribute('aria-disabled')).toBe('true');
    expect(btn.textContent).not.toContain('Hydrogen');
    expect(btn.classList.contains('has-pending-model')).toBe(false);

    picker.refreshNow({ restoreSaved: true });
    await vi.waitFor(() => {
      expect(fetchModelPicker).toHaveBeenCalledWith(false);
      expect(btn.querySelector('.wb-composer-model-name')?.textContent).toBe('Gemini 4 Neon');
      expect(btn.querySelector('.wb-composer-model-level')?.textContent).toBe('High');
    });
    expect(btn.title).toContain('gemini-4-neon');
    expect(btn.title).toContain('暂不支持');

    // Clicking the read-only button must not open any popover or invoke selection APIs
    btn.click();
    expect(document.querySelector('[data-testid="wb-composer-model-popover"]')).toBeNull();
    expect(fetchModelPicker).toHaveBeenCalledTimes(1);
    expect(selectModel).not.toHaveBeenCalled();
    expect(applyModelSelection).not.toHaveBeenCalled();
    expect(onSelectionChanged).not.toHaveBeenCalled();

    picker.dispose();
    root.remove();
  });
});
