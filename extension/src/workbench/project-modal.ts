import { WorkspaceSummary } from '../native/client';
import { ProjectFolderRef } from '../storage/projects';
import { createWorkbenchIcon } from './icons';

export interface ProjectModalInitialEdit {
  mode: 'edit';
  projectId: string;
  projectKey: string;
  name: string;
  folders: ProjectFolderRef[];
  localSessionCount: number;
  section?: string;
}

export interface ProjectModalInitialCreate {
  mode: 'create';
  defaultName?: string;
}

export type ProjectModalInit = ProjectModalInitialCreate | ProjectModalInitialEdit;

export interface ProjectModalCallbacks {
  getAvailableWorkspaces(): readonly WorkspaceSummary[];
  pickFolderOnly(): Promise<{ workspace: WorkspaceSummary; alreadyAuthorized: boolean }>;
  cancelUncommittedFolders?(workspaceIds: string[]): Promise<void>;
  onCreate(params: {
    name: string;
    folderWorkspaceIds: string[];
    primaryWorkspaceId: string;
  }): Promise<void>;
  onUpdate(params: {
    projectId: string;
    name: string;
    folderWorkspaceIds: string[];
    primaryWorkspaceId: string;
  }): Promise<void>;
  onRemoveProject?(params: {
    projectId: string;
    projectKey: string;
    name: string;
    primaryWorkspaceId: string | null;
    localSessionCount: number;
    removeLocalSessions: boolean;
  }): Promise<void>;
  onNotify?(message: string): void;
  onClosed?(): void;
}

export interface ProjectModalHandle {
  close(opts?: { keepUncommitted?: boolean }): void;
  isOpen(): boolean;
}

function mkEl<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/**
 * Pure native-DOM modal (zero `innerHTML`) for creating and editing multi-folder local projects.
 */
export function openProjectModal(
  init: ProjectModalInit,
  callbacks: ProjectModalCallbacks,
  doc: Document = document,
): ProjectModalHandle {
  let closed = false;
  let busy = false;
  let pickerMenuOpen = false;
  let confirmRemoveMode = false;
  let errorText: string | null = null;
  let nameTouched = init.mode === 'edit' && Boolean(init.name.trim());
  let nameValue = init.mode === 'edit' ? init.name : (init.defaultName ?? '');

  interface DraftFolder {
    workspaceId: string;
    name: string;
    displayHint?: string;
  }

  let folders: DraftFolder[] =
    init.mode === 'edit'
      ? init.folders.map((f) => ({
          workspaceId: f.workspaceId,
          name: f.name,
          ...(f.displayHint ? { displayHint: f.displayHint } : {}),
        }))
      : [];
  let primaryWorkspaceId: string | null =
    init.mode === 'edit'
      ? (init.folders.find((f) => f.isPrimary)?.workspaceId ??
        init.folders[0]?.workspaceId ??
        null)
      : null;

  /** Newly picked workspaces not yet committed to a project; revoked cleanly on Cancel. */
  const uncommittedPickedIds = new Set<string>();

  const backdrop = mkEl(doc, 'div', 'wb-proj-modal-backdrop');
  backdrop.dataset.testid =
    init.mode === 'create' ? 'wb-create-project-modal' : 'wb-edit-project-modal';
  backdrop.setAttribute('role', 'dialog');
  backdrop.setAttribute('aria-modal', 'true');
  backdrop.setAttribute(
    'aria-label',
    init.mode === 'create' ? '新建项目' : `编辑项目 ${init.name}`,
  );

  const dialog = mkEl(doc, 'div', 'wb-proj-modal');
  backdrop.appendChild(dialog);

  const close = (opts?: { keepUncommitted?: boolean }) => {
    if (closed) return;
    closed = true;
    doc.removeEventListener('keydown', onKeyDown, true);
    backdrop.remove();
    if (!opts?.keepUncommitted && uncommittedPickedIds.size > 0) {
      const ids = Array.from(uncommittedPickedIds);
      uncommittedPickedIds.clear();
      void callbacks.cancelUncommittedFolders?.(ids).catch(() => undefined);
    }
    callbacks.onClosed?.();
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (closed) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      if (pickerMenuOpen) {
        pickerMenuOpen = false;
        renderModal();
        return;
      }
      if (confirmRemoveMode) {
        confirmRemoveMode = false;
        renderModal();
        return;
      }
      if (!busy) close();
    }
  };

  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop && !busy) {
      close();
    }
  });

  function addDraftFolder(ws: WorkspaceSummary, isFreshPick: boolean): void {
    if (isFreshPick) {
      uncommittedPickedIds.add(ws.workspaceId);
    }
    if (folders.some((f) => f.workspaceId === ws.workspaceId)) {
      errorText = `文件夹「${ws.name}」已在当前项目中。`;
      renderModal();
      return;
    }
    errorText = null;
    folders = [
      ...folders,
      {
        workspaceId: ws.workspaceId,
        name: ws.name,
        ...(ws.displayHint ? { displayHint: ws.displayHint } : {}),
      },
    ];
    if (!primaryWorkspaceId) {
      primaryWorkspaceId = ws.workspaceId;
    }
    if (!nameTouched && !nameValue.trim()) {
      nameValue = ws.name;
    }
    pickerMenuOpen = false;
    renderModal();
  }

  async function handlePickNativeFolder(): Promise<void> {
    if (busy) return;
    busy = true;
    errorText = null;
    pickerMenuOpen = false;
    renderModal();
    try {
      const res = await callbacks.pickFolderOnly();
      if (closed) {
        if (!res.alreadyAuthorized) {
          void callbacks.cancelUncommittedFolders?.([res.workspace.workspaceId]).catch(() => undefined);
        }
        return;
      }
      addDraftFolder(res.workspace, !res.alreadyAuthorized);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/cancel|取消|USER_REJECTED/i.test(msg)) {
        errorText = msg;
      }
    } finally {
      busy = false;
      if (!closed) renderModal();
    }
  }

  function handleRemoveFolder(workspaceId: string): void {
    if (busy) return;
    const next = folders.filter((f) => f.workspaceId !== workspaceId);
    if (init.mode === 'edit' && next.length === 0) {
      errorText = '项目至少需要保留 1 个源文件夹；若要移除请点击左下角「移除本地项目」。';
      renderModal();
      return;
    }
    folders = next;
    errorText = null;
    if (primaryWorkspaceId === workspaceId) {
      primaryWorkspaceId = folders[0]?.workspaceId ?? null;
    }
    renderModal();
  }

  function handlePromotePrimary(workspaceId: string): void {
    if (busy || primaryWorkspaceId === workspaceId) return;
    const target = folders.find((f) => f.workspaceId === workspaceId);
    if (!target) return;
    primaryWorkspaceId = workspaceId;
    folders = [target, ...folders.filter((f) => f.workspaceId !== workspaceId)];
    errorText = null;
    renderModal();
  }

  async function handleSubmit(): Promise<void> {
    if (busy) return;
    const trimmedName = nameValue.replace(/\s+/g, ' ').trim();
    if (!trimmedName) {
      errorText = '请输入项目名称。';
      renderModal();
      return;
    }
    if (folders.length === 0) {
      errorText = '请至少添加一个本地源文件夹。';
      renderModal();
      return;
    }
    const resolvedPrimary =
      primaryWorkspaceId && folders.some((f) => f.workspaceId === primaryWorkspaceId)
        ? primaryWorkspaceId
        : folders[0]!.workspaceId;
    const orderedIds = [
      resolvedPrimary,
      ...folders.map((f) => f.workspaceId).filter((id) => id !== resolvedPrimary),
    ];

    busy = true;
    errorText = null;
    renderModal();
    try {
      if (init.mode === 'create') {
        await callbacks.onCreate({
          name: trimmedName,
          folderWorkspaceIds: orderedIds,
          primaryWorkspaceId: resolvedPrimary,
        });
      } else {
        await callbacks.onUpdate({
          projectId: init.projectId,
          name: trimmedName,
          folderWorkspaceIds: orderedIds,
          primaryWorkspaceId: resolvedPrimary,
        });
      }
      // Revoke any freshly picked folders that the user added then removed before saving
      const leftover = Array.from(uncommittedPickedIds).filter((id) => !orderedIds.includes(id));
      uncommittedPickedIds.clear();
      if (leftover.length > 0) {
        void callbacks.cancelUncommittedFolders?.(leftover).catch(() => undefined);
      }
      close({ keepUncommitted: true });
    } catch (err) {
      errorText = err instanceof Error ? err.message : String(err);
      busy = false;
      if (!closed) renderModal();
    }
  }

  async function handleConfirmRemoveProject(removeLocalSessions: boolean): Promise<void> {
    if (busy || init.mode !== 'edit' || !callbacks.onRemoveProject) return;
    busy = true;
    errorText = null;
    renderModal();
    try {
      await callbacks.onRemoveProject({
        projectId: init.projectId,
        projectKey: init.projectKey,
        name: init.name,
        primaryWorkspaceId,
        localSessionCount: init.localSessionCount,
        removeLocalSessions,
      });
      close();
    } catch (err) {
      errorText = err instanceof Error ? err.message : String(err);
      busy = false;
      confirmRemoveMode = false;
      if (!closed) renderModal();
    }
  }

  function getReusableExistingWorkspaces(): WorkspaceSummary[] {
    const addedSet = new Set(folders.map((f) => f.workspaceId));
    return callbacks
      .getAvailableWorkspaces()
      .filter((w) => !addedSet.has(w.workspaceId) && !uncommittedPickedIds.has(w.workspaceId));
  }

  function renderModal(opts?: { focusName?: boolean }): void {
    const activeInput = dialog.querySelector<HTMLInputElement>('[data-testid="wb-project-modal-name"]');
    const hadNameFocus = Boolean(activeInput && doc.activeElement === activeInput);
    const selStart = activeInput?.selectionStart ?? null;
    const selEnd = activeInput?.selectionEnd ?? null;

    dialog.replaceChildren();

    // Header
    const header = mkEl(doc, 'div', 'wb-proj-modal-header');
    header.appendChild(
      mkEl(doc, 'h2', 'wb-proj-modal-title', init.mode === 'create' ? '新建项目' : '编辑项目'),
    );
    const closeBtn = mkEl(doc, 'button', 'wb-proj-modal-close');
    closeBtn.type = 'button';
    closeBtn.dataset.testid = 'wb-project-modal-close';
    closeBtn.title = '关闭';
    closeBtn.setAttribute('aria-label', '关闭');
    closeBtn.disabled = busy;
    closeBtn.appendChild(createWorkbenchIcon('x', 'wb-svg-icon'));
    closeBtn.addEventListener('click', () => close());
    header.appendChild(closeBtn);
    dialog.appendChild(header);

    // Name input with leading folder icon box (matching Screenshots 3 & 5)
    const nameGroup = mkEl(doc, 'div', 'wb-proj-modal-name-box');
    const iconCell = mkEl(doc, 'span', 'wb-proj-modal-name-icon');
    iconCell.appendChild(createWorkbenchIcon('folder', 'wb-svg-icon'));
    const nameInput = mkEl(doc, 'input', 'wb-proj-modal-name-input');
    nameInput.type = 'text';
    nameInput.dataset.testid = 'wb-project-modal-name';
    nameInput.placeholder = '项目名称';
    nameInput.maxLength = 80;
    nameInput.value = nameValue;
    nameInput.disabled = busy;
    nameInput.addEventListener('input', () => {
      nameValue = nameInput.value;
      nameTouched = true;
      errorText = null;
      syncSubmitEnabled();
    });
    nameInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        void handleSubmit();
      }
    });
    nameGroup.append(iconCell, nameInput);
    dialog.appendChild(nameGroup);

    // Section label: Source folders
    const secRow = mkEl(doc, 'div', 'wb-proj-modal-sec-row');
    secRow.appendChild(mkEl(doc, 'span', 'wb-proj-modal-sec-label', '源文件夹'));
    if (folders.length > 1) {
      secRow.appendChild(
        mkEl(
          doc,
          'span',
          'wb-proj-modal-sec-hint',
          `共 ${folders.length} 个目录 · AI 可按 folder 参数跨目录读写`,
        ),
      );
    }
    dialog.appendChild(secRow);

    const reusable = getReusableExistingWorkspaces();

    if (folders.length === 0) {
      // Empty drop-zone card (matching Screenshot 5)
      const emptyCard = mkEl(doc, 'div', 'wb-proj-modal-empty');
      emptyCard.appendChild(mkEl(doc, 'div', 'wb-proj-modal-empty-label', '添加此计算机上的文件夹'));
      const btnRow = mkEl(doc, 'div', 'wb-proj-modal-empty-actions');
      const addBtn = mkEl(doc, 'button', 'wb-proj-modal-pill-btn');
      addBtn.type = 'button';
      addBtn.dataset.testid = 'wb-project-modal-add-folder';
      addBtn.disabled = busy;
      addBtn.append(
        createWorkbenchIcon('folder-plus', 'wb-svg-icon'),
        mkEl(doc, 'span', undefined, busy ? '正在选择…' : '添加文件夹'),
      );
      addBtn.addEventListener('click', () => void handlePickNativeFolder());
      btnRow.appendChild(addBtn);

      if (reusable.length > 0) {
        const pickExistingBtn = mkEl(
          doc,
          'button',
          'wb-proj-modal-pill-btn is-subtle',
          '选择已授权目录 ▾',
        );
        pickExistingBtn.type = 'button';
        pickExistingBtn.dataset.testid = 'wb-project-modal-pick-existing';
        pickExistingBtn.disabled = busy;
        pickExistingBtn.addEventListener('click', () => {
          pickerMenuOpen = !pickerMenuOpen;
          renderModal();
        });
        btnRow.appendChild(pickExistingBtn);
      }
      emptyCard.appendChild(btnRow);

      if (pickerMenuOpen && reusable.length > 0) {
        const list = mkEl(doc, 'div', 'wb-proj-modal-existing-list');
        list.dataset.testid = 'wb-project-modal-existing-list';
        for (const ws of reusable) {
          const opt = mkEl(doc, 'button', 'wb-proj-modal-existing-opt');
          opt.type = 'button';
          opt.dataset.workspaceId = ws.workspaceId;
          opt.title = ws.displayHint || ws.name;
          opt.append(
            createWorkbenchIcon('folder', 'wb-svg-icon wb-sidebar-folder-icon'),
            mkEl(doc, 'span', 'wb-proj-modal-existing-name', ws.name),
            ws.displayHint
              ? mkEl(doc, 'span', 'wb-proj-modal-existing-hint', ws.displayHint)
              : mkEl(doc, 'span'),
          );
          opt.addEventListener('click', () => addDraftFolder(ws, false));
          list.appendChild(opt);
        }
        emptyCard.appendChild(list);
      }
      dialog.appendChild(emptyCard);
    } else {
      // Populated source-folder list card (matching Screenshot 3)
      const listCard = mkEl(doc, 'div', 'wb-proj-modal-folders');
      listCard.dataset.testid = 'wb-project-modal-folders';
      for (const f of folders) {
        const isPrimary = f.workspaceId === primaryWorkspaceId;
        const row = mkEl(doc, 'div', `wb-proj-modal-folder-row ${isPrimary ? 'is-primary' : ''}`.trim());
        row.dataset.testid = 'wb-project-modal-folder-row';
        row.dataset.workspaceId = f.workspaceId;
        row.title = f.displayHint ? `${f.name} (${f.displayHint})` : f.name;

        const left = mkEl(doc, 'div', 'wb-proj-modal-folder-left');
        left.append(
          createWorkbenchIcon('folder', 'wb-svg-icon wb-sidebar-folder-icon'),
          mkEl(doc, 'span', 'wb-proj-modal-folder-name', f.name),
        );

        const right = mkEl(doc, 'div', 'wb-proj-modal-folder-right');
        if (isPrimary) {
          const badge = mkEl(doc, 'span', 'wb-proj-modal-primary-badge', 'Primary');
          badge.dataset.testid = 'wb-project-modal-primary-badge';
          badge.title = '默认主目录';
          right.appendChild(badge);
        } else {
          const setPrimaryBtn = mkEl(doc, 'button', 'wb-proj-modal-set-primary', '设为主目录');
          setPrimaryBtn.type = 'button';
          setPrimaryBtn.dataset.testid = 'wb-project-modal-set-primary';
          setPrimaryBtn.disabled = busy;
          setPrimaryBtn.addEventListener('click', () => handlePromotePrimary(f.workspaceId));
          right.appendChild(setPrimaryBtn);
        }

        const remBtn = mkEl(doc, 'button', 'wb-proj-modal-folder-remove');
        remBtn.type = 'button';
        remBtn.dataset.testid = 'wb-project-modal-folder-remove';
        remBtn.title = `从项目移除 ${f.name}（不删硬盘文件）`;
        remBtn.setAttribute('aria-label', `移除 ${f.name}`);
        remBtn.disabled = busy;
        remBtn.appendChild(createWorkbenchIcon('x', 'wb-svg-icon'));
        remBtn.addEventListener('click', () => handleRemoveFolder(f.workspaceId));
        right.appendChild(remBtn);

        row.append(left, right);
        listCard.appendChild(row);
      }

      // Bottom "Add folder" row inside the card (matching Screenshot 3)
      const addRow = mkEl(doc, 'div', 'wb-proj-modal-add-row');
      const addBtn = mkEl(doc, 'button', 'wb-proj-modal-add-row-btn');
      addBtn.type = 'button';
      addBtn.dataset.testid = 'wb-project-modal-add-folder';
      addBtn.disabled = busy;
      addBtn.append(
        createWorkbenchIcon('folder-plus', 'wb-svg-icon wb-sidebar-folder-icon'),
        mkEl(doc, 'span', undefined, busy ? '正在选择文件夹…' : '添加文件夹'),
      );
      addBtn.addEventListener('click', () => void handlePickNativeFolder());
      addRow.appendChild(addBtn);

      if (reusable.length > 0) {
        const pickExistingBtn = mkEl(
          doc,
          'button',
          'wb-proj-modal-add-existing-link',
          '从已有目录添加 ▾',
        );
        pickExistingBtn.type = 'button';
        pickExistingBtn.dataset.testid = 'wb-project-modal-pick-existing';
        pickExistingBtn.disabled = busy;
        pickExistingBtn.addEventListener('click', () => {
          pickerMenuOpen = !pickerMenuOpen;
          renderModal();
        });
        addRow.appendChild(pickExistingBtn);
      }
      listCard.appendChild(addRow);

      if (pickerMenuOpen && reusable.length > 0) {
        const existingList = mkEl(doc, 'div', 'wb-proj-modal-existing-list in-card');
        existingList.dataset.testid = 'wb-project-modal-existing-list';
        for (const ws of reusable) {
          const opt = mkEl(doc, 'button', 'wb-proj-modal-existing-opt');
          opt.type = 'button';
          opt.dataset.workspaceId = ws.workspaceId;
          opt.title = ws.displayHint || ws.name;
          opt.append(
            createWorkbenchIcon('folder', 'wb-svg-icon wb-sidebar-folder-icon'),
            mkEl(doc, 'span', 'wb-proj-modal-existing-name', ws.name),
            ws.displayHint
              ? mkEl(doc, 'span', 'wb-proj-modal-existing-hint', ws.displayHint)
              : mkEl(doc, 'span'),
          );
          opt.addEventListener('click', () => addDraftFolder(ws, false));
          existingList.appendChild(opt);
        }
        listCard.appendChild(existingList);
      }

      dialog.appendChild(listCard);
    }

    if (errorText) {
      const errEl = mkEl(doc, 'div', 'wb-proj-modal-error', errorText);
      errEl.dataset.testid = 'wb-project-modal-error';
      dialog.appendChild(errEl);
    }

    // Footer
    const footer = mkEl(doc, 'div', 'wb-proj-modal-footer');
    const footerLeft = mkEl(doc, 'div', 'wb-proj-modal-footer-left');
    if (init.mode === 'edit' && callbacks.onRemoveProject) {
      if (confirmRemoveMode) {
        const confirmRow = mkEl(doc, 'div', 'wb-proj-modal-remove-confirm');
        confirmRow.dataset.testid = 'wb-project-modal-remove-confirm';
        const delAllBtn = mkEl(
          doc,
          'button',
          'wb-proj-modal-danger-solid',
          init.localSessionCount > 0 ? '删除并清记录' : '确认移除',
        );
        delAllBtn.type = 'button';
        delAllBtn.dataset.testid = 'wb-project-modal-confirm-remove-all';
        delAllBtn.disabled = busy;
        delAllBtn.title = '不会删除本地硬盘文件与原网页会话';
        delAllBtn.addEventListener('click', () => void handleConfirmRemoveProject(true));
        confirmRow.appendChild(delAllBtn);

        if (init.localSessionCount > 0) {
          const revokeBtn = mkEl(doc, 'button', 'wb-proj-modal-cancel', '仅撤销授权');
          revokeBtn.type = 'button';
          revokeBtn.dataset.testid = 'wb-project-modal-confirm-revoke-only';
          revokeBtn.disabled = busy;
          revokeBtn.addEventListener('click', () => void handleConfirmRemoveProject(false));
          confirmRow.appendChild(revokeBtn);
        }

        const backBtn = mkEl(doc, 'button', 'wb-proj-modal-cancel', '返回');
        backBtn.type = 'button';
        backBtn.disabled = busy;
        backBtn.addEventListener('click', () => {
          confirmRemoveMode = false;
          renderModal();
        });
        confirmRow.appendChild(backBtn);
        footerLeft.appendChild(confirmRow);
      } else {
        const removeBtn = mkEl(doc, 'button', 'wb-proj-modal-danger-soft', '移除本地项目');
        removeBtn.type = 'button';
        removeBtn.dataset.testid = 'wb-project-modal-remove';
        removeBtn.disabled = busy;
        removeBtn.title = '仅从工作台移除，不会删除本地硬盘文件';
        removeBtn.addEventListener('click', () => {
          confirmRemoveMode = true;
          renderModal();
        });
        footerLeft.appendChild(removeBtn);
      }
    }

    const footerRight = mkEl(doc, 'div', 'wb-proj-modal-footer-right');
    const cancelBtn = mkEl(doc, 'button', 'wb-proj-modal-cancel', '取消');
    cancelBtn.type = 'button';
    cancelBtn.dataset.testid = 'wb-project-modal-cancel';
    cancelBtn.disabled = busy;
    cancelBtn.addEventListener('click', () => close());

    const submitBtn = mkEl(
      doc,
      'button',
      'wb-proj-modal-submit',
      busy
        ? '处理中…'
        : init.mode === 'create'
          ? '创建项目'
          : '保存',
    );
    submitBtn.type = 'button';
    submitBtn.dataset.testid = 'wb-project-modal-submit';
    const syncSubmitEnabled = () => {
      submitBtn.disabled = busy || folders.length === 0 || !nameValue.trim();
    };
    syncSubmitEnabled();
    submitBtn.addEventListener('click', () => void handleSubmit());

    footerRight.append(cancelBtn, submitBtn);
    footer.append(footerLeft, footerRight);
    dialog.appendChild(footer);

    if (opts?.focusName || hadNameFocus) {
      nameInput.focus();
      if (hadNameFocus && selStart !== null && selEnd !== null) {
        try {
          nameInput.setSelectionRange(selStart, selEnd);
        } catch {
          // ignore
        }
      }
    }
  }

  doc.body.appendChild(backdrop);
  doc.addEventListener('keydown', onKeyDown, true);
  renderModal({ focusName: init.mode === 'create' });

  return {
    close,
    isOpen: () => !closed,
  };
}
