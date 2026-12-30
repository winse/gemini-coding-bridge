import { describe, expect, it, vi } from 'vitest';
import { mountWorkbenchApp } from '../entrypoints/workbench/ui';
import {
  archiveAllChatsInProject,
  assignProjectSection,
  createLeftSidebarStore,
  createSidebarSessionTooltipController,
  hydrateLeftSidebarStore,
  isClickOutsideSidebarMenu,
  migrateProjectUiKey,
  renderLeftSidebarPane,
  reorderProjectKeys,
  reorderSessionKeys,
  serializeLeftSidebarPersistedFields,
  syncLeftSidebarFromStorageChange,
} from '../src/workbench/sidebar';

describe('Extracted Left Sidebar Project & Session Tree Module', () => {
  it('creates, serializes, hydrates, and cross-tab syncs LeftSidebarStore state', () => {
    const store = createLeftSidebarStore({
      collapsedProjects: ['proj:alpha'],
      pinnedProjects: ['proj:beta'],
      customTitles: { 'gemini:conv:1': '自定义标题 A' },
      sidebarOrganize: 'project',
      sidebarSort: 'recent',
    });

    expect(store.collapsedProjects.has('proj:alpha')).toBe(true);
    expect(store.pinnedProjects.has('proj:beta')).toBe(true);
    expect(store.customTitles['gemini:conv:1']).toBe('自定义标题 A');

    hydrateLeftSidebarStore(store, {
      sidebarOrganize: 'connection',
      sidebarSort: 'manual',
      projectSections: ['核心仓库'],
      projectSectionMap: { 'proj:beta': '核心仓库' },
    });

    const serialized = serializeLeftSidebarPersistedFields(store);
    expect(serialized.sidebarOrganize).toBe('connection');
    expect(serialized.sidebarSort).toBe('manual');
    expect(serialized.projectSections).toEqual(['核心仓库']);
    expect(serialized.projectSectionMap).toEqual({ 'proj:beta': '核心仓库' });

    const syncRes = syncLeftSidebarFromStorageChange(store, {
      customTitles: { 'gemini:conv:1': '跨标签更新标题' },
      archivedSessions: ['gemini:conv:2'],
    });
    expect(syncRes.changed).toBe(true);
    expect(store.customTitles['gemini:conv:1']).toBe('跨标签更新标题');
    expect(store.archivedSessions.has('gemini:conv:2')).toBe(true);

    const noOpRes = syncLeftSidebarFromStorageChange(store, {
      customTitles: { 'gemini:conv:1': '跨标签更新标题' },
      archivedSessions: ['gemini:conv:2'],
    });
    expect(noOpRes.changed).toBe(false);
  });

  it('supports key migration, manual reordering, custom section assignment, and bulk project archiving', () => {
    const store = createLeftSidebarStore({
      pinnedProjects: ['proj:old'],
      collapsedProjects: ['proj:old'],
      projectSectionMap: { 'proj:old': 'Backend' },
      projectOrder: ['proj:old', 'proj:other'],
    });
    const root = document.createElement('div');
    const persistUiState = vi.fn();
    const render = vi.fn();
    const toasts: string[] = [];
    const updateProject = vi.fn(async () => undefined);

    const deps = {
      root,
      controller: {
        pickWorkspace: vi.fn(async () => undefined),
        selectWorkspace: vi.fn(async () => undefined),
        updateProject,
      },
      getState: () => null,
      getLatestIsActiveRun: () => false,
      persistUiState,
      render,
      showToast: (m: string) => toasts.push(m),
      closeOtherPopovers: vi.fn(),
    };

    migrateProjectUiKey(store, deps, 'proj:old', 'proj:renamed');
    expect(store.pinnedProjects.has('proj:renamed')).toBe(true);
    expect(store.collapsedProjects.has('proj:renamed')).toBe(true);
    expect(store.projectSectionMap['proj:renamed']).toBe('Backend');
    expect(store.projectOrder).toEqual(['proj:renamed', 'proj:other']);

    const fakeGroupA = {
      kind: 'project' as const,
      projectKey: 'proj:renamed',
      projectId: 'p-1',
      name: 'Renamed',
      workspaceId: 'ws-1',
      displayHint: 'E:\\repo',
      folders: [{ workspaceId: 'ws-1', name: 'Renamed', isPrimary: true }],
      isAuthorized: true,
      isSelectedWorkspace: true,
      isPinned: true,
      isCollapsed: false,
      section: 'Backend',
      items: [],
      visibleItems: [],
      hiddenCount: 0,
      localSessionCount: 2,
      latestUpdatedAtMs: 2000,
    };
    const fakeGroupB = { ...fakeGroupA, projectKey: 'proj:other', name: 'Other' };
    store.latestSidebarProjects.set('proj:renamed', fakeGroupA);
    store.latestSidebarProjects.set('proj:other', fakeGroupB);

    reorderProjectKeys(store, deps, 'proj:other', 'proj:renamed');
    expect(store.projectOrder).toEqual(['proj:other', 'proj:renamed']);

    reorderSessionKeys(store, deps, 's2', 's1', ['s1', 's2', 's3']);
    expect(store.sessionOrder).toEqual(['s2', 's1', 's3']);

    assignProjectSection(store, deps, fakeGroupA, 'Infra');
    expect(store.projectSectionMap['proj:renamed']).toBe('Infra');
    expect(updateProject).toHaveBeenCalledTimes(1);

    store.latestSidebarSessionItems.set('gemini:conv:idle', {
      compositeKey: 'gemini:conv:idle',
      conversationKey: 'conv:idle',
      platform: 'gemini',
      title: '已完成会话',
      projectKey: 'proj:renamed',
      projectName: 'Renamed',
      updatedAtMs: 1000,
      relativeTime: '1m',
      isActive: false,
      isRunning: false,
      isPinned: false,
      isUnread: false,
      isArchived: false,
      hasLocalCheckpoint: true,
      hasNativeEntry: false,
      hasPendingApproval: false,
      hasPendingFileLock: false,
      hasPendingOutbound: false,
      isAutoSending: false,
      needsAttention: false,
    });
    store.latestSidebarSessionItems.set('gemini:conv:running', {
      ...store.latestSidebarSessionItems.get('gemini:conv:idle')!,
      compositeKey: 'gemini:conv:running',
      conversationKey: 'conv:running',
      isRunning: true,
    });

    archiveAllChatsInProject(store, deps, fakeGroupA);
    expect(store.archivedSessions.has('gemini:conv:idle')).toBe(true);
    expect(store.archivedSessions.has('gemini:conv:running')).toBe(false);
  });

  it('shows and hides floating session hover tooltips cleanly and detects outside clicks', () => {
    const store = createLeftSidebarStore({});
    store.latestSidebarSessionItems.set('gemini:conv:tip', {
      compositeKey: 'gemini:conv:tip',
      conversationKey: 'conv:tip',
      platform: 'gemini',
      title: '重构左侧项目树',
      projectKey: 'proj:gcb',
      projectName: 'gemini-coding-bridge',
      updatedAtMs: 1_700_000_000_000,
      relativeTime: '2m',
      isActive: true,
      isRunning: false,
      isPinned: false,
      isUnread: false,
      isArchived: false,
      hasLocalCheckpoint: true,
      hasNativeEntry: true,
      hasPendingApproval: false,
      hasPendingFileLock: false,
      hasPendingOutbound: false,
      isAutoSending: false,
      needsAttention: false,
    });

    const tooltip = createSidebarSessionTooltipController(store);
    const row = document.createElement('div');
    row.dataset.sessionKey = 'gemini:conv:tip';
    document.body.appendChild(row);
    try {
      tooltip.show(row);
      expect(tooltip.isActive()).toBe(true);
      const tipEl = document.body.querySelector<HTMLElement>(
        '[data-testid="wb-sidebar-session-tooltip"]',
      );
      expect(tipEl).not.toBeNull();
      expect(tipEl?.textContent).toContain('重构左侧项目树');
      expect(tipEl?.textContent).toContain('gemini-coding-bridge');

      tooltip.hide(true);
      expect(tooltip.isActive()).toBe(false);
      expect(
        document.body.querySelector('[data-testid="wb-sidebar-session-tooltip"]'),
      ).toBeNull();
    } finally {
      row.remove();
    }

    const outsideDiv = document.createElement('div');
    expect(isClickOutsideSidebarMenu(store, outsideDiv)).toBe(true);
  });

  it('renders LeftSidebarPane directly and integrates seamlessly inside mountWorkbenchApp', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    try {
      const selectWorkspace = vi.fn(async () => undefined);
      const switchConversation = vi.fn(async () => undefined);
      const resetSession = vi.fn(async () => undefined);

      const ui = mountWorkbenchApp(root, {
        openSetupPage: vi.fn(async () => undefined),
        openActivityPage: vi.fn(async () => undefined),
        focusGeminiTab: vi.fn(async () => undefined),
        pickWorkspace: vi.fn(async () => undefined),
        selectWorkspace,
        resetSession,
        switchConversation,
        updatePreferences: vi.fn(async () => undefined),
        startTask: vi.fn(async () => undefined),
        enqueueSteering: vi.fn(async () => undefined),
        confirmSend: vi.fn(async () => undefined),
        decideApproval: vi.fn(async () => undefined),
        pause: vi.fn(async () => undefined),
        resume: vi.fn(async () => undefined),
        stop: vi.fn(async () => undefined),
        requestCompaction: vi.fn(async () => ''),
        restoreLatestCheckpoint: vi.fn(async () => []),
      });

      ui.updateState({
        hostConnected: true,
        hostError: null,
        hostInfo: null,
        account: {
          accountKey: 'acct_demo',
          label: 'winse@example.com',
          email: 'winse@example.com',
          source: 'dom',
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
          conversationKey: 'conv:active',
          documentId: 'doc-1',
          generating: false,
          hasDraft: false,
          platform: 'gemini',
        },
        recentSessions: [
          {
            sessionId: 's-1',
            projectName: 'gemini-coding-bridge',
            workspaceId: 'ws-1',
            conversationKey: 'conv:active',
            platform: 'gemini',
            state: 'IDLE',
            round: 2,
            title: '当前激活会话',
            summary: '',
            updatedAtMs: Date.now(),
          },
          {
            sessionId: 's-2',
            projectName: 'gemini-coding-bridge',
            workspaceId: 'ws-1',
            conversationKey: 'conv:recent',
            platform: 'gemini',
            state: 'COMPLETED',
            round: 4,
            title: '历史重构会话',
            summary: '',
            updatedAtMs: Date.now() - 10_000,
          },
        ],
        checkpoint: null,
      });

      expect(root.querySelector('[data-testid="wb-host-status"]')?.textContent).toContain(
        'Rust Host 已连接',
      );
      // Account email badge is hidden by default for privacy unless explicitly enabled.
      expect(root.querySelector('[data-testid="wb-account-db-badge"]')).toBeNull();

      ui.updateState({
        hostConnected: true,
        hostError: null,
        hostInfo: null,
        account: {
          accountKey: 'acct_demo',
          label: 'winse@example.com',
          email: 'winse@example.com',
          source: 'dom',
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
          showSidebarAccountEmail: true,
          selectedWorkspaceId: 'ws-1',
          agentAllowedCommands: [],
        },
        activeTabGemini: {
          tabId: 1,
          conversationKey: 'conv:active',
          documentId: 'doc-1',
          generating: false,
          hasDraft: false,
          platform: 'gemini',
        },
        recentSessions: [
          {
            sessionId: 's-1',
            projectName: 'gemini-coding-bridge',
            workspaceId: 'ws-1',
            conversationKey: 'conv:active',
            platform: 'gemini',
            state: 'IDLE',
            round: 2,
            title: '当前激活会话',
            summary: '',
            updatedAtMs: Date.now(),
          },
          {
            sessionId: 's-2',
            projectName: 'gemini-coding-bridge',
            workspaceId: 'ws-1',
            conversationKey: 'conv:recent',
            platform: 'gemini',
            state: 'COMPLETED',
            round: 4,
            title: '历史重构会话',
            summary: '',
            updatedAtMs: Date.now() - 10_000,
          },
        ],
        checkpoint: null,
      });
      expect(root.querySelector('[data-testid="wb-account-db-badge"]')?.textContent).toContain(
        'winse@example.com',
      );
      expect(root.querySelector('[data-testid="wb-active-session-item"]')?.textContent).toContain(
        '当前激活会话',
      );

      const filterBtn = root.querySelector<HTMLButtonElement>(
        '[data-testid="wb-sidebar-filter-btn"]',
      );
      expect(filterBtn).not.toBeNull();
      filterBtn!.click();
      const orgTrigger = document.body.querySelector<HTMLButtonElement>(
        '[data-testid="wb-sidebar-menu-organize"]',
      );
      expect(orgTrigger).not.toBeNull();
      orgTrigger!.click();
      const flatOpt = document.body.querySelector<HTMLButtonElement>(
        '[data-testid="wb-sidebar-org-list"]',
      );
      expect(flatOpt).not.toBeNull();
      flatOpt!.click();
      expect(root.querySelector('[data-testid="wb-sidebar-flat-list"]')).not.toBeNull();

      root.querySelector<HTMLButtonElement>('[data-testid="wb-recent-session-item"]')!.click();
      expect(switchConversation).toHaveBeenCalledTimes(1);

      const standalonePane = document.createElement('aside');
      const store = createLeftSidebarStore({});
      const res = renderLeftSidebarPane({
        leftPane: standalonePane,
        store,
        deps: {
          root: standalonePane,
          controller: {
            pickWorkspace: vi.fn(async () => undefined),
            selectWorkspace: vi.fn(async () => undefined),
          },
          getState: () => null,
          getLatestIsActiveRun: () => false,
          persistUiState: vi.fn(),
          render: vi.fn(),
          showToast: vi.fn(),
          closeOtherPopovers: vi.fn(),
        },
        state: null,
        checkpoint: null,
        subagents: [],
        isLeftOverlayActive: false,
        leftEffectivelyOpen: true,
        layoutFreshlyMounted: true,
        isActiveRun: false,
        rightTab: 'diff',
        selectedSubagentId: null,
        isLeftOverlayOpen: () => false,
        onDismissLeftOverlay: vi.fn(),
        onClearSelectedSubagent: vi.fn(),
        onSelectSubagentInFleet: vi.fn(),
        createToggleLeftBtn: () => document.createElement('button'),
      });
      expect(res.shouldRebuildLeftPane).toBe(true);
      expect(standalonePane.querySelector('.wb-brand-title')?.textContent).toBe(
        'Gemini Coding Bridge',
      );
    } finally {
      root.remove();
    }
  });
});
