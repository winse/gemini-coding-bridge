import { createWorkbenchIcon, WorkbenchIconName } from '../icons';
import { el } from '../inspector/dom-helpers';
import { buildConversationShareUrl } from '../sidebar-model';
import {
  archiveAllChatsInProject,
  assignProjectSection,
  closeSidebarMenu,
  closeSidebarSubmenu,
  openEditProjectDialog,
  performDeleteProject,
  performDeleteSession,
  startInlineSessionRename,
  toggleArchiveSession,
  togglePinProject,
  togglePinSession,
  toggleUnreadSession,
} from './actions';
import { LeftSidebarActionDeps, LeftSidebarStore } from './types';

export function positionFloatingMenu(
  menu: HTMLDivElement,
  anchorBtn: HTMLElement,
  opts: { fallbackW?: number; fallbackH?: number; preferRightEdge?: boolean } = {},
): void {
  const r = anchorBtn.getBoundingClientRect();
  const winW = window.innerWidth || document.documentElement?.clientWidth || 1280;
  const winH = window.innerHeight || document.documentElement?.clientHeight || 800;
  const menuW = menu.offsetWidth || opts.fallbackW || 196;
  const menuH = menu.offsetHeight || opts.fallbackH || 220;
  const rawLeft = opts.preferRightEdge ? r.right - menuW : r.left;
  const left = Math.max(8, Math.min(rawLeft, winW - menuW - 8));
  const preferBelow = r.bottom + 6 + menuH <= winH - 8;
  const top = preferBelow ? r.bottom + 6 : Math.max(8, r.top - menuH - 6);
  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(top)}px`;
}

export function positionFloatingSubmenu(
  submenu: HTMLDivElement,
  parentItemEl: HTMLElement,
): void {
  const r = parentItemEl.getBoundingClientRect();
  const winW = window.innerWidth || document.documentElement?.clientWidth || 1280;
  const winH = window.innerHeight || document.documentElement?.clientHeight || 800;
  const subW = submenu.offsetWidth || 184;
  const subH = submenu.offsetHeight || 136;
  const preferRight = r.right + 6 + subW <= winW - 8;
  const left = preferRight ? r.right + 6 : Math.max(8, r.left - subW - 6);
  const top = Math.max(8, Math.min(r.top - 4, winH - subH - 8));
  submenu.style.left = `${Math.round(left)}px`;
  submenu.style.top = `${Math.round(top)}px`;
}

export function renderSidebarMenuPopover(
  store: LeftSidebarStore,
  deps: LeftSidebarActionDeps,
  anchorBtn: HTMLButtonElement,
): void {
  closeSidebarSubmenu(store);
  if (store.sidebarMenuPopoverEl) {
    store.sidebarMenuPopoverEl.remove();
    store.sidebarMenuPopoverEl = null;
  }
  if (!store.openSidebarMenu || !anchorBtn.isConnected) return;

  const menu = el('div', 'wb-sidebar-menu') as HTMLDivElement;
  menu.setAttribute('role', 'menu');

  const mkItem = (
    icon: WorkbenchIconName,
    label: string,
    opts: {
      testid?: string;
      danger?: boolean;
      checked?: boolean;
      shortcut?: string;
      hasSubmenu?: boolean;
      subOpen?: boolean;
      onClick: () => void;
    },
  ): HTMLButtonElement => {
    const btn = el(
      'button',
      `wb-sidebar-menu-item ${opts.danger ? 'is-danger' : ''} ${opts.subOpen ? 'has-sub-open' : ''}`.trim(),
    ) as HTMLButtonElement;
    btn.type = 'button';
    if (opts.testid) btn.dataset.testid = opts.testid;
    btn.setAttribute('role', opts.checked !== undefined ? 'menuitemcheckbox' : 'menuitem');
    if (opts.checked !== undefined) btn.setAttribute('aria-checked', String(opts.checked));
    if (opts.hasSubmenu) {
      btn.setAttribute('aria-haspopup', 'menu');
      btn.setAttribute('aria-expanded', String(Boolean(opts.subOpen)));
    }
    btn.append(
      createWorkbenchIcon(icon, 'wb-svg-icon wb-sidebar-menu-icon'),
      el('span', 'wb-sidebar-menu-label', label),
    );
    if (opts.shortcut) {
      btn.appendChild(el('span', 'wb-sidebar-menu-kbd', opts.shortcut));
    }
    if (opts.checked) {
      btn.appendChild(createWorkbenchIcon('check', 'wb-svg-icon wb-sidebar-menu-check'));
    }
    if (opts.hasSubmenu) {
      btn.appendChild(createWorkbenchIcon('chevron-right', 'wb-svg-icon wb-sidebar-menu-arrow'));
    }
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      opts.onClick();
    });
    return btn;
  };

  const showSubmenu = (
    triggerBtn: HTMLButtonElement,
    testid: string,
    populate: (sub: HTMLDivElement) => void,
  ): void => {
    closeSidebarSubmenu(store);
    const sub = el('div', 'wb-sidebar-menu wb-sidebar-submenu') as HTMLDivElement;
    sub.setAttribute('role', 'menu');
    sub.dataset.testid = testid;
    populate(sub);
    document.body.appendChild(sub);
    store.sidebarSubmenuEl = sub;
    triggerBtn.classList.add('has-sub-open');
    triggerBtn.setAttribute('aria-expanded', 'true');
    positionFloatingSubmenu(sub, triggerBtn);
  };

  let deferredSubmenu: (() => void) | null = null;
  const addDivider = () => menu.appendChild(el('div', 'wb-sidebar-menu-divider'));

  if (store.openSidebarMenu.kind === 'session') {
    const sessionMenuState = store.openSidebarMenu;
    const item = store.latestSidebarSessionItems.get(sessionMenuState.compositeKey);
    if (!item) {
      closeSidebarMenu(store, deps.root);
      return;
    }
    menu.dataset.testid = 'wb-sidebar-item-menu';

    menu.appendChild(
      mkItem('pencil', '重命名', {
        testid: 'wb-sidebar-menu-rename',
        onClick: () => startInlineSessionRename(store, deps, item),
      }),
    );
    menu.appendChild(
      mkItem('pin', item.isPinned ? '取消置顶' : '置顶此会话', {
        testid: 'wb-sidebar-menu-pin',
        onClick: () => {
          closeSidebarMenu(store, deps.root);
          togglePinSession(store, deps, item);
        },
      }),
    );
    if (item.projectKey && item.projectName) {
      const projKey = item.projectKey;
      const projName = item.projectName;
      const projPinned = store.pinnedProjects.has(projKey);
      menu.appendChild(
        mkItem('pin', projPinned ? '取消置顶项目' : '置顶整个项目', {
          testid: 'wb-sidebar-menu-pin-project',
          onClick: () => {
            closeSidebarMenu(store, deps.root);
            togglePinProject(store, deps, projKey, projName);
          },
        }),
      );
    }
    menu.appendChild(
      mkItem('mark-unread', item.isUnread ? '标为已读' : '标为未读', {
        testid: 'wb-sidebar-menu-unread',
        onClick: () => {
          closeSidebarMenu(store, deps.root);
          toggleUnreadSession(store, deps, item);
        },
      }),
    );

    addDivider();

    const shareUrl = buildConversationShareUrl(item.platform, item.conversationKey, item.route);
    menu.appendChild(
      mkItem('share', '分享会话', {
        testid: 'wb-sidebar-menu-share',
        onClick: () => {
          closeSidebarMenu(store, deps.root);
          if (item.hasNativeEntry && deps.controller.nativeSidebarAction) {
            void deps.controller
              .nativeSidebarAction({
                platform: item.platform,
                conversationKey: item.conversationKey,
                action: 'share',
                titleHint: item.title,
              })
              .then((res) => {
                if (res?.syncedNative) {
                  deps.showToast('已在原网页打开分享对话窗口。');
                } else {
                  void navigator.clipboard?.writeText(shareUrl);
                  deps.showToast('已复制会话链接到剪贴板。');
                }
              })
              .catch(() => {
                void navigator.clipboard?.writeText(shareUrl);
                deps.showToast('已复制会话链接到剪贴板。');
              });
          } else {
            void navigator.clipboard?.writeText(shareUrl);
            deps.showToast('已复制会话链接到剪贴板。');
          }
        },
      }),
    );
    menu.appendChild(
      mkItem('copy', '复制标题', {
        testid: 'wb-sidebar-menu-copy-title',
        onClick: () => {
          closeSidebarMenu(store, deps.root);
          void navigator.clipboard?.writeText(item.title);
          deps.showToast('已复制会话标题。');
        },
      }),
    );
    menu.appendChild(
      mkItem('link', '复制链接', {
        testid: 'wb-sidebar-menu-copy-link',
        onClick: () => {
          closeSidebarMenu(store, deps.root);
          void navigator.clipboard?.writeText(shareUrl);
          deps.showToast('已复制会话链接。');
        },
      }),
    );
    menu.appendChild(
      mkItem('external-link', '在新页面打开', {
        testid: 'wb-sidebar-menu-open-new-tab',
        onClick: () => {
          closeSidebarMenu(store, deps.root);
          if (deps.controller.switchConversation) {
            void deps.controller
              .switchConversation({
                platform: item.platform,
                conversationKey: item.conversationKey,
                route: item.route,
                openInNewTab: true,
              })
              .catch((err) => deps.showToast(err instanceof Error ? err.message : String(err)));
          } else {
            window.open(shareUrl, '_blank', 'noopener');
          }
        },
      }),
    );
    if (item.platform === 'gemini' && item.hasNativeEntry && deps.controller.nativeSidebarAction) {
      menu.appendChild(
        mkItem('notebook', '添加到 Notebook', {
          testid: 'wb-sidebar-menu-notebook',
          onClick: () => {
            closeSidebarMenu(store, deps.root);
            void deps.controller
              .nativeSidebarAction!({
                platform: item.platform,
                conversationKey: item.conversationKey,
                action: 'add_to_notebook',
                titleHint: item.title,
              })
              .then((res) => {
                deps.showToast(
                  res?.syncedNative
                    ? '已在 Gemini 网页触发「添加到 Notebook」。'
                    : (res?.reason ?? '当前页面未找到「添加到 Notebook」菜单项。'),
                );
              })
              .catch((err) => deps.showToast(err instanceof Error ? err.message : String(err)));
          },
        }),
      );
    }

    addDivider();

    menu.appendChild(
      mkItem('archive', item.isArchived ? '取消归档' : '归档', {
        testid: 'wb-sidebar-menu-archive',
        onClick: () => {
          closeSidebarMenu(store, deps.root);
          toggleArchiveSession(store, deps, item);
        },
      }),
    );

    if (sessionMenuState.confirmDelete) {
      const confirmBox = el('div', 'wb-sidebar-delete-confirm');
      confirmBox.dataset.testid = 'wb-sidebar-delete-confirm';
      confirmBox.appendChild(
        el(
          'div',
          'wb-sidebar-delete-hint',
          item.hasLocalCheckpoint && item.hasNativeEntry
            ? '确认删除此会话？'
            : item.hasNativeEntry && !item.hasLocalCheckpoint
              ? '将在原网页删除此会话'
              : '确认移除本地会话记录？',
        ),
      );
      const btnRow = el('div', 'wb-sidebar-delete-btns');
      if (item.hasLocalCheckpoint) {
        const localBtn = el(
          'button',
          'wb-sidebar-confirm-btn danger',
          item.hasNativeEntry ? '仅删本地' : '确认删除',
        ) as HTMLButtonElement;
        localBtn.type = 'button';
        localBtn.dataset.testid = 'wb-sidebar-confirm-delete-local';
        localBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          performDeleteSession(store, deps, item, false);
        });
        btnRow.appendChild(localBtn);
      }
      if (item.hasNativeEntry) {
        const nativeBtn = el(
          'button',
          'wb-sidebar-confirm-btn danger',
          item.hasLocalCheckpoint ? '同步删网页' : '确认删除',
        ) as HTMLButtonElement;
        nativeBtn.type = 'button';
        nativeBtn.dataset.testid = 'wb-sidebar-confirm-delete-native';
        nativeBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          performDeleteSession(store, deps, item, true);
        });
        btnRow.appendChild(nativeBtn);
      }
      const cancelBtn = el('button', 'wb-sidebar-confirm-btn', '取消') as HTMLButtonElement;
      cancelBtn.type = 'button';
      cancelBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        store.openSidebarMenu = {
          kind: 'session',
          compositeKey: item.compositeKey,
          confirmDelete: false,
        };
        renderSidebarMenuPopover(store, deps, anchorBtn);
      });
      btnRow.appendChild(cancelBtn);
      confirmBox.appendChild(btnRow);
      menu.appendChild(confirmBox);
    } else {
      menu.appendChild(
        mkItem('trash', '删除', {
          testid: 'wb-sidebar-menu-delete',
          danger: true,
          onClick: () => {
            store.openSidebarMenu = {
              kind: 'session',
              compositeKey: item.compositeKey,
              confirmDelete: true,
            };
            renderSidebarMenuPopover(store, deps, anchorBtn);
          },
        }),
      );
    }
  } else if (store.openSidebarMenu.kind === 'project') {
    const projectMenuState = store.openSidebarMenu;
    const group = store.latestSidebarProjects.get(projectMenuState.projectKey);
    if (!group) {
      closeSidebarMenu(store, deps.root);
      return;
    }
    menu.dataset.testid = 'wb-sidebar-project-menu';
    const pinItem = mkItem('pin', group.isPinned ? '取消置顶' : '置顶', {
      testid: 'wb-sidebar-project-menu-pin',
      shortcut: 'P',
      onClick: () => {
        closeSidebarMenu(store, deps.root);
        togglePinProject(store, deps, group.projectKey, group.name);
      },
    });
    pinItem.addEventListener('mouseenter', () => closeSidebarSubmenu(store));
    menu.appendChild(pinItem);

    if (
      group.isAuthorized &&
      group.projectId &&
      deps.controller.updateProject &&
      deps.controller.pickFolderOnly
    ) {
      const editItem = mkItem('settings', '编辑项目', {
        testid: 'wb-sidebar-project-menu-edit',
        shortcut: 'E',
        onClick: () => openEditProjectDialog(store, deps, group),
      });
      editItem.addEventListener('mouseenter', () => closeSidebarSubmenu(store));
      menu.appendChild(editItem);
    }

    addDivider();

    const openSectionSub = (secBtn: HTMLButtonElement) => {
      const allSectionNames = Array.from(
        new Set<string>([
          ...store.projectSections,
          ...Array.from(store.latestSidebarProjects.values())
            .map((g) => g.section)
            .filter((s): s is string => Boolean(s)),
        ]),
      );
      showSubmenu(secBtn, 'wb-sidebar-section-submenu', (sub) => {
        sub.appendChild(
          mkItem('folder', '无分组', {
            testid: 'wb-sidebar-section-none',
            checked: !group.section,
            onClick: () => {
              closeSidebarMenu(store, deps.root);
              assignProjectSection(store, deps, group, null);
            },
          }),
        );
        for (const secName of allSectionNames) {
          sub.appendChild(
            mkItem('list', secName, {
              checked: group.section === secName,
              onClick: () => {
                closeSidebarMenu(store, deps.root);
                assignProjectSection(store, deps, group, secName);
              },
            }),
          );
        }
        sub.appendChild(el('div', 'wb-sidebar-menu-divider'));
        const createRow = el('div', 'wb-sidebar-section-add');
        const secInput = el('input', 'wb-sidebar-section-input') as HTMLInputElement;
        secInput.type = 'text';
        secInput.dataset.testid = 'wb-sidebar-section-input';
        secInput.placeholder = '新建分组名…';
        secInput.maxLength = 48;
        secInput.addEventListener('click', (e) => e.stopPropagation());
        const commitNewSec = () => {
          const val = secInput.value.replace(/\s+/g, ' ').trim();
          if (!val) return;
          closeSidebarMenu(store, deps.root);
          assignProjectSection(store, deps, group, val);
        };
        secInput.addEventListener('keydown', (e) => {
          e.stopPropagation();
          if (e.key === 'Enter' && !e.isComposing) {
            e.preventDefault();
            commitNewSec();
          } else if (e.key === 'Escape') {
            closeSidebarSubmenu(store);
          }
        });
        const okBtn = el('button', 'wb-sidebar-confirm-btn', '添加') as HTMLButtonElement;
        okBtn.type = 'button';
        okBtn.dataset.testid = 'wb-sidebar-section-add-btn';
        okBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          commitNewSec();
        });
        createRow.append(secInput, okBtn);
        sub.appendChild(createRow);
      });
    };

    const sectionBtn = mkItem('list', '分组', {
      testid: 'wb-sidebar-project-menu-section',
      hasSubmenu: true,
      subOpen: projectMenuState.openSubmenu === 'section',
      onClick: () => {
        store.openSidebarMenu = {
          kind: 'project',
          projectKey: group.projectKey,
          openSubmenu: 'section',
        };
        openSectionSub(sectionBtn);
      },
    });
    sectionBtn.addEventListener('mouseenter', () => {
      if (store.openSidebarMenu?.kind === 'project') {
        store.openSidebarMenu.openSubmenu = 'section';
      }
      openSectionSub(sectionBtn);
    });
    menu.appendChild(sectionBtn);
    if (projectMenuState.openSubmenu === 'section') {
      deferredSubmenu = () => openSectionSub(sectionBtn);
    }

    addDivider();

    const archiveAllItem = mkItem('archive', '归档会话', {
      testid: 'wb-sidebar-project-menu-archive-all',
      shortcut: 'A',
      onClick: () => {
        closeSidebarMenu(store, deps.root);
        archiveAllChatsInProject(store, deps, group);
      },
    });
    archiveAllItem.addEventListener('mouseenter', () => closeSidebarSubmenu(store));
    menu.appendChild(archiveAllItem);

    addDivider();

    if (projectMenuState.confirmDelete) {
      const confirmBox = el('div', 'wb-sidebar-delete-confirm');
      confirmBox.dataset.testid = 'wb-sidebar-project-delete-confirm';
      const localCount = group.localSessionCount;
      confirmBox.appendChild(
        el(
          'div',
          'wb-sidebar-delete-hint',
          group.isAuthorized && localCount > 0
            ? `含 ${localCount} 条本地记录（不删硬盘文件与网页会话）`
            : group.isAuthorized
              ? '确认移除此项目？（不删硬盘文件）'
              : `确认清理 ${localCount} 条本地记录？（不删网页会话）`,
        ),
      );
      const btnRow = el('div', 'wb-sidebar-delete-btns');
      const confirmAllBtn = el(
        'button',
        'wb-sidebar-confirm-btn danger',
        group.isAuthorized && localCount > 0 ? '删除并清记录' : '确认移除',
      ) as HTMLButtonElement;
      confirmAllBtn.type = 'button';
      confirmAllBtn.dataset.testid = 'wb-sidebar-project-confirm-delete-all';
      confirmAllBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        performDeleteProject(store, deps, group, true);
      });
      btnRow.appendChild(confirmAllBtn);

      if (group.isAuthorized && localCount > 0) {
        const revokeOnlyBtn = el(
          'button',
          'wb-sidebar-confirm-btn',
          '仅撤销授权',
        ) as HTMLButtonElement;
        revokeOnlyBtn.type = 'button';
        revokeOnlyBtn.dataset.testid = 'wb-sidebar-project-confirm-revoke-only';
        revokeOnlyBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          performDeleteProject(store, deps, group, false);
        });
        btnRow.appendChild(revokeOnlyBtn);
      }

      const cancelBtn = el('button', 'wb-sidebar-confirm-btn', '取消') as HTMLButtonElement;
      cancelBtn.type = 'button';
      cancelBtn.dataset.testid = 'wb-sidebar-project-confirm-cancel';
      cancelBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        store.openSidebarMenu = {
          kind: 'project',
          projectKey: group.projectKey,
          confirmDelete: false,
        };
        renderSidebarMenuPopover(store, deps, anchorBtn);
      });
      btnRow.appendChild(cancelBtn);
      confirmBox.appendChild(btnRow);
      menu.appendChild(confirmBox);
    } else {
      const delItem = mkItem('x', group.isAuthorized ? '移除项目' : '移除本地记录', {
        testid: 'wb-sidebar-project-menu-delete',
        danger: true,
        onClick: () => {
          store.openSidebarMenu = {
            kind: 'project',
            projectKey: group.projectKey,
            confirmDelete: true,
          };
          renderSidebarMenuPopover(store, deps, anchorBtn);
        },
      });
      delItem.addEventListener('mouseenter', () => closeSidebarSubmenu(store));
      menu.appendChild(delItem);
    }
  } else {
    const filterState = store.openSidebarMenu;
    menu.dataset.testid = 'wb-sidebar-filter-menu';

    const openOrganizeSub = (trigger: HTMLButtonElement) => {
      showSubmenu(trigger, 'wb-sidebar-organize-submenu', (sub) => {
        sub.appendChild(
          mkItem('folder', '按项目分组', {
            testid: 'wb-sidebar-org-project',
            checked: store.sidebarOrganize === 'project',
            onClick: () => {
              store.sidebarOrganize = 'project';
              deps.persistUiState({ saveVisibility: false });
              closeSidebarMenu(store, deps.root);
              deps.render();
            },
          }),
        );
        sub.appendChild(
          mkItem('monitor', '按通道分组', {
            testid: 'wb-sidebar-org-connection',
            checked: store.sidebarOrganize === 'connection',
            onClick: () => {
              store.sidebarOrganize = 'connection';
              deps.persistUiState({ saveVisibility: false });
              closeSidebarMenu(store, deps.root);
              deps.render();
            },
          }),
        );
        sub.appendChild(
          mkItem('list', '单一列表', {
            testid: 'wb-sidebar-org-list',
            checked: store.sidebarOrganize === 'list',
            onClick: () => {
              store.sidebarOrganize = 'list';
              deps.persistUiState({ saveVisibility: false });
              closeSidebarMenu(store, deps.root);
              deps.render();
            },
          }),
        );
      });
    };

    const openSortSub = (trigger: HTMLButtonElement) => {
      showSubmenu(trigger, 'wb-sidebar-sort-submenu', (sub) => {
        sub.appendChild(
          mkItem('calendar', '最近更新', {
            testid: 'wb-sidebar-sort-recent',
            checked: store.sidebarSort === 'recent',
            onClick: () => {
              store.sidebarSort = 'recent';
              deps.persistUiState({ saveVisibility: false });
              closeSidebarMenu(store, deps.root);
              deps.render();
            },
          }),
        );
        sub.appendChild(
          mkItem('grip-vertical', '手动排序', {
            testid: 'wb-sidebar-sort-manual',
            checked: store.sidebarSort === 'manual',
            onClick: () => {
              store.sidebarSort = 'manual';
              deps.persistUiState({ saveVisibility: false });
              closeSidebarMenu(store, deps.root);
              deps.render();
              deps.showToast('已切换为手动排序，可拖动会话调整顺序。');
            },
          }),
        );
      });
    };

    const orgBtn = mkItem('sidebar-panel', '侧边栏分组', {
      testid: 'wb-sidebar-menu-organize',
      hasSubmenu: true,
      subOpen: filterState.openSubmenu === 'organize',
      onClick: () => {
        store.openSidebarMenu = { kind: 'filter', openSubmenu: 'organize' };
        openOrganizeSub(orgBtn);
      },
    });
    orgBtn.addEventListener('mouseenter', () => {
      if (store.openSidebarMenu?.kind === 'filter') store.openSidebarMenu.openSubmenu = 'organize';
      openOrganizeSub(orgBtn);
    });
    menu.appendChild(orgBtn);

    const sortBtn = mkItem('arrow-up-down', '会话排序', {
      testid: 'wb-sidebar-menu-sort',
      hasSubmenu: true,
      subOpen: filterState.openSubmenu === 'sort',
      onClick: () => {
        store.openSidebarMenu = { kind: 'filter', openSubmenu: 'sort' };
        openSortSub(sortBtn);
      },
    });
    sortBtn.addEventListener('mouseenter', () => {
      if (store.openSidebarMenu?.kind === 'filter') store.openSidebarMenu.openSubmenu = 'sort';
      openSortSub(sortBtn);
    });
    menu.appendChild(sortBtn);

    if (filterState.openSubmenu === 'organize') {
      deferredSubmenu = () => openOrganizeSub(orgBtn);
    } else if (filterState.openSubmenu === 'sort') {
      deferredSubmenu = () => openSortSub(sortBtn);
    }

    addDivider();
    const archivedItem = mkItem(
      'archive',
      store.latestArchivedCount > 0 ? `显示已归档 (${store.latestArchivedCount})` : '显示已归档',
      {
        testid: 'wb-sidebar-filter-archived',
        checked: store.showArchivedSessions,
        onClick: () => {
          store.showArchivedSessions = !store.showArchivedSessions;
          deps.persistUiState({ saveVisibility: false });
          closeSidebarMenu(store, deps.root);
          deps.render();
        },
      },
    );
    archivedItem.addEventListener('mouseenter', () => closeSidebarSubmenu(store));
    menu.appendChild(archivedItem);

    if (store.sidebarOrganize !== 'list') {
      addDivider();
      const expAll = mkItem('chevron-down', '展开全部', {
        onClick: () => {
          store.collapsedProjects.clear();
          deps.persistUiState({ saveVisibility: false });
          closeSidebarMenu(store, deps.root);
          deps.render();
        },
      });
      expAll.addEventListener('mouseenter', () => closeSidebarSubmenu(store));
      menu.appendChild(expAll);

      const colAll = mkItem('chevron-right', '收起全部', {
        onClick: () => {
          if (store.sidebarOrganize === 'connection') {
            store.collapsedProjects.add('conn:gemini');
            store.collapsedProjects.add('conn:aistudio');
          } else {
            for (const pk of store.latestSidebarProjects.keys()) {
              store.collapsedProjects.add(pk);
            }
          }
          deps.persistUiState({ saveVisibility: false });
          closeSidebarMenu(store, deps.root);
          deps.render();
        },
      });
      colAll.addEventListener('mouseenter', () => closeSidebarSubmenu(store));
      menu.appendChild(colAll);
    }
  }

  document.body.appendChild(menu);
  store.sidebarMenuPopoverEl = menu;
  anchorBtn.setAttribute('aria-expanded', 'true');
  anchorBtn.classList.add('active');
  anchorBtn.closest('.wb-sidebar-item, .wb-sidebar-project-head')?.classList.add('menu-open');

  positionFloatingMenu(menu, anchorBtn, {
    fallbackW: 204,
    fallbackH:
      store.openSidebarMenu.kind === 'session'
        ? 300
        : store.openSidebarMenu.kind === 'project'
          ? store.openSidebarMenu.confirmDelete
            ? 260
            : 210
          : 184,
    preferRightEdge: false,
  });
  if (deferredSubmenu) {
    deferredSubmenu();
  }
}

export function reanchorOpenSidebarMenu(
  store: LeftSidebarStore,
  deps: LeftSidebarActionDeps,
  shouldRebuildLeftPane: boolean,
): void {
  if (store.openSidebarMenu === null) return;
  let anchor: HTMLButtonElement | null = null;
  if (store.openSidebarMenu.kind === 'filter') {
    anchor = deps.root.querySelector<HTMLButtonElement>('[data-testid="wb-sidebar-filter-btn"]');
  } else if (store.openSidebarMenu.kind === 'project') {
    const pk = store.openSidebarMenu.projectKey;
    anchor =
      Array.from(
        deps.root.querySelectorAll<HTMLButtonElement>('[data-testid="wb-sidebar-project-more"]'),
      ).find((b) => b.dataset.projectKey === pk) ?? null;
  } else {
    const sk = store.openSidebarMenu.compositeKey;
    anchor =
      Array.from(
        deps.root.querySelectorAll<HTMLButtonElement>('[data-testid="wb-sidebar-item-more"]'),
      ).find((b) => b.dataset.sessionKey === sk) ?? null;
  }
  if (anchor) {
    if (
      shouldRebuildLeftPane ||
      !store.sidebarMenuPopoverEl ||
      !store.sidebarMenuPopoverEl.isConnected
    ) {
      renderSidebarMenuPopover(store, deps, anchor);
    }
  } else {
    closeSidebarMenu(store, deps.root);
  }
}
