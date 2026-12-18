// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mountWorkbenchApp, WorkbenchController } from '../entrypoints/workbench/ui';
import { performNativeSidebarAction } from '../src/adapter/common/sidebar-conversations';
import {
  createHostFocusGuard,
  registerHostFocusGuard,
  unregisterHostFocusGuard,
} from '../src/inpage/focus-guard';
import { BridgeDashboardState } from '../src/runtime-messages';
import { WORKBENCH_UI_STATE_STORAGE_KEY } from '../src/workbench/workbench-state';

function setupGeminiSidebar(opts: {
  conversationId: string;
  initialTitle: string;
  onMenuOpen: (overlay: HTMLElement, rowTitleEl: HTMLElement) => void;
}): { rowTitleEl: HTMLElement; overlay: HTMLElement } {
  document.body.innerHTML = `
    <bard-sidenav>
      <div class="conversation-items-container selected">
        <a data-test-id="conversation" class="conversation selected" href="/app/${opts.conversationId}">
          <span class="conversation-title">${opts.initialTitle}</span>
        </a>
        <div class="conversation-actions-container">
          <button id="row-menu-btn" data-test-id="actions-menu-button" aria-haspopup="menu">more_vert</button>
        </div>
      </div>
    </bard-sidenav>
    <div class="cdk-overlay-container"></div>
  `;
  const overlay = document.querySelector<HTMLElement>('.cdk-overlay-container')!;
  const rowTitleEl = document.querySelector<HTMLElement>('.conversation-title')!;
  document.getElementById('row-menu-btn')!.addEventListener('click', () => {
    opts.onMenuOpen(overlay, rowTitleEl);
  });
  return { rowTitleEl, overlay };
}

function makeDashboardState(overrides: Partial<BridgeDashboardState> = {}): BridgeDashboardState {
  return {
    hostConnected: true,
    hostError: null,
    hostInfo: {
      hostName: 'gcb-host',
      hostVersion: '0.2.3',
      protocolVersion: 1,
      os: 'windows',
      arch: 'x64',
      maxFrameBytes: 262144,
      privilegeNotice: 'local',
      capabilities: [],
    },
    workspaces: [
      {
        workspaceId: 'ws-1',
        name: 'gemini-coding-bridge',
        displayHint: 'E:\\winsegit\\gemini-coding-bridge',
        allowSendToGemini: true,
        lastUsedAtMs: 2000,
      },
    ],
    projects: [],
    preferences: {
      mode: 'agent',
      approvalPolicy: 'smart',
      autoSend: true,
      preferredPlatform: 'gemini',
      selectedWorkspaceId: 'ws-1',
      selectedProjectId: null,
      maxConcurrentWorkers: 2,
      agentAllowedCommands: [],
    },
    activeTabGemini: {
      tabId: 11,
      platform: 'gemini',
      conversationKey: 'conv:docs1234',
      conversationTitle: 'Gemini 额度倒计时检查',
      documentId: 'doc-1',
      generating: false,
      hasDraft: false,
      boundToCurrentTab: true,
    },
    checkpoint: {
      sessionId: 'sess-1',
      platform: 'gemini',
      title: 'docs目录整理一下',
      projectName: 'gemini-coding-bridge',
      os: 'windows',
      mode: 'agent',
      autoSend: true,
      state: 'PAUSED',
      round: 3,
      maxRounds: 0,
      requestId: 'r3',
      pendingOutboundText: null,
      pendingNextRequestId: null,
      pendingNextRound: null,
      pendingApproval: null,
      activeJobId: null,
      operations: [],
      currentActivity: '等待确认',
      recentSummary: '',
      modifiedFiles: [],
      testStatus: 'not_run',
      pauseReason: null,
      aiQuestion: null,
      finalSummary: null,
      logs: [],
      updatedAtMs: Date.now(),
      binding: {
        tabId: 11,
        documentId: 'doc-1',
        conversationKey: 'conv:docs1234',
        route: '/app/docs1234',
        workspaceId: 'ws-1',
      },
      messages: [
        {
          id: 'u1',
          role: 'user',
          round: 1,
          timestampMs: Date.now() - 10_000,
          parts: [{ kind: 'text', text: 'docs目录整理一下' }],
        },
      ],
    },
    recentSessions: [
      {
        sessionId: 'sess-1',
        platform: 'gemini',
        conversationKey: 'conv:docs1234',
        route: '/app/docs1234',
        workspaceId: 'ws-1',
        projectName: 'gemini-coding-bridge',
        title: 'docs目录整理一下',
        summary: 'docs目录整理一下',
        state: 'PAUSED',
        round: 3,
        updatedAtMs: Date.now(),
      },
    ],
    sidebarConversations: [
      {
        platform: 'gemini',
        conversationKey: 'conv:docs1234',
        route: '/app/docs1234',
        title: 'docs目录整理一下',
        selected: true,
      },
    ],
    activeTasks: [],
    ...overrides,
  };
}

function makeController(overrides: Partial<WorkbenchController> = {}): WorkbenchController {
  return {
    openSetupPage: vi.fn(async () => undefined),
    openActivityPage: vi.fn(async () => undefined),
    focusGeminiTab: vi.fn(async () => undefined),
    pickWorkspace: vi.fn(async () => undefined),
    selectWorkspace: vi.fn(async () => undefined),
    updatePreferences: vi.fn(async () => undefined),
    startTask: vi.fn(async () => undefined),
    continueTask: vi.fn(async () => undefined),
    enqueueSteering: vi.fn(async () => undefined),
    confirmSend: vi.fn(async () => undefined),
    decideApproval: vi.fn(async () => undefined),
    pause: vi.fn(async () => undefined),
    resume: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    requestCompaction: vi.fn(async () => ''),
    restoreLatestCheckpoint: vi.fn(async () => []),
    renameSession: vi.fn(async () => ({ syncedNative: true })),
    ...overrides,
  };
}

describe('Native sidebar rename dialog automation & workbench inline rename fixes', () => {
  afterEach(() => {
    unregisterHostFocusGuard(document);
    document.body.innerHTML = '';
    document.getElementById('gcb-stealth-sidebar-overlay-style')?.remove();
    window.localStorage.clear();
    delete (globalThis as { chrome?: unknown }).chrome;
    vi.restoreAllMocks();
  });

  it('waits for aria-disabled/mat-mdc-button-disabled Rename button to enable, submits cleanly, and closes dialog', async () => {
    let clickedWhileDisabled = false;
    let submittedTitle = '';
    let observedStealthCss = '';

    const { rowTitleEl } = setupGeminiSidebar({
      conversationId: 'docs1234',
      initialTitle: 'Gemini 额度倒计时检查',
      onMenuOpen(overlay, titleEl) {
        overlay.innerHTML = `
          <div class="cdk-overlay-pane">
            <div class="mat-mdc-menu-panel" role="menu">
              <button role="menuitem">Pin</button>
              <button id="menu-rename" role="menuitem">Rename</button>
            </div>
          </div>
        `;
        document.getElementById('menu-rename')!.addEventListener('click', () => {
          observedStealthCss =
            document.getElementById('gcb-stealth-sidebar-overlay-style')?.textContent ?? '';
          overlay.innerHTML = `
            <div class="cdk-overlay-backdrop cdk-overlay-backdrop-showing"></div>
            <div class="cdk-overlay-pane">
              <mat-dialog-container role="dialog" aria-modal="true">
                <h2>Rename chat</h2>
                <label>Chat name</label>
                <input id="rename-input" type="text" value="Gemini 额度倒计时检查" />
                <div class="mat-mdc-dialog-actions">
                  <button id="cancel-btn" type="button">Cancel</button>
                  <button id="confirm-btn" type="button" class="mat-mdc-button-disabled" aria-disabled="true">Rename</button>
                </div>
              </mat-dialog-container>
            </div>
          `;
          const input = document.getElementById('rename-input') as HTMLInputElement;
          const confirmBtn = document.getElementById('confirm-btn') as HTMLButtonElement;
          // Simulate Angular Material disabledInteractive async validation taking 90ms (> old 30ms wait)
          input.addEventListener('input', () => {
            const val = input.value.trim();
            if (val && val !== 'Gemini 额度倒计时检查') {
              setTimeout(() => {
                confirmBtn.removeAttribute('aria-disabled');
                confirmBtn.classList.remove('mat-mdc-button-disabled');
              }, 90);
            }
          });
          confirmBtn.addEventListener('click', () => {
            if (
              confirmBtn.getAttribute('aria-disabled') === 'true' ||
              confirmBtn.classList.contains('mat-mdc-button-disabled')
            ) {
              clickedWhileDisabled = true;
              return;
            }
            submittedTitle = input.value.trim();
            titleEl.textContent = submittedTitle;
            overlay.innerHTML = '';
          });
        });
      },
    });

    const res = await performNativeSidebarAction(
      document,
      'gemini',
      'https://gemini.google.com/app/docs1234',
      {
        conversationKey: 'conv:docs1234',
        action: 'rename',
        titleHint: 'docs目录整理一下',
        newTitle: 'Docs目录整理',
      },
    );

    expect(res).toEqual({ syncedNative: true });
    expect(clickedWhileDisabled).toBe(false);
    expect(submittedTitle).toBe('Docs目录整理');
    expect(rowTitleEl.textContent).toBe('Docs目录整理');
    expect(document.querySelector('mat-dialog-container')).toBeNull();
    expect(observedStealthCss).toContain('transition-duration: 0.01ms');
    expect(observedStealthCss).not.toContain('transition: none');
    expect(document.getElementById('gcb-stealth-sidebar-overlay-style')).toBeNull();
  });

  it('re-applies newTitle if Angular resets the input during dialog mount and preserves HostFocusGuard', async () => {
    const restoreReasons: string[] = [];
    let workbenchFocused = true;
    const focusGuard = createHostFocusGuard({
      doc: document,
      cooldownMs: 0,
      target: {
        isWorkbenchFocused: () => workbenchFocused,
        isWorkbenchOccludingPage: () => false,
        restoreWorkbenchFocus: (reason) => {
          restoreReasons.push(reason);
          workbenchFocused = true;
          return true;
        },
        isInsideWorkbenchHost: () => false,
      },
    });
    registerHostFocusGuard(document, focusGuard);

    let submittedTitle = '';
    setupGeminiSidebar({
      conversationId: 'init9999',
      initialTitle: 'Old Title',
      onMenuOpen(overlay, titleEl) {
        overlay.innerHTML = `
          <div class="mat-mdc-menu-panel" role="menu">
            <button id="menu-rename" role="menuitem">重命名</button>
          </div>
        `;
        document.getElementById('menu-rename')!.addEventListener('click', () => {
          overlay.innerHTML = `
            <mat-dialog-container role="dialog">
              <input id="rename-input" type="text" value="" />
              <button id="cancel-btn" type="button">取消</button>
              <button id="confirm-btn" type="button" disabled>重命名</button>
            </mat-dialog-container>
          `;
          const input = document.getElementById('rename-input') as HTMLInputElement;
          const confirmBtn = document.getElementById('confirm-btn') as HTMLButtonElement;
          // Simulate Angular ngAfterViewInit overwriting the input value right after mount
          setTimeout(() => {
            input.value = 'Old Title';
          }, 20);
          input.addEventListener('input', () => {
            confirmBtn.disabled = input.value.trim() === '' || input.value.trim() === 'Old Title';
          });
          confirmBtn.addEventListener('click', () => {
            if (confirmBtn.disabled) return;
            submittedTitle = input.value.trim();
            titleEl.textContent = submittedTitle;
            overlay.innerHTML = '';
          });
        });
      },
    });

    const res = await focusGuard.run('sidebarAction', () =>
      performNativeSidebarAction(document, 'gemini', 'https://gemini.google.com/app/init9999', {
        conversationKey: 'conv:init9999',
        action: 'rename',
        newTitle: 'Docs目录整理',
      }),
    );

    expect(res).toEqual({ syncedNative: true });
    expect(submittedTitle).toBe('Docs目录整理');
    expect(document.querySelector('mat-dialog-container')).toBeNull();
    // FocusGuard must NOT steal focus mid-dialog via `focusin-intercept`
    expect(restoreReasons.some((r) => r.includes('focusin-intercept'))).toBe(false);
    expect(restoreReasons.length).toBeGreaterThan(0);
    focusGuard.dispose();
  });

  it('auto-dismisses a stuck Rename dialog instead of leaving it open and reports syncedNative=false', async () => {
    let cancelClicked = false;
    setupGeminiSidebar({
      conversationId: 'stuck111',
      initialTitle: 'Original Chat',
      onMenuOpen(overlay) {
        overlay.innerHTML = `
          <div class="mat-mdc-menu-panel" role="menu">
            <button id="menu-rename" role="menuitem">Rename</button>
          </div>
        `;
        document.getElementById('menu-rename')!.addEventListener('click', () => {
          overlay.innerHTML = `
            <div class="cdk-overlay-backdrop cdk-overlay-backdrop-showing"></div>
            <div class="cdk-overlay-pane">
              <mat-dialog-container role="dialog">
                <input id="rename-input" type="text" value="Original Chat" />
                <button id="cancel-btn" type="button">Cancel</button>
                <button id="confirm-btn" type="button">Rename</button>
              </mat-dialog-container>
            </div>
          `;
          // Confirm button deliberately fails to close the dialog
          document.getElementById('cancel-btn')!.addEventListener('click', () => {
            cancelClicked = true;
            overlay.innerHTML = '';
          });
        });
      },
    });

    const res = await performNativeSidebarAction(
      document,
      'gemini',
      'https://gemini.google.com/app/stuck111',
      {
        conversationKey: 'conv:stuck111',
        action: 'rename',
        newTitle: 'Never Accepted',
      },
    );

    expect(res.syncedNative).toBe(false);
    expect(res.reason).toContain('已自动关闭');
    expect(cancelClicked).toBe(true);
    expect(document.querySelector('mat-dialog-container')).toBeNull();
  });

  it('dismisses cleanly and succeeds when Gemini dialog already has the target title (disabled Rename button)', async () => {
    let cancelClicked = false;
    setupGeminiSidebar({
      conversationId: 'same222',
      initialTitle: 'Docs目录整理',
      onMenuOpen(overlay) {
        overlay.innerHTML = `
          <div class="mat-mdc-menu-panel" role="menu">
            <button id="menu-rename" role="menuitem">Rename</button>
          </div>
        `;
        document.getElementById('menu-rename')!.addEventListener('click', () => {
          overlay.innerHTML = `
            <mat-dialog-container role="dialog">
              <input id="rename-input" type="text" value="Docs目录整理" />
              <button id="cancel-btn" type="button">Cancel</button>
              <button id="confirm-btn" type="button" disabled>Rename</button>
            </mat-dialog-container>
          `;
          document.getElementById('cancel-btn')!.addEventListener('click', () => {
            cancelClicked = true;
            overlay.innerHTML = '';
          });
        });
      },
    });

    const res = await performNativeSidebarAction(
      document,
      'gemini',
      'https://gemini.google.com/app/same222',
      {
        conversationKey: 'conv:same222',
        action: 'rename',
        newTitle: 'Docs目录整理',
      },
    );

    expect(res).toEqual({ syncedNative: true });
    expect(cancelClicked).toBe(true);
    expect(document.querySelector('mat-dialog-container')).toBeNull();
  });

  it('supports Shadow DOM custom confirm buttons and retries when first click is ignored', async () => {
    let clickCount = 0;
    let submittedTitle = '';

    setupGeminiSidebar({
      conversationId: 'shadow333',
      initialTitle: 'Before Shadow',
      onMenuOpen(overlay, titleEl) {
        overlay.innerHTML = `
          <div class="mat-mdc-menu-panel" role="menu">
            <button id="menu-rename" role="menuitem">Rename</button>
          </div>
        `;
        document.getElementById('menu-rename')!.addEventListener('click', () => {
          overlay.innerHTML = `
            <mat-dialog-container role="dialog">
              <input id="rename-input" type="text" value="Before Shadow" />
              <div class="mat-mdc-dialog-actions">
                <button id="cancel-btn" type="button">Cancel</button>
                <div id="custom-confirm-host" data-test-id="save-button">Rename</div>
              </div>
            </mat-dialog-container>
          `;
          const host = document.getElementById('custom-confirm-host')!;
          const shadow = host.attachShadow({ mode: 'open' });
          const innerBtn = document.createElement('button');
          innerBtn.type = 'button';
          innerBtn.innerHTML = '<slot></slot>';
          shadow.appendChild(innerBtn);

          const input = document.getElementById('rename-input') as HTMLInputElement;
          innerBtn.addEventListener('click', () => {
            clickCount += 1;
            // Ignore first click (simulating busy enter frame), accept second click
            if (clickCount < 2) return;
            submittedTitle = input.value.trim();
            titleEl.textContent = submittedTitle;
            overlay.innerHTML = '';
          });
        });
      },
    });

    const res = await performNativeSidebarAction(
      document,
      'gemini',
      'https://gemini.google.com/app/shadow333',
      {
        conversationKey: 'conv:shadow333',
        action: 'rename',
        newTitle: 'After Shadow',
      },
    );

    expect(res).toEqual({ syncedNative: true });
    expect(clickCount).toBe(2);
    expect(submittedTitle).toBe('After Shadow');
    expect(document.querySelector('mat-dialog-container')).toBeNull();
  });

  it('targets the exact row menu button even when .conversation-items-container wraps multiple rows', async () => {
    const clickedRowIds: string[] = [];
    document.body.innerHTML = `
      <bard-sidenav>
        <div class="conversation-items-container">
          <a data-test-id="conversation" href="/app/row11111"><span class="conversation-title">First Chat</span></a>
          <div class="conversation-actions-container">
            <button id="menu-1" data-test-id="actions-menu-button">more_vert</button>
          </div>
          <a data-test-id="conversation" href="/app/row22222"><span class="conversation-title">Second Chat</span></a>
          <div class="conversation-actions-container">
            <button id="menu-2" data-test-id="actions-menu-button">more_vert</button>
          </div>
        </div>
      </bard-sidenav>
      <div class="cdk-overlay-container"></div>
    `;
    const overlay = document.querySelector<HTMLElement>('.cdk-overlay-container')!;
    document.getElementById('menu-1')!.addEventListener('click', () => {
      clickedRowIds.push('row1');
    });
    document.getElementById('menu-2')!.addEventListener('click', () => {
      clickedRowIds.push('row2');
      overlay.innerHTML = `
        <div class="mat-mdc-menu-panel" role="menu">
          <button id="menu-rename" role="menuitem">Rename</button>
        </div>
      `;
      document.getElementById('menu-rename')!.addEventListener('click', () => {
        overlay.innerHTML = `
          <mat-dialog-container role="dialog">
            <input id="rename-input" type="text" value="Second Chat" />
            <button id="confirm-btn" type="button">Rename</button>
          </mat-dialog-container>
        `;
        document.getElementById('confirm-btn')!.addEventListener('click', () => {
          overlay.innerHTML = '';
        });
      });
    });

    const res = await performNativeSidebarAction(
      document,
      'gemini',
      'https://gemini.google.com/app/row22222',
      {
        conversationKey: 'conv:row22222',
        action: 'rename',
        newTitle: 'Second Renamed',
      },
    );

    expect(res).toEqual({ syncedNative: true });
    expect(clickedRowIds).toEqual(['row2']);
  });

  it('handles Chinese-locale delete confirmation dialog and auto-closes if stuck', async () => {
    let deleteConfirmed = false;
    setupGeminiSidebar({
      conversationId: 'del44444',
      initialTitle: '待删除会话',
      onMenuOpen(overlay) {
        overlay.innerHTML = `
          <div class="mat-mdc-menu-panel" role="menu">
            <button id="menu-delete" role="menuitem">删除</button>
          </div>
        `;
        document.getElementById('menu-delete')!.addEventListener('click', () => {
          overlay.innerHTML = `
            <mat-dialog-container role="dialog">
              <button id="cancel-del" type="button">取消</button>
              <button id="confirm-del" type="button" class="mat-mdc-button-disabled" aria-disabled="true">删除</button>
            </mat-dialog-container>
          `;
          const btn = document.getElementById('confirm-del') as HTMLButtonElement;
          setTimeout(() => {
            btn.removeAttribute('aria-disabled');
            btn.classList.remove('mat-mdc-button-disabled');
          }, 60);
          btn.addEventListener('click', () => {
            if (btn.getAttribute('aria-disabled') === 'true') return;
            deleteConfirmed = true;
            overlay.innerHTML = '';
          });
        });
      },
    });

    const res = await performNativeSidebarAction(
      document,
      'gemini',
      'https://gemini.google.com/app/del44444',
      {
        conversationKey: 'conv:del44444',
        action: 'delete',
      },
    );

    expect(res).toEqual({ syncedNative: true });
    expect(deleteConfirmed).toBe(true);
    expect(document.querySelector('mat-dialog-container')).toBeNull();
  });

  it('ignores the still-closing Angular Material menu .cdk-overlay-pane and clicks real message-dialog confirm-button for delete', async () => {
    let menuDeleteClicks = 0;
    let confirmClicks = 0;

    setupGeminiSidebar({
      conversationId: 'asyncdel555',
      initialTitle: 'Gemini Coding Bridge v0.2.7',
      onMenuOpen(overlay) {
        // Real Gemini Web wraps the dropdown menu inside `.cdk-overlay-pane` with `data-test-id="delete-button"`.
        overlay.innerHTML = `
          <div id="cdk-overlay-0" class="cdk-overlay-pane">
            <div class="mat-mdc-menu-panel" role="menu">
              <button data-test-id="pin-button" role="menuitem"><mat-icon>keep</mat-icon><span>置顶</span></button>
              <button data-test-id="rename-button" role="menuitem"><mat-icon>edit</mat-icon><span>重命名</span></button>
              <button id="menu-delete" data-test-id="delete-button" role="menuitem">
                <mat-icon>delete_outline</mat-icon>
                <span class="mat-mdc-menu-item-text">删除</span>
              </button>
            </div>
          </div>
        `;
        const menuPane = document.getElementById('cdk-overlay-0')!;
        document.getElementById('menu-delete')!.addEventListener('click', () => {
          menuDeleteClicks += 1;
          if (menuDeleteClicks > 1) return;
          // Simulate real Angular Material: menu overlay stays in DOM during async exit transition (45ms),
          // while the real `<mat-dialog-container><message-dialog>` mounts in a NEW `.cdk-overlay-pane` at 55ms.
          setTimeout(() => {
            menuPane.remove();
          }, 45);
          setTimeout(() => {
            const dlgPane = document.createElement('div');
            dlgPane.id = 'cdk-overlay-1';
            dlgPane.className = 'cdk-overlay-pane';
            dlgPane.innerHTML = `
              <mat-dialog-container role="dialog" aria-modal="true">
                <message-dialog>
                  <h2>删除对话？</h2>
                  <div class="mat-mdc-dialog-actions">
                    <button id="dlg-cancel" data-test-id="cancel-button" type="button">取消</button>
                    <button id="dlg-confirm" data-test-id="confirm-button" type="button">删除</button>
                  </div>
                </message-dialog>
              </mat-dialog-container>
            `;
            overlay.appendChild(dlgPane);
            document.getElementById('dlg-confirm')!.addEventListener('click', () => {
              confirmClicks += 1;
              dlgPane.remove();
              setTimeout(() => {
                document.querySelector('.conversation-items-container')?.remove();
              }, 60);
            });
          }, 55);
        });
      },
    });

    const res = await performNativeSidebarAction(
      document,
      'gemini',
      'https://gemini.google.com/app/asyncdel555',
      {
        conversationKey: 'conv:asyncdel555',
        action: 'delete',
        titleHint: 'Gemini Coding Bridge v0.2.7',
      },
    );

    expect(res).toEqual({ syncedNative: true });
    expect(menuDeleteClicks).toBe(1);
    expect(confirmClicks).toBe(1);
    expect(document.querySelector('mat-dialog-container')).toBeNull();
    expect(document.querySelector('[data-test-id="conversation"]')).toBeNull();
  });

  it('strips mat-icon ligature noise on button menu items without data-test-id and supports locale-agnostic delete confirm fallback', async () => {
    let confirmed = false;

    setupGeminiSidebar({
      conversationId: 'ligature666',
      initialTitle: 'Icon Ligature Chat',
      onMenuOpen(overlay) {
        overlay.innerHTML = `
          <div class="cdk-overlay-pane">
            <div class="mat-mdc-menu-panel" role="menu">
              <button id="menu-delete-no-tid" class="mat-mdc-menu-item" role="menuitem">
                <mat-icon>delete_outline</mat-icon>
                <span class="mat-mdc-menu-item-text">删除</span>
              </button>
            </div>
          </div>
        `;
        document.getElementById('menu-delete-no-tid')!.addEventListener('click', () => {
          setTimeout(() => {
            overlay.innerHTML = `
              <div class="cdk-overlay-pane">
                <mat-dialog-container role="dialog">
                  <div class="mat-mdc-dialog-actions">
                    <button id="cancel-jp" type="button" data-test-id="cancel-button">キャンセル</button>
                    <button id="confirm-jp" type="button">削除する</button>
                  </div>
                </mat-dialog-container>
              </div>
            `;
            document.getElementById('confirm-jp')!.addEventListener('click', () => {
              confirmed = true;
              overlay.innerHTML = '';
              document.querySelector('.conversation-items-container')?.remove();
            });
          }, 30);
        });
      },
    });

    const res = await performNativeSidebarAction(
      document,
      'gemini',
      'https://gemini.google.com/app/ligature666',
      {
        conversationKey: 'conv:ligature666',
        action: 'delete',
      },
    );

    expect(res).toEqual({ syncedNative: true });
    expect(confirmed).toBe(true);
    expect(document.querySelector('[data-test-id="conversation"]')).toBeNull();
  });

  it('temporarily expands a collapsed Gemini native sidebar to delete a conversation and collapses it back', async () => {
    let sidebarOpen = false;
    let confirmClicks = 0;

    document.body.innerHTML = `
      <header>
        <button id="sidenav-toggle" data-test-id="side-nav-menu-button" aria-expanded="false">menu</button>
      </header>
      <bard-sidenav id="sidenav"></bard-sidenav>
      <div class="cdk-overlay-container"></div>
    `;
    const toggleBtn = document.getElementById('sidenav-toggle') as HTMLButtonElement;
    const sidenav = document.getElementById('sidenav')!;
    const overlay = document.querySelector<HTMLElement>('.cdk-overlay-container')!;

    toggleBtn.addEventListener('click', () => {
      sidebarOpen = !sidebarOpen;
      toggleBtn.setAttribute('aria-expanded', String(sidebarOpen));
      if (sidebarOpen) {
        sidenav.innerHTML = `
          <div class="conversation-items-container">
            <a data-test-id="conversation" href="/app/collapsed777">
              <span class="conversation-title">Collapsed Row</span>
            </a>
            <div class="conversation-actions-container">
              <button id="row-menu-btn" data-test-id="actions-menu-button" aria-haspopup="menu">more_vert</button>
            </div>
          </div>
        `;
        document.getElementById('row-menu-btn')!.addEventListener('click', () => {
          overlay.innerHTML = `
            <div class="cdk-overlay-pane">
              <div class="mat-mdc-menu-panel" role="menu">
                <button id="menu-delete" data-test-id="delete-button" role="menuitem">Delete</button>
              </div>
            </div>
          `;
          document.getElementById('menu-delete')!.addEventListener('click', () => {
            setTimeout(() => {
              overlay.innerHTML = `
                <div class="cdk-overlay-pane">
                  <mat-dialog-container role="dialog">
                    <button data-test-id="cancel-button" type="button">Cancel</button>
                    <button id="dlg-confirm" data-test-id="confirm-button" type="button">Delete</button>
                  </mat-dialog-container>
                </div>
              `;
              document.getElementById('dlg-confirm')!.addEventListener('click', () => {
                confirmClicks += 1;
                overlay.innerHTML = '';
                sidenav.innerHTML = '';
              });
            }, 25);
          });
        });
      } else {
        sidenav.innerHTML = '';
      }
    });

    const res = await performNativeSidebarAction(
      document,
      'gemini',
      'https://gemini.google.com/app/collapsed777',
      {
        conversationKey: 'conv:collapsed777',
        action: 'delete',
      },
    );

    expect(res).toEqual({ syncedNative: true });
    expect(confirmClicks).toBe(1);
    expect(sidebarOpen).toBe(false);
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('false');
  });

  it('surfaces web-sync failure reason in toast when 同步删网页 fails to delete on host page', async () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const deleteSession = vi.fn(async () => ({
      syncedNative: false,
      reason: '未在左侧原生侧边栏找到该会话条目',
    }));
    const controller = makeController({ deleteSession });
    const ui = mountWorkbenchApp(root, controller);
    ui.updateState(makeDashboardState());

    root
      .querySelector<HTMLButtonElement>(
        '[data-testid="wb-sidebar-item-more"][data-session-key="gemini::conv:docs1234"]',
      )!
      .click();
    document.querySelector<HTMLButtonElement>('[data-testid="wb-sidebar-menu-delete"]')!.click();
    const syncNativeBtn = document.querySelector<HTMLButtonElement>(
      '[data-testid="wb-sidebar-confirm-delete-native"]',
    )!;
    expect(syncNativeBtn.textContent).toBe('同步删网页');
    syncNativeBtn.click();

    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(deleteSession).toHaveBeenCalledWith({
      platform: 'gemini',
      conversationKey: 'conv:docs1234',
      titleHint: 'docs目录整理一下',
      deleteNative: true,
    });
    expect(root.textContent).toContain('未同步删除原网页会话');
    expect(root.textContent).toContain('未在左侧原生侧边栏找到该会话条目');
    root.remove();
  });

  it('preserves active inline rename input during background state updates, guards IME Enter, and syncs customTitles across views', async () => {
    const storageListeners: Array<
      (changes: Record<string, chrome.storage.StorageChange>, areaName: string) => void
    > = [];
    (globalThis as { chrome?: unknown }).chrome = {
      storage: {
        local: {
          get: vi.fn(async () => ({})),
          set: vi.fn(async () => {}),
        },
        onChanged: {
          addListener: vi.fn((fn) => storageListeners.push(fn)),
          removeListener: vi.fn(),
        },
      },
    };

    const root = document.createElement('div');
    document.body.appendChild(root);
    const controller = makeController();
    const ui = mountWorkbenchApp(root, controller);
    const initialState = makeDashboardState();
    ui.updateState(initialState);

    // Open session menu -> start inline rename
    root
      .querySelector<HTMLButtonElement>(
        '[data-testid="wb-sidebar-item-more"][data-session-key="gemini::conv:docs1234"]',
      )!
      .click();
    document.querySelector<HTMLButtonElement>('[data-testid="wb-sidebar-menu-rename"]')!.click();

    const input = root.querySelector<HTMLInputElement>('[data-testid="wb-sidebar-rename-input"]')!;
    expect(input).not.toBeNull();
    input.value = 'Docs目录';
    input.dispatchEvent(new Event('input', { bubbles: true }));

    // Background broadcast arrives mid-typing -> must NOT tear down or replace the active rename input!
    ui.updateState(
      makeDashboardState({
        checkpoint: {
          ...initialState.checkpoint!,
          round: 4,
          currentActivity: '仍在同步状态',
        },
      }),
    );
    const inputAfterBroadcast = root.querySelector<HTMLInputElement>(
      '[data-testid="wb-sidebar-rename-input"]',
    );
    expect(inputAfterBroadcast).toBe(input);
    expect(inputAfterBroadcast?.value).toBe('Docs目录');

    // Simulate Chinese IME composition Enter (must NOT commit prematurely)
    input.dispatchEvent(new Event('compositionstart', { bubbles: true }));
    input.value = 'Docs目录整理';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(controller.renameSession).not.toHaveBeenCalled();

    // End composition and press real Enter -> commits and updates sidebar immediately
    input.dispatchEvent(new Event('compositionend', { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));

    expect(controller.renameSession).toHaveBeenCalledWith({
      platform: 'gemini',
      conversationKey: 'conv:docs1234',
      newTitle: 'Docs目录整理',
      titleHint: 'docs目录整理一下',
      syncNative: true,
    });
    expect(
      root.querySelector('[data-testid="wb-active-session-item"] .wb-sidebar-item-title')
        ?.textContent,
    ).toBe('Docs目录整理');

    // Cross-view storage update from another workbench view propagates customTitles immediately
    for (const listener of storageListeners) {
      listener(
        {
          [WORKBENCH_UI_STATE_STORAGE_KEY]: {
            newValue: {
              customTitles: { 'gemini::conv:docs1234': '跨视图同步标题' },
            },
          },
        },
        'local',
      );
    }
    expect(
      root.querySelector('[data-testid="wb-active-session-item"] .wb-sidebar-item-title')
        ?.textContent,
    ).toBe('跨视图同步标题');

    root.remove();
  });
});
