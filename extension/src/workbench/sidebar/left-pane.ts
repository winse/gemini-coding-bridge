import { getPlatformDescriptor } from '../../platform/registry';
import { BridgeDashboardState } from '../../runtime-messages';
import { resolveTaskStatusVisual } from '../../sidepanel/feedback-model';
import { SubagentSummaryRecord, TaskCheckpoint } from '../../storage/indexeddb';
import { createWorkbenchIcon } from '../icons';
import { inspectRuntimeVersions, openRuntimeVersions } from '../runtime-versions';
import { el, formatSubagentStatus } from '../inspector/dom-helpers';
import {
  buildSidebarTreeModel,
  DEFAULT_VISIBLE_SESSIONS_PER_PROJECT,
  SidebarProjectGroup,
  SidebarSessionItem,
} from '../sidebar-model';
import { WorkbenchRightTab } from '../workbench-state';
import {
  closeSidebarMenu,
  commitInlineSessionRename,
  createNewSessionForProject,
  openCreateProjectDialog,
  reorderProjectKeys,
  reorderSessionKeys,
  toggleArchiveSession,
} from './actions';
import { renderSidebarMenuPopover } from './menus';
import { LeftSidebarActionDeps, LeftSidebarStore } from './types';

export interface LeftSidebarPaneRenderParams {
  leftPane: HTMLElement;
  store: LeftSidebarStore;
  deps: LeftSidebarActionDeps;
  state: BridgeDashboardState | null;
  checkpoint: TaskCheckpoint | null;
  subagents: SubagentSummaryRecord[];
  isLeftOverlayActive: boolean;
  leftEffectivelyOpen: boolean;
  layoutFreshlyMounted: boolean;
  isActiveRun: boolean;
  rightTab: WorkbenchRightTab;
  selectedSubagentId: string | null;
  isLeftOverlayOpen: () => boolean;
  onDismissLeftOverlay: () => void;
  onClearSelectedSubagent: () => void;
  onSelectSubagentInFleet: (subagentId: string) => void;
  createToggleLeftBtn: () => HTMLButtonElement;
}

export interface LeftSidebarPaneRenderResult {
  rebuiltSessList: HTMLElement | null;
  prevSessScrollTop: number;
  prevSessScrollLeft: number;
  shouldRebuildLeftPane: boolean;
}

export function renderLeftSidebarPane(
  params: LeftSidebarPaneRenderParams,
): LeftSidebarPaneRenderResult {
  const {
    leftPane,
    store,
    deps,
    state,
    checkpoint: cp,
    subagents,
    isLeftOverlayActive,
    leftEffectivelyOpen,
    layoutFreshlyMounted,
    isActiveRun,
    rightTab,
    selectedSubagentId,
  } = params;

  if (isLeftOverlayActive) {
    leftPane.dataset.overlay = 'true';
    leftPane.setAttribute('aria-label', '左侧导航栏（浮层）');
  } else {
    delete leftPane.dataset.overlay;
    leftPane.removeAttribute('aria-label');
  }

  const workspaces = state?.workspaces ?? [];
  const selectedWsId =
    state?.preferences.selectedWorkspaceId ?? workspaces[0]?.workspaceId ?? null;
  const selectedProjId = state?.preferences.selectedProjectId ?? null;
  const sidebarTree = buildSidebarTreeModel({
    workspaces,
    projects: state?.projects,
    selectedWorkspaceId: selectedWsId,
    selectedProjectId: selectedProjId,
    checkpoint: cp,
    recentSessions: state?.recentSessions ?? [],
    activeTasks: state?.activeTasks ?? [],
    activeTabId: state?.activeTabGemini?.tabId ?? cp?.binding.tabId ?? null,
    nativeConversations: state?.sidebarConversations ?? [],
    activeTabPlatform: state?.activeTabGemini?.platform,
    activeTabConversationKey: state?.activeTabGemini?.conversationKey ?? null,
    activeTabTitle: state?.activeTabGemini?.conversationTitle ?? null,
    pinnedProjects: store.pinnedProjects,
    collapsedProjects: store.collapsedProjects,
    expandedMoreProjects: store.expandedMoreProjects,
    pinnedOverrides: store.pinnedOverrides,
    unreadOverrides: store.unreadOverrides,
    archivedSessions: store.archivedSessions,
    customTitles: store.customTitles,
    showArchivedSessions: store.showArchivedSessions,
    organizeMode: store.sidebarOrganize,
    sortMode: store.sidebarSort,
    projectOrder: store.projectOrder,
    sessionOrder: store.sessionOrder,
    projectSectionMap: store.projectSectionMap,
    maxVisiblePerProject: DEFAULT_VISIBLE_SESSIONS_PER_PROJECT,
  });

  store.latestSidebarSessionItems = new Map<string, SidebarSessionItem>();
  for (const it of sidebarTree.pinnedItems) {
    store.latestSidebarSessionItems.set(it.compositeKey, it);
  }
  for (const grp of sidebarTree.projects) {
    for (const it of grp.items) {
      store.latestSidebarSessionItems.set(it.compositeKey, it);
    }
  }
  store.latestSidebarProjects = new Map(sidebarTree.projects.map((g) => [g.projectKey, g]));
  store.latestArchivedCount = sidebarTree.archivedCount;

  let leftPaneSignature: string | null = null;
  try {
    leftPaneSignature = JSON.stringify(
      {
        leftEffectivelyOpen,
        isActiveRun,
        hasResetSession: Boolean(deps.controller.resetSession),
        sidebarTree,
        subagents: subagents.map((s) => [s.subagentId, s.status]),
        activeFleetSubagentId: rightTab === 'fleet' ? selectedSubagentId : null,
        renamingSessionKey: store.renamingSessionKey,
        sidebarSort: store.sidebarSort,
        showArchivedSessions: store.showArchivedSessions,
        expandedMoreProjects: Array.from(store.expandedMoreProjects).sort(),
        hostConnected: Boolean(state?.hostConnected),
        hostError: state?.hostError ?? null,
        hostVersion: state?.hostInfo?.hostVersion ?? null,
        showSidebarAccountEmail: state?.preferences.showSidebarAccountEmail === true,
        accountKey: state?.account?.accountKey ?? null,
        accountEmail: state?.account?.email ?? null,
        accountLabel: state?.account?.label ?? null,
      },
      (key, val) => (key === 'updatedAtMs' || key === 'latestUpdatedAtMs' ? undefined : val),
    );
  } catch {
    leftPaneSignature = null;
  }

  const activeRenameInput =
    store.renamingSessionKey !== null
      ? leftPane.querySelector<HTMLInputElement>('[data-testid="wb-sidebar-rename-input"]')
      : null;
  const preserveActiveRenameInput = Boolean(
    !layoutFreshlyMounted &&
      leftEffectivelyOpen &&
      activeRenameInput &&
      activeRenameInput.dataset.sessionKey === store.renamingSessionKey,
  );
  const shouldRebuildLeftPane =
    !preserveActiveRenameInput &&
    (layoutFreshlyMounted ||
      leftPaneSignature === null ||
      leftPaneSignature !== store.lastLeftPaneSignature);

  let rebuiltSessList: HTMLElement | null = null;
  let prevSessScrollTop = 0;
  let prevSessScrollLeft = 0;

  if (!shouldRebuildLeftPane) {
    return { rebuiltSessList, prevSessScrollTop, prevSessScrollLeft, shouldRebuildLeftPane };
  }

  const prevDirectChildren = Array.from(leftPane.children).filter(
    (node): node is HTMLElement => node instanceof HTMLElement,
  );
  const prevBrandBar =
    prevDirectChildren.find((node) => node.classList.contains('wb-brand-bar')) ?? null;
  const prevSessList =
    prevDirectChildren.find((node) => node.classList.contains('wb-session-list')) ??
    leftPane.querySelector<HTMLElement>('.wb-session-list');
  const prevLeftFooter =
    prevDirectChildren.find((node) => node.classList.contains('wb-left-footer')) ?? null;
  prevSessScrollTop = prevSessList ? prevSessList.scrollTop : 0;
  prevSessScrollLeft = prevSessList ? prevSessList.scrollLeft : 0;
  const manifestVersion =
    typeof chrome !== 'undefined' && typeof chrome.runtime?.getManifest === 'function'
      ? chrome.runtime.getManifest()?.version
      : undefined;
  const hostVersion = state?.hostInfo?.hostVersion;
  const appVersionLabel = `v${manifestVersion ?? hostVersion ?? '0.3.61'}`;
  const versionMismatch = Boolean(manifestVersion && hostVersion && manifestVersion !== hostVersion);
  const brandBar = el('div', 'wb-brand-bar');
  const brandVersionPill = el('button', 'wb-pill clickable', appVersionLabel);
  brandVersionPill.type = 'button';
  brandVersionPill.dataset.testid = 'wb-check-versions';
  brandVersionPill.title = versionMismatch
    ? `扩展 v${manifestVersion} 与 Host v${hostVersion} 版本不一致，点击核对运行版本`
    : '核对工作台、扩展后台、当前页与 Host 的运行版本';
  brandVersionPill.addEventListener('click', () => {
    openRuntimeVersions(() => inspectRuntimeVersions(state?.activeTabGemini?.tabId));
  });
  brandBar.append(
    el('span', 'wb-brand-title', 'Gemini Coding Bridge'),
    brandVersionPill,
  );
  if (leftEffectivelyOpen) {
    brandBar.appendChild(params.createToggleLeftBtn());
  }

  const makeFilterIconBtn = (): HTMLButtonElement => {
    const btn = el(
      'button',
      `wb-sidebar-hdr-btn ${store.showArchivedSessions || store.sidebarOrganize !== 'project' || store.sidebarSort !== 'recent' ? 'is-filtered' : ''} ${store.openSidebarMenu?.kind === 'filter' ? 'active' : ''}`.trim(),
    ) as HTMLButtonElement;
    btn.type = 'button';
    btn.dataset.testid = 'wb-sidebar-filter-btn';
    btn.title = '排序与筛选会话';
    btn.setAttribute('aria-label', '排序与筛选会话');
    btn.setAttribute('aria-haspopup', 'menu');
    btn.setAttribute('aria-expanded', String(store.openSidebarMenu?.kind === 'filter'));
    btn.appendChild(createWorkbenchIcon('sliders', 'wb-svg-icon'));
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (store.openSidebarMenu?.kind === 'filter' && store.sidebarMenuPopoverEl) {
        closeSidebarMenu(store, deps.root);
      } else {
        deps.closeOtherPopovers();
        store.openSidebarMenu = { kind: 'filter' };
        renderSidebarMenuPopover(store, deps, btn);
      }
    });
    return btn;
  };

  const renderSidebarSessionRow = (
    item: SidebarSessionItem,
    opts: { indented?: boolean; inPinnedSection?: boolean; scopeKeys?: string[] } = {},
  ): HTMLElement => {
    const isMenuOpen =
      store.openSidebarMenu?.kind === 'session' &&
      store.openSidebarMenu.compositeKey === item.compositeKey;
    const isRenaming = store.renamingSessionKey === item.compositeKey;
    const isManualDraggable = store.sidebarSort === 'manual' && !isRenaming;

    const row = el(
      'div',
      `wb-sidebar-item ${opts.indented ? 'is-indented' : ''} ${item.isActive ? 'active' : ''} ${item.isUnread ? 'is-unread' : ''} ${item.isArchived ? 'is-archived' : ''} ${isMenuOpen ? 'menu-open' : ''} ${isManualDraggable ? 'is-draggable' : ''}`.trim(),
    );
    row.dataset.sessionKey = item.compositeKey;
    if (isManualDraggable) {
      row.draggable = true;
      row.addEventListener('dragstart', (e) => {
        store.draggedSessionKey = item.compositeKey;
        store.draggedProjectKey = null;
        row.classList.add('is-dragging');
        try {
          e.dataTransfer?.setData('text/plain', item.compositeKey);
          if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
        } catch {
          // ignore in jsdom
        }
      });
      row.addEventListener('dragover', (e) => {
        if (!store.draggedSessionKey || store.draggedSessionKey === item.compositeKey) return;
        e.preventDefault();
        row.classList.add('is-drag-over');
      });
      row.addEventListener('dragleave', () => {
        row.classList.remove('is-drag-over');
      });
      row.addEventListener('drop', (e) => {
        row.classList.remove('is-drag-over');
        if (!store.draggedSessionKey || store.draggedSessionKey === item.compositeKey) return;
        e.preventDefault();
        const src = store.draggedSessionKey;
        store.draggedSessionKey = null;
        reorderSessionKeys(
          store,
          deps,
          src,
          item.compositeKey,
          opts.scopeKeys ?? [src, item.compositeKey],
        );
      });
      row.addEventListener('dragend', () => {
        store.draggedSessionKey = null;
        row.classList.remove('is-dragging', 'is-drag-over');
      });
    }

    if (isRenaming) {
      const input = el('input', 'wb-sidebar-rename-input') as HTMLInputElement;
      input.type = 'text';
      input.dataset.testid = 'wb-sidebar-rename-input';
      input.dataset.sessionKey = item.compositeKey;
      input.value = store.renamingSessionDraft;
      input.setAttribute('aria-label', '重命名会话');
      let finished = false;
      let imeComposing = false;
      const finishCommit = () => {
        if (finished) return;
        finished = true;
        store.renamingSessionDraft = input.value;
        commitInlineSessionRename(store, deps, item);
      };
      const finishCancel = () => {
        if (finished) return;
        finished = true;
        store.renamingSessionKey = null;
        store.renamingSessionDraft = '';
        deps.render();
      };
      input.addEventListener('compositionstart', () => {
        imeComposing = true;
      });
      input.addEventListener('compositionend', () => {
        imeComposing = false;
        store.renamingSessionDraft = input.value;
      });
      input.addEventListener('input', () => {
        store.renamingSessionDraft = input.value;
      });
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.isComposing && !imeComposing && e.keyCode !== 229) {
          e.preventDefault();
          finishCommit();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          finishCancel();
        }
      });
      input.addEventListener('blur', finishCommit);
      row.appendChild(input);
      return row;
    }

    const mainBtn = el('button', 'wb-sidebar-item-btn') as HTMLButtonElement;
    mainBtn.type = 'button';
    mainBtn.dataset.testid = item.isActive ? 'wb-active-session-item' : 'wb-recent-session-item';
    mainBtn.dataset.sessionKey = item.compositeKey;

    const statusVisual = resolveTaskStatusVisual({
      state: item.state,
      hasPendingApproval: item.hasPendingApproval,
      hasPendingFileLock: item.hasPendingFileLock,
      hasPendingOutbound: item.hasPendingOutbound,
      isAutoSending: item.isAutoSending,
      needsAttention: item.needsAttention,
    });

    const tipParts = [item.title];
    if (statusVisual.showListDot) tipParts.push(statusVisual.tagLabel);
    if (item.projectName) tipParts.push(item.projectName);
    if (typeof item.round === 'number' && item.round > 0) tipParts.push(`R${item.round}`);
    if (item.platform && item.platform !== 'gemini') {
      tipParts.push(getPlatformDescriptor(item.platform).shortLabel);
    }
    if (item.isArchived) tipParts.push('已归档');
    mainBtn.setAttribute('aria-label', tipParts.join(' · '));

    if (statusVisual.showListDot) {
      const toneDotClass =
        statusVisual.tone === 'warn'
          ? 'dot-warn'
          : statusVisual.tone === 'error'
            ? 'dot-err'
            : statusVisual.tone === 'success'
              ? 'dot-ok'
              : statusVisual.tone === 'running'
                ? 'dot-running'
                : '';
      const stateDot = el(
        'span',
        `wb-dot ${toneDotClass} ${statusVisual.pulse ? 'pulse' : ''} wb-sidebar-state-dot`.trim(),
      );
      stateDot.dataset.testid = 'wb-sidebar-state-dot';
      stateDot.dataset.statusTone = statusVisual.tone;
      stateDot.title = statusVisual.tooltip;
      mainBtn.appendChild(stateDot);
    } else if (item.isUnread) {
      const unreadDot = el('span', 'wb-sidebar-unread-dot');
      unreadDot.title = '未读';
      mainBtn.appendChild(unreadDot);
    }

    const titleSpan = el('span', 'wb-sidebar-item-title', item.title);
    mainBtn.appendChild(titleSpan);

    mainBtn.addEventListener('click', () => {
      if (item.isUnread) {
        store.unreadOverrides = { ...store.unreadOverrides, [item.compositeKey]: false };
        deps.persistUiState({ saveVisibility: false });
      }
      const closedOverlay = params.isLeftOverlayOpen();
      if (closedOverlay) {
        params.onDismissLeftOverlay();
      }
      if (item.isActive) {
        params.onClearSelectedSubagent();
        deps.render();
        return;
      }
      if (!deps.controller.switchConversation) {
        if (closedOverlay) deps.render();
        return;
      }
      if (closedOverlay) deps.render();
      const wasRunningHere = deps.getLatestIsActiveRun();
      void deps.controller
        .switchConversation({
          platform: item.platform,
          conversationKey: item.conversationKey,
          route: item.route,
          ...(typeof item.tabId === 'number' ? { sessionTabId: item.tabId } : {}),
        })
        .then((res) => {
          if (wasRunningHere && res && typeof res === 'object' && res.openedNewTab) {
            deps.showToast('已在新页签打开会话，原任务仍在后台继续运行。');
          }
        })
        .catch((err) => deps.showToast(err instanceof Error ? err.message : String(err)));
    });

    const meta = el('span', 'wb-sidebar-item-meta');
    if (item.relativeTime) {
      meta.appendChild(el('span', 'wb-sidebar-item-time', item.relativeTime));
    } else if (item.isPinned) {
      const pinBadge = el('span', 'wb-sidebar-pin-mark');
      pinBadge.title = '已置顶';
      pinBadge.appendChild(createWorkbenchIcon('pin', 'wb-svg-icon'));
      meta.appendChild(pinBadge);
    } else if (opts.inPinnedSection) {
      const pinBadge = el('span', 'wb-sidebar-pin-mark');
      pinBadge.appendChild(createWorkbenchIcon('pin', 'wb-svg-icon'));
      meta.appendChild(pinBadge);
    }

    const actions = el('span', 'wb-sidebar-item-actions');
    const archiveBtn = el('button', 'wb-sidebar-row-icon-btn') as HTMLButtonElement;
    archiveBtn.type = 'button';
    archiveBtn.dataset.testid = 'wb-sidebar-item-archive';
    archiveBtn.title = item.isArchived ? '取消归档' : '归档会话';
    archiveBtn.setAttribute('aria-label', item.isArchived ? '取消归档' : '归档会话');
    archiveBtn.appendChild(createWorkbenchIcon('archive', 'wb-svg-icon'));
    archiveBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      closeSidebarMenu(store, deps.root);
      toggleArchiveSession(store, deps, item);
    });

    const moreBtn = el(
      'button',
      `wb-sidebar-row-icon-btn wb-sidebar-more-btn ${isMenuOpen ? 'active' : ''}`.trim(),
    ) as HTMLButtonElement;
    moreBtn.type = 'button';
    moreBtn.dataset.testid = 'wb-sidebar-item-more';
    moreBtn.dataset.sessionKey = item.compositeKey;
    moreBtn.title = '更多操作';
    moreBtn.setAttribute('aria-label', '更多操作');
    moreBtn.setAttribute('aria-haspopup', 'menu');
    moreBtn.setAttribute('aria-expanded', String(isMenuOpen));
    moreBtn.appendChild(createWorkbenchIcon('more-vertical', 'wb-svg-icon'));
    moreBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (
        store.openSidebarMenu?.kind === 'session' &&
        store.openSidebarMenu.compositeKey === item.compositeKey &&
        store.sidebarMenuPopoverEl
      ) {
        closeSidebarMenu(store, deps.root);
      } else {
        deps.closeOtherPopovers();
        store.openSidebarMenu = { kind: 'session', compositeKey: item.compositeKey };
        renderSidebarMenuPopover(store, deps, moreBtn);
      }
    });

    actions.append(archiveBtn, moreBtn);
    row.append(mainBtn, meta, actions);
    return row;
  };

  const appendActiveSubagentTree = (container: HTMLElement, item: SidebarSessionItem): void => {
    if (!item.isActive || subagents.length === 0) return;
    for (const sub of subagents) {
      const st = formatSubagentStatus(sub.status);
      const subBtn = el(
        'button',
        `wb-session-subitem ${selectedSubagentId === sub.subagentId && rightTab === 'fleet' ? 'active' : ''}`.trim(),
      );
      subBtn.type = 'button';
      const subLeft = el('div', 'wb-subagent-row-title-wrap');
      subLeft.append(
        el('span', st.dotClass),
        el('span', 'wb-session-subname', `@${sub.subagentId}`),
      );
      subBtn.append(subLeft, el('span', 'wb-muted', st.label));
      subBtn.addEventListener('click', () => {
        params.onSelectSubagentInFleet(sub.subagentId);
      });
      container.appendChild(subBtn);
    }
  };

  const sessList = document.createDocumentFragment();

  // Section A: Pinned conversations
  if (sidebarTree.pinnedItems.length > 0) {
    const pinnedHead = el('div', 'wb-sidebar-sec-head');
    pinnedHead.append(el('span', 'wb-sidebar-sec-title', '已置顶'), makeFilterIconBtn());
    sessList.appendChild(pinnedHead);

    const pinnedList = el('div', 'wb-sidebar-group-items');
    pinnedList.dataset.testid = 'wb-sidebar-pinned-section';
    for (const pItem of sidebarTree.pinnedItems) {
      pinnedList.appendChild(
        renderSidebarSessionRow(pItem, { indented: false, inPinnedSection: true }),
      );
      appendActiveSubagentTree(pinnedList, pItem);
    }
    sessList.appendChild(pinnedList);
  }

  // Section B: Projects / Connections / Flat list
  const projHead = el(
    'div',
    `wb-sidebar-sec-head ${sidebarTree.pinnedItems.length > 0 ? 'has-top-gap' : ''}`.trim(),
  );
  const secHeadingLabel =
    sidebarTree.organizeMode === 'connection'
      ? '通道'
      : sidebarTree.organizeMode === 'list'
        ? '全部会话'
        : '项目';
  projHead.appendChild(el('span', 'wb-sidebar-sec-title', secHeadingLabel));
  const projHeadActions = el('div', 'wb-sidebar-hdr-actions');
  if (sidebarTree.pinnedItems.length === 0) {
    projHeadActions.appendChild(makeFilterIconBtn());
  }
  const addWsBtn = el('button', 'wb-sidebar-hdr-btn') as HTMLButtonElement;
  addWsBtn.type = 'button';
  addWsBtn.dataset.testid = 'wb-btn-add-workspace';
  addWsBtn.title = '新建项目（支持添加多个本地文件夹）';
  addWsBtn.setAttribute('aria-label', '新建项目');
  addWsBtn.appendChild(createWorkbenchIcon('plus', 'wb-svg-icon'));
  addWsBtn.addEventListener('click', () => openCreateProjectDialog(store, deps));
  projHeadActions.appendChild(addWsBtn);
  projHead.appendChild(projHeadActions);
  sessList.appendChild(projHead);

  let assignedPrimaryNewSessTestId = false;

  const renderProjectGroupBlock = (group: SidebarProjectGroup): HTMLElement => {
    const isConn = group.kind === 'connection';
    const isProjMenuOpen =
      !isConn &&
      store.openSidebarMenu?.kind === 'project' &&
      store.openSidebarMenu.projectKey === group.projectKey;
    const projWrap = el('div', 'wb-sidebar-project');
    projWrap.dataset.testid = isConn ? 'wb-sidebar-connection' : 'wb-sidebar-project';
    projWrap.dataset.projectKey = group.projectKey;

    const folderHead = el(
      'div',
      `wb-sidebar-project-head ${group.isSelectedWorkspace ? 'is-selected' : ''} ${group.isCollapsed ? 'is-collapsed' : ''} ${isProjMenuOpen ? 'menu-open' : ''}`.trim(),
    );

    if (!isConn) {
      folderHead.draggable = true;
      folderHead.addEventListener('dragstart', (e) => {
        store.draggedProjectKey = group.projectKey;
        store.draggedSessionKey = null;
        folderHead.classList.add('is-dragging');
        try {
          e.dataTransfer?.setData('text/plain', group.projectKey);
          if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
        } catch {
          // ignore in jsdom
        }
      });
      folderHead.addEventListener('dragover', (e) => {
        if (!store.draggedProjectKey || store.draggedProjectKey === group.projectKey) return;
        e.preventDefault();
        folderHead.classList.add('is-drag-over');
      });
      folderHead.addEventListener('dragleave', () => {
        folderHead.classList.remove('is-drag-over');
      });
      folderHead.addEventListener('drop', (e) => {
        folderHead.classList.remove('is-drag-over');
        if (!store.draggedProjectKey || store.draggedProjectKey === group.projectKey) return;
        e.preventDefault();
        const src = store.draggedProjectKey;
        store.draggedProjectKey = null;
        reorderProjectKeys(store, deps, src, group.projectKey);
      });
      folderHead.addEventListener('dragend', () => {
        store.draggedProjectKey = null;
        folderHead.classList.remove('is-dragging', 'is-drag-over');
      });
    }

    const folderToggle = el('button', 'wb-sidebar-project-btn') as HTMLButtonElement;
    folderToggle.type = 'button';
    folderToggle.setAttribute('aria-expanded', String(!group.isCollapsed));
    if (group.isSelectedWorkspace) {
      folderToggle.setAttribute('aria-current', 'true');
    }
    folderToggle.title = group.displayHint ? `${group.name} (${group.displayHint})` : group.name;
    folderToggle.append(
      createWorkbenchIcon(isConn ? 'monitor' : 'folder', 'wb-svg-icon wb-sidebar-folder-icon'),
      el('span', 'wb-sidebar-project-name', group.name),
    );
    if (!isConn && group.folders.length > 1) {
      const countTag = el(
        'span',
        'wb-sidebar-proj-folder-count',
        String(group.folders.length),
      );
      countTag.dataset.testid = 'wb-sidebar-project-folder-count';
      countTag.title = `包含 ${group.folders.length} 个源文件夹：${group.displayHint ?? ''}`;
      folderToggle.appendChild(countTag);
    }
    if (group.isPinned) {
      const pPin = el('span', 'wb-sidebar-proj-pin');
      pPin.title = '已置顶项目';
      pPin.appendChild(createWorkbenchIcon('pin', 'wb-svg-icon'));
      folderToggle.appendChild(pPin);
    }
    folderToggle.addEventListener('click', () => {
      if (!isConn) {
        const liveCp = deps.getState()?.checkpoint ?? null;
        const hasBoundConversation = Boolean(
          liveCp && liveCp.state !== 'IDLE' && liveCp.binding.workspaceId,
        );
        const switchingWs = Boolean(
          !hasBoundConversation &&
            group.isAuthorized &&
            group.workspaceId &&
            !group.isSelectedWorkspace,
        );
        if (switchingWs && group.workspaceId) {
          store.collapsedProjects.delete(group.projectKey);
          deps.persistUiState({ saveVisibility: false });
          if (
            group.projectId &&
            !group.projectId.startsWith('ws:') &&
            deps.controller.selectProject
          ) {
            void deps.controller.selectProject(group.projectId);
          } else {
            void deps.controller.selectWorkspace(group.workspaceId);
          }
          deps.render();
          return;
        }
      }
      if (store.collapsedProjects.has(group.projectKey)) {
        store.collapsedProjects.delete(group.projectKey);
      } else {
        store.collapsedProjects.add(group.projectKey);
      }
      deps.persistUiState({ saveVisibility: false });
      deps.render();
    });

    const folderActions = el('span', 'wb-sidebar-project-actions');
    if (!isConn) {
      const projMoreBtn = el(
        'button',
        `wb-sidebar-row-icon-btn ${isProjMenuOpen ? 'active' : ''}`.trim(),
      ) as HTMLButtonElement;
      projMoreBtn.type = 'button';
      projMoreBtn.dataset.testid = 'wb-sidebar-project-more';
      projMoreBtn.dataset.projectKey = group.projectKey;
      projMoreBtn.title = '项目操作';
      projMoreBtn.setAttribute('aria-label', `${group.name} 项目操作`);
      projMoreBtn.setAttribute('aria-haspopup', 'menu');
      projMoreBtn.setAttribute('aria-expanded', String(isProjMenuOpen));
      projMoreBtn.appendChild(createWorkbenchIcon('more-horizontal', 'wb-svg-icon'));
      projMoreBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (
          store.openSidebarMenu?.kind === 'project' &&
          store.openSidebarMenu.projectKey === group.projectKey &&
          store.sidebarMenuPopoverEl
        ) {
          closeSidebarMenu(store, deps.root);
        } else {
          deps.closeOtherPopovers();
          store.openSidebarMenu = { kind: 'project', projectKey: group.projectKey };
          renderSidebarMenuPopover(store, deps, projMoreBtn);
        }
      });
      folderActions.appendChild(projMoreBtn);

      if (deps.controller.resetSession) {
        const newBtn = el('button', 'wb-sidebar-row-icon-btn') as HTMLButtonElement;
        newBtn.type = 'button';
        if (!assignedPrimaryNewSessTestId && group.isSelectedWorkspace) {
          newBtn.dataset.testid = 'wb-btn-new-session';
          assignedPrimaryNewSessTestId = true;
        } else {
          newBtn.dataset.testid = 'wb-sidebar-project-new';
        }
        newBtn.title = isActiveRun
          ? `在「${group.name}」新开并行会话（不中断当前任务）`
          : `在「${group.name}」新建会话`;
        newBtn.setAttribute('aria-label', `在 ${group.name} 新建会话`);
        newBtn.appendChild(createWorkbenchIcon('square-pen', 'wb-svg-icon'));
        newBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          void createNewSessionForProject(deps, group).catch((err) =>
            deps.showToast(err instanceof Error ? err.message : String(err)),
          );
        });
        folderActions.appendChild(newBtn);
      }
    }

    folderHead.append(folderToggle, folderActions);
    projWrap.appendChild(folderHead);

    if (!group.isCollapsed && group.visibleItems.length > 0) {
      const itemsWrap = el('div', 'wb-sidebar-group-items');
      const scopeKeys = group.items.map((it) => it.compositeKey);
      for (const sItem of group.visibleItems) {
        itemsWrap.appendChild(renderSidebarSessionRow(sItem, { indented: true, scopeKeys }));
        appendActiveSubagentTree(itemsWrap, sItem);
      }
      if (group.hiddenCount > 0) {
        const moreLink = el(
          'button',
          'wb-sidebar-show-more',
          `显示更多 ${group.hiddenCount} 项`,
        ) as HTMLButtonElement;
        moreLink.type = 'button';
        moreLink.dataset.testid = 'wb-sidebar-show-more';
        moreLink.addEventListener('click', () => {
          store.expandedMoreProjects.add(group.projectKey);
          deps.persistUiState({ saveVisibility: false });
          deps.render();
        });
        itemsWrap.appendChild(moreLink);
      } else if (
        store.expandedMoreProjects.has(group.projectKey) &&
        group.items.length > DEFAULT_VISIBLE_SESSIONS_PER_PROJECT
      ) {
        const lessLink = el('button', 'wb-sidebar-show-more', '收起') as HTMLButtonElement;
        lessLink.type = 'button';
        lessLink.addEventListener('click', () => {
          store.expandedMoreProjects.delete(group.projectKey);
          deps.persistUiState({ saveVisibility: false });
          deps.render();
        });
        itemsWrap.appendChild(lessLink);
      }
      projWrap.appendChild(itemsWrap);
    }

    return projWrap;
  };

  if (sidebarTree.organizeMode === 'list') {
    const flatWrap = el('div', 'wb-sidebar-group-items');
    flatWrap.dataset.testid = 'wb-sidebar-flat-list';
    if (sidebarTree.flatItems.length === 0) {
      const emptyBox = el('div', 'wb-sidebar-empty');
      emptyBox.appendChild(el('span', 'wb-muted', '暂无本地会话记录'));
      sessList.appendChild(emptyBox);
    } else {
      const scopeKeys = sidebarTree.flatItems.map((it) => it.compositeKey);
      for (const sItem of sidebarTree.flatItems) {
        flatWrap.appendChild(renderSidebarSessionRow(sItem, { indented: false, scopeKeys }));
        appendActiveSubagentTree(flatWrap, sItem);
      }
      sessList.appendChild(flatWrap);
    }
  } else if (sidebarTree.organizeMode === 'connection') {
    if (sidebarTree.connections.length === 0) {
      const emptyBox = el('div', 'wb-sidebar-empty');
      emptyBox.appendChild(el('span', 'wb-muted', '暂无通道会话'));
      sessList.appendChild(emptyBox);
    } else {
      for (const cGroup of sidebarTree.connections) {
        sessList.appendChild(renderProjectGroupBlock(cGroup));
      }
    }
  } else if (sidebarTree.projects.length === 0) {
    const emptyBox = el('div', 'wb-sidebar-empty');
    const authBtn = el('button', 'wb-sidebar-empty-btn') as HTMLButtonElement;
    authBtn.type = 'button';
    authBtn.append(
      createWorkbenchIcon('folder-plus', 'wb-svg-icon'),
      el('span', undefined, '新建项目 / 授权目录…'),
    );
    authBtn.addEventListener('click', () => openCreateProjectDialog(store, deps));
    emptyBox.appendChild(authBtn);
    sessList.appendChild(emptyBox);
  } else if (sidebarTree.sections.length > 0) {
    const unsectioned = sidebarTree.projects.filter((g) => !g.section);
    for (const group of unsectioned) {
      sessList.appendChild(renderProjectGroupBlock(group));
    }
    for (const secName of sidebarTree.sections) {
      const secLabel = el('div', 'wb-sidebar-custom-section-head', secName);
      secLabel.dataset.testid = 'wb-sidebar-custom-section';
      sessList.appendChild(secLabel);
      for (const group of sidebarTree.projects.filter((g) => g.section === secName)) {
        sessList.appendChild(renderProjectGroupBlock(group));
      }
    }
  } else {
    for (const group of sidebarTree.projects) {
      sessList.appendChild(renderProjectGroupBlock(group));
    }
  }

  if (sidebarTree.totalSessionCount === 0 && sidebarTree.projects.length > 0) {
    const hint = el('div', 'wb-sidebar-empty-hint', '发起任务或点击项目右侧 + 开始新会话');
    sessList.appendChild(hint);
  }

  if (store.showArchivedSessions) {
    const archNote = el('div', 'wb-sidebar-filter-banner');
    archNote.appendChild(el('span', undefined, `正在显示已归档 (${sidebarTree.archivedCount})`));
    const hideArchBtn = el('button', 'wb-sidebar-filter-reset', '隐藏') as HTMLButtonElement;
    hideArchBtn.type = 'button';
    hideArchBtn.addEventListener('click', () => {
      store.showArchivedSessions = false;
      deps.persistUiState({ saveVisibility: false });
      deps.render();
    });
    archNote.appendChild(hideArchBtn);
    sessList.appendChild(archNote);
  }

  const leftFooter = el('div', 'wb-left-footer');
  const hostLine = el('div', 'wb-row wb-host-line');
  const isHostConnected = Boolean(state?.hostConnected);
  const hostStatus = el(
    'span',
    `wb-host-status ${isHostConnected ? 'is-connected' : 'is-disconnected'}`,
  );
  hostStatus.dataset.testid = 'wb-host-status';
  hostStatus.dataset.status = isHostConnected ? 'connected' : 'disconnected';
  if (!isHostConnected && state?.hostError) {
    hostStatus.title = state.hostError;
  } else {
    hostStatus.title = isHostConnected
      ? '本地 Rust Host 连接正常'
      : '本地助手未连接，请在右侧「配置项」中打开「完整设置」完成绑定';
  }
  const hostDot = el('span', 'wb-host-status-dot');
  hostDot.setAttribute('aria-hidden', 'true');
  hostStatus.append(
    hostDot,
    el('span', 'wb-host-status-label', isHostConnected ? 'Rust Host 已连接' : 'Host 未连接'),
  );
  const hostVersionEl = el(
    'span',
    'wb-muted wb-host-version',
    state?.hostInfo ? `v${state.hostInfo.hostVersion}` : '',
  );
  if (versionMismatch) {
    hostVersionEl.title = `本地助手 v${hostVersion} 与扩展 v${manifestVersion} 版本不一致，请在完整设置中核对安装路径，空闲时点击「重连 Host」`;
  }
  hostLine.append(hostStatus, hostVersionEl);
  const showSidebarAccountEmail = state?.preferences.showSidebarAccountEmail === true;
  if (showSidebarAccountEmail && state?.account?.accountKey) {
    const acctLine = el('div', 'wb-account-db-line');
    acctLine.dataset.testid = 'wb-account-db-badge';
    acctLine.title = `当前账号独立历史库：accounts/${state.account.accountKey}/（自动持久备份到本地 Host）`;
    const acctName = state.account.email ?? state.account.label;
    acctLine.append(
      el('span', 'wb-account-db-dot', ''),
      el('span', 'wb-account-db-text', acctName),
    );
    leftFooter.append(acctLine, hostLine);
  } else {
    leftFooter.append(hostLine);
  }
  if (
    prevBrandBar &&
    prevSessList &&
    prevSessList.parentElement === leftPane &&
    prevLeftFooter
  ) {
    // Keep `.wb-session-list` mounted across updates so its independent scroll container
    // never detaches or interrupts scrolling while center/right panels update.
    prevBrandBar.replaceWith(brandBar);
    prevSessList.replaceChildren(sessList);
    prevLeftFooter.replaceWith(leftFooter);
    if (prevSessScrollTop > 0) {
      prevSessList.scrollTop = prevSessScrollTop;
    }
    if (prevSessScrollLeft > 0) {
      prevSessList.scrollLeft = prevSessScrollLeft;
    }
    rebuiltSessList = prevSessList;
  } else {
    const nextSessList = el('div', 'wb-session-list');
    nextSessList.appendChild(sessList);
    leftPane.replaceChildren(brandBar, nextSessList, leftFooter);
    rebuiltSessList = nextSessList;
  }
  store.lastLeftPaneSignature = leftPaneSignature;

  return { rebuiltSessList, prevSessScrollTop, prevSessScrollLeft, shouldRebuildLeftPane };
}
