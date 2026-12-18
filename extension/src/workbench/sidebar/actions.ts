import { openProjectModal } from '../project-modal';
import {
  normalizeProjectKey,
  SidebarProjectGroup,
  SidebarSessionItem,
} from '../sidebar-model';
import { LeftSidebarActionDeps, LeftSidebarStore } from './types';

export function closeSidebarSubmenu(store: LeftSidebarStore): void {
  if (store.sidebarSubmenuEl) {
    store.sidebarSubmenuEl.remove();
    store.sidebarSubmenuEl = null;
  }
  if (store.sidebarMenuPopoverEl) {
    for (const n of Array.from(store.sidebarMenuPopoverEl.querySelectorAll('.has-sub-open'))) {
      n.classList.remove('has-sub-open');
    }
  }
}

export function closeSidebarMenu(store: LeftSidebarStore, root: HTMLElement): void {
  store.openSidebarMenu = null;
  closeSidebarSubmenu(store);
  if (store.sidebarMenuPopoverEl) {
    store.sidebarMenuPopoverEl.remove();
    store.sidebarMenuPopoverEl = null;
  }
  for (const node of Array.from(root.querySelectorAll<HTMLElement>('.menu-open'))) {
    node.classList.remove('menu-open');
  }
  for (const btn of Array.from(
    root.querySelectorAll<HTMLButtonElement>(
      '[data-testid="wb-sidebar-item-more"], [data-testid="wb-sidebar-project-more"], [data-testid="wb-sidebar-filter-btn"]',
    ),
  )) {
    btn.setAttribute('aria-expanded', 'false');
    btn.classList.remove('active');
  }
}

export function isClickOutsideSidebarMenu(
  store: LeftSidebarStore,
  target: Node | null,
): boolean {
  const hitTrigger =
    target instanceof HTMLElement &&
    Boolean(
      target.closest(
        '[data-testid="wb-sidebar-item-more"], [data-testid="wb-sidebar-project-more"], [data-testid="wb-sidebar-filter-btn"]',
      ),
    );
  return (
    !(store.sidebarMenuPopoverEl && target && store.sidebarMenuPopoverEl.contains(target)) &&
    !(store.sidebarSubmenuEl && target && store.sidebarSubmenuEl.contains(target)) &&
    !hitTrigger
  );
}

export function startInlineSessionRename(
  store: LeftSidebarStore,
  deps: LeftSidebarActionDeps,
  item: SidebarSessionItem,
): void {
  closeSidebarMenu(store, deps.root);
  store.renamingSessionKey = item.compositeKey;
  store.renamingSessionDraft = item.title;
  deps.render();
  const input = deps.root.querySelector<HTMLInputElement>(
    '[data-testid="wb-sidebar-rename-input"]',
  );
  if (input) {
    input.focus();
    input.select();
  }
}

export function commitInlineSessionRename(
  store: LeftSidebarStore,
  deps: LeftSidebarActionDeps,
  item: SidebarSessionItem,
): void {
  const nextTitle = store.renamingSessionDraft.replace(/\s+/g, ' ').trim().slice(0, 160);
  const prevTitle = item.title;
  store.renamingSessionKey = null;
  store.renamingSessionDraft = '';
  if (!nextTitle || nextTitle === prevTitle) {
    deps.render();
    return;
  }
  store.customTitles = { ...store.customTitles, [item.compositeKey]: nextTitle };
  deps.persistUiState({ saveVisibility: false });
  deps.render();
  const shouldSyncNative =
    item.hasNativeEntry ||
    (Boolean(item.conversationKey) && item.conversationKey !== 'conv:new');
  if (deps.controller.renameSession) {
    void deps.controller
      .renameSession({
        platform: item.platform,
        conversationKey: item.conversationKey,
        newTitle: nextTitle,
        titleHint: prevTitle,
        syncNative: shouldSyncNative,
      })
      .then((res) => {
        deps.showToast(
          res?.syncedNative
            ? `已重命名为「${nextTitle}」（已同步原网页）。`
            : res?.reason
              ? `已重命名为「${nextTitle}」（仅本地生效：${res.reason}）。`
              : `已重命名为「${nextTitle}」。`,
        );
      })
      .catch((err) => deps.showToast(err instanceof Error ? err.message : String(err)));
  } else {
    deps.showToast(`已重命名为「${nextTitle}」。`);
  }
}

export function togglePinSession(
  store: LeftSidebarStore,
  deps: LeftSidebarActionDeps,
  item: SidebarSessionItem,
): void {
  const nextPinned = !item.isPinned;
  store.pinnedOverrides = { ...store.pinnedOverrides, [item.compositeKey]: nextPinned };
  deps.persistUiState({ saveVisibility: false });
  deps.render();
  if (item.hasNativeEntry && deps.controller.nativeSidebarAction) {
    void deps.controller
      .nativeSidebarAction({
        platform: item.platform,
        conversationKey: item.conversationKey,
        action: 'pin',
        titleHint: item.title,
      })
      .catch(() => undefined);
  }
  deps.showToast(nextPinned ? `已置顶「${item.title}」。` : `已取消置顶「${item.title}」。`);
}

export function toggleUnreadSession(
  store: LeftSidebarStore,
  deps: LeftSidebarActionDeps,
  item: SidebarSessionItem,
): void {
  const nextUnread = !item.isUnread;
  store.unreadOverrides = { ...store.unreadOverrides, [item.compositeKey]: nextUnread };
  deps.persistUiState({ saveVisibility: false });
  deps.render();
  if (item.hasNativeEntry && deps.controller.nativeSidebarAction) {
    void deps.controller
      .nativeSidebarAction({
        platform: item.platform,
        conversationKey: item.conversationKey,
        action: 'mark_unread',
        titleHint: item.title,
      })
      .catch(() => undefined);
  }
  deps.showToast(nextUnread ? '已标为未读。' : '已标为已读。');
}

export function toggleArchiveSession(
  store: LeftSidebarStore,
  deps: LeftSidebarActionDeps,
  item: SidebarSessionItem,
): void {
  const nextArchived = !item.isArchived;
  if (nextArchived) {
    store.archivedSessions.add(item.compositeKey);
  } else {
    store.archivedSessions.delete(item.compositeKey);
  }
  deps.persistUiState({ saveVisibility: false });
  deps.render();
  deps.showToast(
    nextArchived
      ? `已归档「${item.title}」（可在顶部筛选图标中查看）。`
      : `已取消归档「${item.title}」。`,
  );
}

export function togglePinProject(
  store: LeftSidebarStore,
  deps: LeftSidebarActionDeps,
  projectKey: string,
  projectName: string,
): void {
  const nextPinned = !store.pinnedProjects.has(projectKey);
  if (nextPinned) store.pinnedProjects.add(projectKey);
  else store.pinnedProjects.delete(projectKey);
  deps.persistUiState({ saveVisibility: false });
  deps.render();
  deps.showToast(
    nextPinned ? `已置顶项目「${projectName}」。` : `已取消置顶项目「${projectName}」。`,
  );
}

export async function createNewSessionForProject(
  deps: LeftSidebarActionDeps,
  group?: SidebarProjectGroup,
): Promise<void> {
  const state = deps.getState();
  const curState = state?.checkpoint?.state;
  const runningNow = Boolean(
    curState &&
      [
        'BINDING',
        'WAIT_AI',
        'PARSE',
        'APPROVAL',
        'EXECUTE',
        'WAIT_SUBAGENTS',
        'WAIT_JOBS',
        'CHECKPOINT',
        'SEND_RESULT',
      ].includes(curState),
  );
  if (runningNow && deps.controller.resetSession) {
    const hasCustomProjectId = Boolean(group?.projectId && !group.projectId.startsWith('ws:'));
    const res = await deps.controller.resetSession({
      ...(group?.workspaceId ? { workspaceId: group.workspaceId } : {}),
      ...(hasCustomProjectId && group?.projectId ? { projectId: group.projectId } : {}),
      openInNewTab: true,
    });
    if (res && typeof res === 'object' && res.openedNewTab) {
      deps.showToast(
        group
          ? `已在「${group.name}」新开并行会话，原任务仍在后台继续运行。`
          : '已新开并行空白会话，原任务仍在后台继续运行。',
      );
    } else {
      deps.showToast(group ? `已在「${group.name}」新建空白会话。` : '已新建空白会话线程。');
    }
    return;
  }
  if (deps.controller.resetSession) {
    const hasCustomProjectId = Boolean(group?.projectId && !group.projectId.startsWith('ws:'));
    const resetOpts =
      group?.workspaceId || hasCustomProjectId
        ? {
            ...(group?.workspaceId ? { workspaceId: group.workspaceId } : {}),
            ...(hasCustomProjectId && group?.projectId ? { projectId: group.projectId } : {}),
          }
        : undefined;
    const res = await deps.controller.resetSession(resetOpts);
    if (res && typeof res === 'object' && res.openedNewTab) {
      deps.showToast(
        group
          ? `已在「${group.name}」新开并行会话，原任务仍在后台继续运行。`
          : '已新开并行空白会话，原任务仍在后台继续运行。',
      );
    } else {
      deps.showToast(group ? `已在「${group.name}」新建空白会话。` : '已新建空白会话线程。');
    }
  } else {
    if (group?.workspaceId && group.workspaceId !== state?.preferences.selectedWorkspaceId) {
      await deps.controller.selectWorkspace(group.workspaceId);
    }
    deps.showToast(group ? `已切换至项目「${group.name}」。` : '已就绪。');
  }
}

export function performDeleteSession(
  store: LeftSidebarStore,
  deps: LeftSidebarActionDeps,
  item: SidebarSessionItem,
  deleteNative: boolean,
): void {
  closeSidebarMenu(store, deps.root);
  delete store.customTitles[item.compositeKey];
  delete store.pinnedOverrides[item.compositeKey];
  delete store.unreadOverrides[item.compositeKey];
  store.archivedSessions.delete(item.compositeKey);
  deps.persistUiState({ saveVisibility: false });

  if (deps.controller.deleteSession) {
    void deps.controller
      .deleteSession({
        platform: item.platform,
        conversationKey: item.conversationKey,
        titleHint: item.title,
        deleteNative,
      })
      .then((res) => {
        if (deleteNative) {
          if (res?.syncedNative) {
            deps.showToast(
              item.hasLocalCheckpoint
                ? `已删除「${item.title}」（含原网页会话）。`
                : `已在原网页删除「${item.title}」。`,
            );
          } else {
            const detail = res?.reason ? `：${res.reason}` : '';
            deps.showToast(
              item.hasLocalCheckpoint
                ? `已移除「${item.title}」的本地记录，但未同步删除原网页会话${detail}。`
                : `未能在原网页删除「${item.title}」${detail}。`,
            );
          }
        } else {
          deps.showToast(`已移除「${item.title}」的本地记录。`);
        }
      })
      .catch((err) => deps.showToast(err instanceof Error ? err.message : String(err)));
  } else if (deleteNative && deps.controller.nativeSidebarAction) {
    void deps.controller
      .nativeSidebarAction({
        platform: item.platform,
        conversationKey: item.conversationKey,
        action: 'delete',
        titleHint: item.title,
      })
      .then((res) =>
        deps.showToast(
          res?.syncedNative
            ? `已在原网页删除「${item.title}」。`
            : `未能在原网页删除「${item.title}」${res?.reason ? `：${res.reason}` : ''}。`,
        ),
      )
      .catch((err) => deps.showToast(err instanceof Error ? err.message : String(err)));
  } else {
    store.archivedSessions.add(item.compositeKey);
    deps.persistUiState({ saveVisibility: false });
    deps.render();
    deps.showToast(`已从列表隐藏「${item.title}」。`);
  }
}

export function migrateProjectUiKey(
  store: LeftSidebarStore,
  deps: LeftSidebarActionDeps,
  oldKey: string,
  newKey: string,
): void {
  if (!oldKey || !newKey || oldKey === newKey) return;
  if (store.pinnedProjects.delete(oldKey)) store.pinnedProjects.add(newKey);
  if (store.collapsedProjects.delete(oldKey)) store.collapsedProjects.add(newKey);
  if (store.expandedMoreProjects.delete(oldKey)) store.expandedMoreProjects.add(newKey);
  if (oldKey in store.projectSectionMap) {
    store.projectSectionMap[newKey] = store.projectSectionMap[oldKey]!;
    delete store.projectSectionMap[oldKey];
  }
  const idx = store.projectOrder.indexOf(oldKey);
  if (idx >= 0) {
    store.projectOrder = store.projectOrder.filter((k, i) => i === idx || k !== newKey);
    store.projectOrder[store.projectOrder.indexOf(oldKey)] = newKey;
  }
  deps.persistUiState({ saveVisibility: false });
}

export function reorderProjectKeys(
  store: LeftSidebarStore,
  deps: LeftSidebarActionDeps,
  sourceKey: string,
  targetKey: string,
): void {
  if (!sourceKey || !targetKey || sourceKey === targetKey) return;
  const currentKeys = Array.from(store.latestSidebarProjects.keys());
  const merged = [
    ...store.projectOrder.filter((k) => currentKeys.includes(k)),
    ...currentKeys.filter((k) => !store.projectOrder.includes(k)),
  ];
  const fromIdx = merged.indexOf(sourceKey);
  const toIdx = merged.indexOf(targetKey);
  if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) return;
  merged.splice(fromIdx, 1);
  merged.splice(toIdx, 0, sourceKey);
  store.projectOrder = merged;
  deps.persistUiState({ saveVisibility: false });
  deps.render();
}

export function reorderSessionKeys(
  store: LeftSidebarStore,
  deps: LeftSidebarActionDeps,
  sourceKey: string,
  targetKey: string,
  scopeKeys: string[],
): void {
  if (!sourceKey || !targetKey || sourceKey === targetKey) return;
  const merged = [
    ...store.sessionOrder.filter(
      (k) => store.latestSidebarSessionItems.has(k) || scopeKeys.includes(k),
    ),
    ...scopeKeys.filter((k) => !store.sessionOrder.includes(k)),
  ];
  const fromIdx = merged.indexOf(sourceKey);
  const toIdx = merged.indexOf(targetKey);
  if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) return;
  merged.splice(fromIdx, 1);
  merged.splice(toIdx, 0, sourceKey);
  store.sessionOrder = merged;
  deps.persistUiState({ saveVisibility: false });
  deps.render();
}

export function archiveAllChatsInProject(
  store: LeftSidebarStore,
  deps: LeftSidebarActionDeps,
  group: SidebarProjectGroup,
): void {
  let count = 0;
  for (const it of store.latestSidebarSessionItems.values()) {
    if (it.projectKey !== group.projectKey) continue;
    if (
      it.isRunning ||
      it.hasPendingApproval ||
      it.hasPendingFileLock ||
      it.hasPendingOutbound ||
      it.needsAttention ||
      it.isArchived
    ) {
      continue;
    }
    store.archivedSessions.add(it.compositeKey);
    count += 1;
  }
  if (count === 0) {
    deps.showToast(`「${group.name}」中没有可归档的非运行中会话。`);
    return;
  }
  deps.persistUiState({ saveVisibility: false });
  deps.render();
  deps.showToast(`已归档「${group.name}」下的 ${count} 条会话（可在筛选菜单查看已归档）。`);
}

export function assignProjectSection(
  store: LeftSidebarStore,
  deps: LeftSidebarActionDeps,
  group: SidebarProjectGroup,
  sectionName: string | null,
): void {
  const cleaned = sectionName ? sectionName.replace(/\s+/g, ' ').trim().slice(0, 48) : '';
  if (cleaned) {
    if (!store.projectSections.includes(cleaned)) {
      store.projectSections = [...store.projectSections, cleaned];
    }
    store.projectSectionMap[group.projectKey] = cleaned;
  } else {
    delete store.projectSectionMap[group.projectKey];
  }
  deps.persistUiState({ saveVisibility: false });

  if (
    group.isAuthorized &&
    group.projectId &&
    deps.controller.updateProject &&
    group.folders.length > 0
  ) {
    const primaryId =
      group.folders.find((f) => f.isPrimary)?.workspaceId ??
      group.workspaceId ??
      group.folders[0]!.workspaceId;
    void deps.controller
      .updateProject({
        projectId: group.projectId,
        name: group.name,
        folderWorkspaceIds: group.folders.map((f) => f.workspaceId),
        primaryWorkspaceId: primaryId,
        section: cleaned || null,
      })
      .catch(() => undefined);
  }
  deps.render();
  deps.showToast(
    cleaned
      ? `已将「${group.name}」移入分组「${cleaned}」。`
      : `已将「${group.name}」移出自定义分组。`,
  );
}

export function openCreateProjectDialog(
  store: LeftSidebarStore,
  deps: LeftSidebarActionDeps,
): void {
  closeSidebarMenu(store, deps.root);
  if (!deps.controller.createProject || !deps.controller.pickFolderOnly) {
    void deps.controller.pickWorkspace();
    return;
  }
  store.activeProjectModal?.close();
  store.activeProjectModal = openProjectModal(
    { mode: 'create' },
    {
      getAvailableWorkspaces: () => deps.getState()?.workspaces ?? [],
      pickFolderOnly: () => deps.controller.pickFolderOnly!(),
      cancelUncommittedFolders: deps.controller.cancelUncommittedFolders,
      async onCreate({ name, folderWorkspaceIds, primaryWorkspaceId }) {
        const created = await deps.controller.createProject!({
          name,
          folderWorkspaceIds,
          primaryWorkspaceId,
        });
        const nextKey = normalizeProjectKey(created?.name ?? name);
        if (!store.projectOrder.includes(nextKey)) {
          const currentKeys = Array.from(store.latestSidebarProjects.keys());
          store.projectOrder = [
            ...store.projectOrder.filter((k) => currentKeys.includes(k)),
            ...currentKeys.filter((k) => !store.projectOrder.includes(k)),
            nextKey,
          ];
          deps.persistUiState({ saveVisibility: false });
        }
        deps.showToast(
          folderWorkspaceIds.length > 1
            ? `已创建多文件夹项目「${name}」（共 ${folderWorkspaceIds.length} 个源文件夹）。`
            : `已创建项目「${name}」。`,
        );
      },
      async onUpdate() {},
      onClosed() {
        store.activeProjectModal = null;
      },
    },
    document,
  );
}

export async function executeDeleteProject(
  store: LeftSidebarStore,
  deps: LeftSidebarActionDeps,
  group: SidebarProjectGroup,
  removeLocalSessions: boolean,
): Promise<void> {
  const cleanupLocalUi = (deletedKeys?: readonly string[]) => {
    if (removeLocalSessions || group.localSessionCount === 0) {
      store.pinnedProjects.delete(group.projectKey);
      store.collapsedProjects.delete(group.projectKey);
      store.expandedMoreProjects.delete(group.projectKey);
      delete store.projectSectionMap[group.projectKey];
      store.projectOrder = store.projectOrder.filter((k) => k !== group.projectKey);
    }
    if (removeLocalSessions) {
      const keys = new Set<string>(deletedKeys ?? []);
      for (const it of group.items) keys.add(it.compositeKey);
      for (const it of store.latestSidebarSessionItems.values()) {
        if (it.projectKey === group.projectKey) keys.add(it.compositeKey);
      }
      for (const ck of keys) {
        delete store.customTitles[ck];
        delete store.pinnedOverrides[ck];
        delete store.unreadOverrides[ck];
        store.archivedSessions.delete(ck);
      }
      store.sessionOrder = store.sessionOrder.filter((k) => !keys.has(k));
    }
    deps.persistUiState({ saveVisibility: false });
    deps.render();
  };

  if (deps.controller.deleteProject) {
    const hasCustomProjectId = Boolean(
      group.isAuthorized && group.projectId && !group.projectId.startsWith('ws:'),
    );
    const res = await deps.controller.deleteProject({
      projectKey: group.projectKey,
      ...(hasCustomProjectId && group.projectId ? { projectId: group.projectId } : {}),
      workspaceId: group.isAuthorized ? group.workspaceId : null,
      removeLocalSessions,
    });
    cleanupLocalUi(res?.deletedSessionKeys);
    if (group.isAuthorized && !removeLocalSessions && group.localSessionCount > 0) {
      deps.showToast(
        `已撤销「${group.name}」的本地授权（保留 ${group.localSessionCount} 条本地会话记录，未删硬盘文件）。`,
      );
    } else if (group.isAuthorized) {
      deps.showToast(`已移除项目「${group.name}」（未删除硬盘文件与原网页会话）。`);
    } else {
      deps.showToast(`已移除「${group.name}」的本地会话记录（未删除原网页会话）。`);
    }
  } else if (group.isAuthorized && group.workspaceId && deps.controller.revokeWorkspace) {
    await deps.controller.revokeWorkspace(group.workspaceId);
    cleanupLocalUi();
    deps.showToast(`已撤销项目「${group.name}」的本地授权（未删除硬盘文件）。`);
  } else {
    throw new Error('当前环境暂不支持删除项目文件夹。');
  }
}

export function performDeleteProject(
  store: LeftSidebarStore,
  deps: LeftSidebarActionDeps,
  group: SidebarProjectGroup,
  removeLocalSessions: boolean,
): void {
  closeSidebarMenu(store, deps.root);
  void executeDeleteProject(store, deps, group, removeLocalSessions).catch((err) =>
    deps.showToast(err instanceof Error ? err.message : String(err)),
  );
}

export function openEditProjectDialog(
  store: LeftSidebarStore,
  deps: LeftSidebarActionDeps,
  group: SidebarProjectGroup,
): void {
  closeSidebarMenu(store, deps.root);
  if (
    !group.isAuthorized ||
    !group.projectId ||
    !deps.controller.updateProject ||
    !deps.controller.pickFolderOnly
  ) {
    deps.showToast('当前项目暂不支持编辑源文件夹。');
    return;
  }
  const existingFolders =
    group.folders.length > 0
      ? group.folders
      : group.workspaceId
        ? [
            {
              workspaceId: group.workspaceId,
              name: group.name,
              displayHint: group.displayHint,
              isPrimary: true,
            },
          ]
        : [];
  store.activeProjectModal?.close();
  store.activeProjectModal = openProjectModal(
    {
      mode: 'edit',
      projectId: group.projectId,
      projectKey: group.projectKey,
      name: group.name,
      folders: existingFolders,
      localSessionCount: group.localSessionCount,
      section: group.section,
    },
    {
      getAvailableWorkspaces: () => deps.getState()?.workspaces ?? [],
      pickFolderOnly: () => deps.controller.pickFolderOnly!(),
      cancelUncommittedFolders: deps.controller.cancelUncommittedFolders,
      async onCreate() {},
      async onUpdate({ projectId, name, folderWorkspaceIds, primaryWorkspaceId }) {
        await deps.controller.updateProject!({
          projectId,
          name,
          folderWorkspaceIds,
          primaryWorkspaceId,
        });
        const nextKey = normalizeProjectKey(name);
        if (nextKey !== group.projectKey) {
          migrateProjectUiKey(store, deps, group.projectKey, nextKey);
        }
        deps.showToast(
          folderWorkspaceIds.length > 1
            ? `已保存项目「${name}」（${folderWorkspaceIds.length} 个源文件夹）。`
            : `已保存项目「${name}」。`,
        );
      },
      async onRemoveProject({ removeLocalSessions }) {
        await executeDeleteProject(store, deps, group, removeLocalSessions);
      },
      onClosed() {
        store.activeProjectModal = null;
      },
    },
    document,
  );
}

export function handleProjectMenuKeyShortcut(
  store: LeftSidebarStore,
  deps: LeftSidebarActionDeps,
  e: KeyboardEvent,
): void {
  if (
    store.openSidebarMenu?.kind !== 'project' ||
    store.openSidebarMenu.confirmDelete ||
    e.ctrlKey ||
    e.metaKey ||
    e.altKey
  ) {
    return;
  }
  const activeTag = (document.activeElement?.tagName ?? '').toLowerCase();
  if (activeTag === 'input' || activeTag === 'textarea') return;
  const grp = store.latestSidebarProjects.get(store.openSidebarMenu.projectKey);
  if (!grp) return;
  const lower = e.key.toLowerCase();
  if (lower === 'p') {
    e.preventDefault();
    closeSidebarMenu(store, deps.root);
    togglePinProject(store, deps, grp.projectKey, grp.name);
  } else if (
    lower === 'e' &&
    grp.isAuthorized &&
    grp.projectId &&
    deps.controller.updateProject &&
    deps.controller.pickFolderOnly
  ) {
    e.preventDefault();
    openEditProjectDialog(store, deps, grp);
  } else if (lower === 'a') {
    e.preventDefault();
    closeSidebarMenu(store, deps.root);
    archiveAllChatsInProject(store, deps, grp);
  }
}
