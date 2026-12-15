import {
  attachMixedFilesToPageComposer,
  ComposerAttachment,
  removeMixedFilesFromPageComposer,
} from '../adapter/common/composer-attachments';
import { isElementVisible, isInsideGcbUi } from '../adapter/common/dom';
import {
  ContentEditableCaretTokenContext,
  findActiveGeminiComposer,
  readGeminiCaretTokenContext,
  readGeminiComposerPlainText,
  replaceGeminiComposerTokenRange,
} from '../adapter/gemini/composer-controller';
import { GEMINI_SELECTORS } from '../adapter/gemini/selectors';
import { WorkspaceFileSuggestItem } from '../native/client';
import {
  ComposerBridgeContextSnapshot,
  ComposerBridgeMessage,
  ComposerBridgeResponse,
  InPageWorkbenchMode,
} from '../runtime-messages';
import { appendHighlightedPathText, badgeForPath } from '../workbench/at-file-suggest-ui';
import {
  ActiveAtMentionMatch,
  extractAllFileMentionsFromText,
  formatCompletedMentionToken,
  parseActiveAtMentionAtCaret,
} from '../workbench/at-mention-parser';

export const GEMINI_COMPOSER_ENHANCER_HOST_ID = 'gcb-gemini-composer-enhancer-host';
const NATIVE_AT_SUPPRESS_STYLE_ID = 'gcb-suppress-native-at-menu-style';

export interface GeminiComposerEnhancerOptions {
  doc?: Document;
  win?: Window;
  initialWorkbenchMode?: InPageWorkbenchMode;
  initialPageSupported?: boolean;
  sendBridgeMessage?: (msg: ComposerBridgeMessage) => Promise<ComposerBridgeResponse | null>;
  /** Override for unit tests where synthetic DOM events have `isTrusted === false`. */
  allowUntrustedEvents?: boolean;
}

export interface GeminiComposerEnhancerHandle {
  setWorkbenchMode(mode: InPageWorkbenchMode): void;
  setPageSupported(supported: boolean): void;
  refreshContext(): Promise<void>;
  /** Exposed for automated testing of the closed Shadow DOM tree. */
  getShadowRootForTesting(): ShadowRoot;
  dispose(): void;
}

interface StagedNativeMention {
  tokenKey: string;
  displayPath: string;
  relativePath: string;
  startLine?: number;
  endLine?: number;
  state: 'mounting' | 'ready' | 'failed';
  uploadName?: string;
  error?: string;
  promise?: Promise<boolean>;
}

const ENHANCER_SHADOW_CSS = `
:host {
  all: initial;
  font-family: 'Google Sans', 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif;
}

.gcb-bar {
  position: fixed;
  z-index: 2147482990;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: min(760px, calc(100vw - 32px));
  padding: 4px 8px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.94);
  border: 1px solid rgba(15, 23, 42, 0.12);
  box-shadow: 0 4px 16px rgba(15, 23, 42, 0.08);
  backdrop-filter: blur(10px);
  color: #1e293b;
  font-size: 12px;
  line-height: 1.2;
  box-sizing: border-box;
}

.gcb-bar[hidden] {
  display: none !important;
}

@media (prefers-color-scheme: dark) {
  .gcb-bar {
    background: rgba(30, 31, 34, 0.94);
    border-color: rgba(255, 255, 255, 0.14);
    color: #e4e4e7;
    box-shadow: 0 4px 18px rgba(0, 0, 0, 0.36);
  }
}

.gcb-pill-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 8px;
  border-radius: 999px;
  border: 1px solid transparent;
  background: rgba(37, 99, 235, 0.09);
  color: #1d4ed8;
  font-family: inherit;
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
}

.gcb-pill-btn:hover {
  background: rgba(37, 99, 235, 0.16);
}

.gcb-pill-btn.is-ghost {
  background: transparent;
  color: inherit;
  opacity: 0.86;
  font-weight: 500;
}

.gcb-pill-btn.is-ghost:hover {
  background: rgba(128, 128, 128, 0.14);
  opacity: 1;
}

@media (prefers-color-scheme: dark) {
  .gcb-pill-btn {
    background: rgba(96, 165, 250, 0.16);
    color: #93c5fd;
  }
}

.gcb-chips {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  overflow-x: auto;
  max-width: 380px;
  scrollbar-width: none;
}

.gcb-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 7px;
  border-radius: 999px;
  background: rgba(16, 185, 129, 0.12);
  color: #047857;
  font-size: 11px;
  font-weight: 500;
  white-space: nowrap;
}

.gcb-chip.is-mounting {
  background: rgba(59, 130, 246, 0.12);
  color: #1d4ed8;
}

.gcb-chip.is-failed {
  background: rgba(239, 68, 68, 0.12);
  color: #b91c1c;
}

@media (prefers-color-scheme: dark) {
  .gcb-chip {
    background: rgba(52, 211, 153, 0.16);
    color: #6ee7b7;
  }
  .gcb-chip.is-mounting {
    background: rgba(96, 165, 250, 0.18);
    color: #93c5fd;
  }
  .gcb-chip.is-failed {
    background: rgba(248, 113, 113, 0.18);
    color: #fca5a5;
  }
}

.gcb-chip-rm {
  border: none;
  background: transparent;
  color: inherit;
  cursor: pointer;
  padding: 0 2px;
  font-size: 12px;
  line-height: 1;
  opacity: 0.75;
}

.gcb-chip-rm:hover {
  opacity: 1;
}

.gcb-pop {
  position: fixed;
  z-index: 2147482995;
  width: min(430px, calc(100vw - 24px));
  display: flex;
  flex-direction: column;
  background: #ffffff;
  color: #18181b;
  border: 1px solid #d4d8e1;
  border-radius: 12px;
  box-shadow: 0 12px 32px rgba(15, 23, 42, 0.18);
  overflow: hidden;
}

.gcb-pop[hidden] {
  display: none !important;
}

@media (prefers-color-scheme: dark) {
  .gcb-pop {
    background: #1e1f22;
    color: #f4f4f5;
    border-color: rgba(255, 255, 255, 0.15);
    box-shadow: 0 12px 34px rgba(0, 0, 0, 0.48);
  }
}

.gcb-pop-tabs {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 6px 8px;
  border-bottom: 1px solid rgba(128, 128, 128, 0.16);
  font-size: 11.5px;
}

.gcb-tab-group {
  display: inline-flex;
  gap: 4px;
}

.gcb-tab {
  border: none;
  border-radius: 6px;
  padding: 3px 8px;
  font-family: inherit;
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
  background: transparent;
  color: inherit;
  opacity: 0.68;
}

.gcb-tab.is-active {
  background: rgba(37, 99, 235, 0.14);
  color: #2563eb;
  opacity: 1;
}

@media (prefers-color-scheme: dark) {
  .gcb-tab.is-active {
    background: rgba(96, 165, 250, 0.2);
    color: #93c5fd;
  }
}

.gcb-list {
  max-height: 260px;
  overflow-y: auto;
  padding: 5px;
}

.gcb-item {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 8px;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: inherit;
  text-align: left;
  font-family: inherit;
  font-size: 12.5px;
  cursor: pointer;
}

.gcb-item:hover,
.gcb-item.is-selected {
  background: rgba(37, 99, 235, 0.11);
}

.gcb-badge {
  flex: 0 0 auto;
  min-width: 28px;
  height: 18px;
  padding: 0 4px;
  border-radius: 4px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 9.5px;
  font-weight: 700;
  background: rgba(148, 163, 184, 0.2);
}

.gcb-badge.is-dir {
  background: rgba(245, 158, 11, 0.2);
  color: #d97706;
}

.gcb-item-main {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  align-items: baseline;
  gap: 6px;
  overflow: hidden;
}

.gcb-item-name {
  font-weight: 500;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.gcb-item-dir {
  font-size: 11px;
  opacity: 0.65;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

mark.gcb-at-hl {
  background: rgba(37, 99, 235, 0.18);
  color: inherit;
  font-weight: 700;
  border-radius: 2px;
  padding: 0 1px;
}

.gcb-git-m {
  font-size: 10px;
  font-weight: 700;
  color: #16a34a;
}

.gcb-empty {
  padding: 12px;
  text-align: center;
  font-size: 12px;
  opacity: 0.7;
}

.gcb-footer {
  padding: 5px 9px;
  border-top: 1px solid rgba(128, 128, 128, 0.14);
  font-size: 10.5px;
  opacity: 0.72;
}
`;

export function mountGeminiComposerEnhancer(
  options?: GeminiComposerEnhancerOptions,
): GeminiComposerEnhancerHandle {
  const doc = options?.doc ?? document;
  const win = options?.win ?? window;
  const allowUntrusted = Boolean(options?.allowUntrustedEvents);

  const sendBridge =
    options?.sendBridgeMessage ??
    (async (msg: ComposerBridgeMessage): Promise<ComposerBridgeResponse | null> => {
      try {
        return (await chrome.runtime.sendMessage(msg)) as ComposerBridgeResponse;
      } catch {
        return null;
      }
    });

  const existing = doc.getElementById(GEMINI_COMPOSER_ENHANCER_HOST_ID);
  if (existing) {
    existing.remove();
  }

  const hostEl = doc.createElement('div');
  hostEl.id = GEMINI_COMPOSER_ENHANCER_HOST_ID;
  hostEl.setAttribute('data-gcb-ui', 'true');
  // Closed Shadow DOM prevents host-page scripts from inspecting or spoofing file list nodes
  const shadow = hostEl.attachShadow({ mode: 'closed' });

  const styleEl = doc.createElement('style');
  styleEl.textContent = ENHANCER_SHADOW_CSS;

  const barEl = doc.createElement('div');
  barEl.className = 'gcb-bar';
  barEl.dataset.testid = 'gcb-native-composer-bar';
  barEl.hidden = true;

  const wsBtn = doc.createElement('button');
  wsBtn.type = 'button';
  wsBtn.className = 'gcb-pill-btn';
  wsBtn.dataset.testid = 'gcb-native-ws-btn';

  const atBtn = doc.createElement('button');
  atBtn.type = 'button';
  atBtn.className = 'gcb-pill-btn is-ghost';
  atBtn.dataset.testid = 'gcb-native-at-btn';
  atBtn.textContent = '@ 引用文件';
  atBtn.title = '在 Gemini 输入框搜索并挂载本地工作区文件';

  const chipsEl = doc.createElement('div');
  chipsEl.className = 'gcb-chips';
  chipsEl.dataset.testid = 'gcb-native-staged-chips';

  const handoffBtn = doc.createElement('button');
  handoffBtn.type = 'button';
  handoffBtn.className = 'gcb-pill-btn is-ghost';
  handoffBtn.dataset.testid = 'gcb-native-handoff-btn';
  handoffBtn.textContent = '转工作台 Agent ↗';
  handoffBtn.title = '携带当前输入草稿与绑定目录进入 GCB 工作台执行多轮编码任务';

  barEl.append(wsBtn, atBtn, chipsEl, handoffBtn);

  const popEl = doc.createElement('div');
  popEl.className = 'gcb-pop';
  popEl.dataset.testid = 'gcb-native-at-popover';
  popEl.hidden = true;

  const wsMenuEl = doc.createElement('div');
  wsMenuEl.className = 'gcb-pop';
  wsMenuEl.dataset.testid = 'gcb-native-ws-popover';
  wsMenuEl.hidden = true;

  shadow.append(styleEl, barEl, popEl, wsMenuEl);
  (doc.documentElement ?? doc.body).appendChild(hostEl);

  let workbenchMode: InPageWorkbenchMode = options?.initialWorkbenchMode ?? 'hidden';
  let pageSupported = options?.initialPageSupported ?? true;
  let bridgeCtx: ComposerBridgeContextSnapshot | null = null;
  let activeAtMatch: ActiveAtMentionMatch | null = null;
  let activeCaretCtx: ContentEditableCaretTokenContext | null = null;
  let fileItems: WorkspaceFileSuggestItem[] = [];
  let isMultiFolder = false;
  let selectedIdx = 0;
  let yieldedToNativeExtensions = false;
  let reqSeq = 0;
  let gatingSendInFlight = false;
  let lastHref = win.location?.href ?? '';
  const stagedByKey = new Map<string, StagedNativeMention>();

  function setSuppressNativeAtOverlay(suppress: boolean): void {
    const existingStyle = doc.getElementById(NATIVE_AT_SUPPRESS_STYLE_ID);
    if (!suppress) {
      existingStyle?.remove();
      return;
    }
    if (existingStyle) return;
    const st = doc.createElement('style');
    st.id = NATIVE_AT_SUPPRESS_STYLE_ID;
    st.setAttribute('data-gcb-ui', 'true');
    st.textContent = `.cdk-overlay-container .mat-mdc-autocomplete-panel, .cdk-overlay-container [role="listbox"].mat-mdc-autocomplete-panel { opacity: 0 !important; pointer-events: none !important; }`;
    (doc.head ?? doc.documentElement).appendChild(st);
  }

  function isActiveSurface(): boolean {
    return pageSupported && workbenchMode !== 'full';
  }

  function closeSuggestPopover(): void {
    activeAtMatch = null;
    activeCaretCtx = null;
    fileItems = [];
    selectedIdx = 0;
    popEl.hidden = true;
    setSuppressNativeAtOverlay(false);
  }

  function closeWsPopover(): void {
    wsMenuEl.hidden = true;
  }

  function findComposerContainer(): HTMLElement | null {
    const input = findActiveGeminiComposer(doc);
    if (!input) return null;
    return (
      input.closest<HTMLElement>(
        'input-area-v2, input-container, .input-area-container, chat-input, .gemini-composer, form',
      ) ?? input
    );
  }

  function syncBarPositionAndState(): void {
    if (!isActiveSurface()) {
      barEl.hidden = true;
      closeSuggestPopover();
      closeWsPopover();
      return;
    }
    const container = findComposerContainer();
    if (!container || !isElementVisible(container)) {
      barEl.hidden = true;
      return;
    }
    const wsCount = bridgeCtx?.workspaces?.length ?? 0;
    if (!bridgeCtx || (!bridgeCtx.hostConnected && wsCount === 0)) {
      barEl.hidden = true;
      return;
    }

    const projLabel = bridgeCtx.selectedProjectName || bridgeCtx.workspaces[0]?.name || '选择工作区';
    wsBtn.textContent = `GCB · ${projLabel} ▾`;
    wsBtn.title = `当前绑定本地工作区：${projLabel}（点击切换）`;

    chipsEl.replaceChildren();
    for (const entry of stagedByKey.values()) {
      const chip = doc.createElement('span');
      chip.className = `gcb-chip${
        entry.state === 'mounting'
          ? ' is-mounting'
          : entry.state === 'failed'
            ? ' is-failed'
            : ''
      }`;
      chip.dataset.testid = 'gcb-native-file-chip';
      const statusSuffix =
        entry.state === 'mounting' ? ' ⋯' : entry.state === 'ready' ? ' ✓' : ' !';
      const label = doc.createElement('span');
      label.textContent = `@${entry.displayPath}${statusSuffix}`;
      if (entry.error) chip.title = entry.error;

      const rmBtn = doc.createElement('button');
      rmBtn.type = 'button';
      rmBtn.className = 'gcb-chip-rm';
      rmBtn.textContent = '×';
      rmBtn.title = `移除已挂载文件 ${entry.displayPath}`;
      rmBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        stagedByKey.delete(entry.tokenKey);
        if (entry.uploadName) {
          void removeMixedFilesFromPageComposer(doc, 'gemini', {
            names: [entry.uploadName, entry.displayPath],
            preserveFocus: true,
          });
        }
        syncBarPositionAndState();
      });
      chip.append(label, rmBtn);
      chipsEl.appendChild(chip);
    }

    const rect = container.getBoundingClientRect();
    const vh = win.innerHeight || 800;
    barEl.hidden = false;
    barEl.style.left = `${Math.max(12, Math.round(rect.left + 8))}px`;
    barEl.style.bottom = `${Math.max(12, Math.round(vh - rect.top + 6))}px`;
  }

  async function mountLocalFileAttachment(params: {
    tokenKey: string;
    displayPath: string;
    relativePath: string;
    startLine?: number;
    endLine?: number;
  }): Promise<boolean> {
    const existing = stagedByKey.get(params.tokenKey);
    if (existing?.state === 'ready') return true;
    if (existing?.promise) return existing.promise;

    const record: StagedNativeMention = {
      ...params,
      state: 'mounting',
    };
    const workPromise = (async () => {
      const resp = await sendBridge({
        channel: 'gcb:composer-bridge',
        action: 'hydrateMentionAttachment',
        workspaceId: bridgeCtx?.selectedWorkspaceId ?? undefined,
        relativePath: params.relativePath,
        ...(params.startLine !== undefined ? { startLine: params.startLine } : {}),
        ...(params.endLine !== undefined ? { endLine: params.endLine } : {}),
      });
      if (!resp || !resp.ok || !('attachment' in resp)) {
        record.state = 'failed';
        record.error = (resp && !resp.ok ? resp.error : undefined) ?? '读取本地文件失败';
        syncBarPositionAndState();
        return false;
      }
      const att = resp.attachment as ComposerAttachment;
      record.uploadName = att.uploadFileName || att.name;
      const attachRes = await attachMixedFilesToPageComposer(doc, 'gemini', [att], {
        preserveFocus: true,
        uploadSettleTimeoutMs: 6_000,
      });
      if (attachRes.attachedCount > 0) {
        record.state = 'ready';
        syncBarPositionAndState();
        return true;
      }
      record.state = 'failed';
      record.error = '挂载到 Gemini 输入框超时';
      syncBarPositionAndState();
      return false;
    })();

    record.promise = workPromise;
    stagedByKey.set(params.tokenKey, record);
    syncBarPositionAndState();
    return workPromise;
  }

  function selectFileCandidate(item: WorkspaceFileSuggestItem, viaTabKey: boolean): void {
    if (!activeCaretCtx || !activeAtMatch) {
      closeSuggestPopover();
      return;
    }
    const drillDown = viaTabKey && item.isDir;
    const token = formatCompletedMentionToken({
      relativePath: item.relativePath,
      folderName: item.folderName,
      isMultiFolder,
      isPrimaryWorkspace: item.isPrimaryWorkspace,
      isDir: item.isDir,
      lineRangeSuffix: activeAtMatch.lineRangeSuffix,
      drillDownDir: drillDown,
    });
    const startLine = activeAtMatch.startLine;
    const endLine = activeAtMatch.endLine;
    const rangeSuffix = activeAtMatch.lineRangeSuffix;

    replaceGeminiComposerTokenRange(
      doc,
      activeCaretCtx,
      activeAtMatch.startOffset,
      activeAtMatch.endOffset,
      token,
    );

    if (drillDown) {
      evaluateComposerCaret(true);
      return;
    }

    const relWithFolder =
      isMultiFolder && item.folderName && !item.isPrimaryWorkspace
        ? `${item.folderName}/${item.relativePath}`
        : item.relativePath;
    const displayPath = `${relWithFolder}${item.isDir ? '/' : rangeSuffix}`;
    const tokenKey = `${relWithFolder}::${startLine ?? ''}::${endLine ?? ''}`;
    closeSuggestPopover();
    void mountLocalFileAttachment({
      tokenKey,
      displayPath,
      relativePath: relWithFolder,
      startLine,
      endLine,
    });
  }

  function renderSuggestPopover(loading = false): void {
    if (!activeCaretCtx || !activeAtMatch || yieldedToNativeExtensions) {
      popEl.hidden = true;
      setSuppressNativeAtOverlay(false);
      return;
    }

    setSuppressNativeAtOverlay(true);
    popEl.replaceChildren();

    const tabsBar = doc.createElement('div');
    tabsBar.className = 'gcb-pop-tabs';
    const tabGroup = doc.createElement('div');
    tabGroup.className = 'gcb-tab-group';

    const localTab = doc.createElement('button');
    localTab.type = 'button';
    localTab.className = 'gcb-tab is-active';
    localTab.textContent = `本地文件 (${bridgeCtx?.selectedProjectName ?? 'GCB'})`;

    const nativeTab = doc.createElement('button');
    nativeTab.type = 'button';
    nativeTab.className = 'gcb-tab';
    nativeTab.dataset.testid = 'gcb-switch-native-at-tab';
    nativeTab.textContent = 'Gemini @扩展 (Alt+@)';
    nativeTab.addEventListener('mousedown', (e) => {
      e.preventDefault();
      yieldedToNativeExtensions = true;
      popEl.hidden = true;
      setSuppressNativeAtOverlay(false);
    });

    tabGroup.append(localTab, nativeTab);
    tabsBar.appendChild(tabGroup);

    const listEl = doc.createElement('div');
    listEl.className = 'gcb-list';

    if (fileItems.length === 0) {
      const empty = doc.createElement('div');
      empty.className = 'gcb-empty';
      empty.textContent = loading ? '正在检索本地文件...' : '无匹配的本地工作区文件（按 Alt+@ 切回原生扩展）';
      listEl.appendChild(empty);
    } else {
      selectedIdx = Math.max(0, Math.min(selectedIdx, fileItems.length - 1));
      fileItems.forEach((item, idx) => {
        const row = doc.createElement('button');
        row.type = 'button';
        row.className = `gcb-item${idx === selectedIdx ? ' is-selected' : ''}`;
        row.dataset.testid = 'gcb-native-at-item';

        const bMeta = badgeForPath(item.relativePath, item.isDir);
        const badge = doc.createElement('span');
        badge.className = `gcb-badge ${bMeta.cls}`;
        badge.textContent = bMeta.text;

        const main = doc.createElement('span');
        main.className = 'gcb-item-main';
        const slashIdx = item.relativePath.lastIndexOf('/');
        const baseName = slashIdx >= 0 ? item.relativePath.slice(slashIdx + 1) : item.relativePath;
        const parentDir = slashIdx >= 0 ? item.relativePath.slice(0, slashIdx) : '';
        const hlSet = new Set<number>(item.matchIndices ?? []);

        const nameEl = doc.createElement('span');
        nameEl.className = 'gcb-item-name';
        appendHighlightedPathText(
          doc,
          nameEl,
          item.isDir ? `${baseName}/` : baseName,
          hlSet,
          slashIdx >= 0 ? slashIdx + 1 : 0,
        );

        const dirEl = doc.createElement('span');
        dirEl.className = 'gcb-item-dir';
        if (isMultiFolder && !item.isPrimaryWorkspace) {
          dirEl.appendChild(doc.createTextNode(`${item.folderName} · `));
        }
        if (parentDir) {
          appendHighlightedPathText(doc, dirEl, parentDir, hlSet, 0);
        }
        main.append(nameEl, dirEl);
        row.append(badge, main);

        if (item.gitActive) {
          const gitM = doc.createElement('span');
          gitM.className = 'gcb-git-m';
          gitM.textContent = 'M';
          row.appendChild(gitM);
        }

        row.addEventListener('mouseenter', () => {
          selectedIdx = idx;
          listEl.querySelectorAll('.gcb-item').forEach((el, i) => {
            el.classList.toggle('is-selected', i === selectedIdx);
          });
        });
        row.addEventListener('mousedown', (e) => {
          if (!allowUntrusted && !e.isTrusted) return;
          e.preventDefault();
          selectFileCandidate(item, false);
        });
        listEl.appendChild(row);
      });
    }

    const footer = doc.createElement('div');
    footer.className = 'gcb-footer';
    footer.textContent = '↑↓ 选择 · Enter 确认并自动挂载附件 · Tab 展开目录 · Alt+@ 原生扩展';

    popEl.append(tabsBar, listEl, footer);
    popEl.hidden = false;

    const caret = activeCaretCtx.caretRect;
    const vw = win.innerWidth || 1200;
    const vh = win.innerHeight || 800;
    const left = Math.max(12, Math.min(vw - 442, caret.left));
    popEl.style.left = `${Math.round(left)}px`;
    const barTop = !barEl.hidden ? barEl.getBoundingClientRect().top : caret.top;
    const upperAnchorTop = barTop > 0 ? Math.min(caret.top, barTop) : caret.top;
    if (upperAnchorTop > 240) {
      popEl.style.top = 'auto';
      popEl.style.bottom = `${Math.round(vh - upperAnchorTop + 8)}px`;
    } else {
      popEl.style.bottom = 'auto';
      popEl.style.top = `${Math.round(caret.bottom + 8)}px`;
    }
  }

  function reconcileStagedMentionsWithDraft(): void {
    if (stagedByKey.size === 0) return;
    const plain = readGeminiComposerPlainText(doc);
    const present = extractAllFileMentionsFromText(plain);
    const presentKeys = new Set(
      present.map((m) => `${m.relativePath}::${m.startLine ?? ''}::${m.endLine ?? ''}`),
    );
    let changed = false;
    for (const [key, rec] of Array.from(stagedByKey.entries())) {
      const bareRelPresent = plain.includes(rec.relativePath);
      if (!presentKeys.has(key) && !bareRelPresent) {
        stagedByKey.delete(key);
        changed = true;
        if (rec.uploadName) {
          void removeMixedFilesFromPageComposer(doc, 'gemini', {
            names: [rec.uploadName, rec.displayPath],
            preserveFocus: true,
          });
        }
      }
    }
    if (changed) {
      syncBarPositionAndState();
    }
  }

  function evaluateComposerCaret(immediate = false): void {
    if (!isActiveSurface() || !bridgeCtx?.selectedWorkspaceId) {
      closeSuggestPopover();
      return;
    }
    const caretCtx = readGeminiCaretTokenContext(doc);
    if (!caretCtx) {
      closeSuggestPopover();
      return;
    }
    const hints = bridgeCtx.workspaces.map((w) => w.displayHint).filter(Boolean);
    const atMatch = parseActiveAtMentionAtCaret(caretCtx.blockText, caretCtx.caretOffset, {
      workspaceRootHints: hints,
    });
    if (!atMatch) {
      yieldedToNativeExtensions = false;
      closeSuggestPopover();
      return;
    }
    if (yieldedToNativeExtensions) {
      return;
    }

    const queryChanged = activeAtMatch?.cleanPathQuery !== atMatch.cleanPathQuery;
    activeCaretCtx = caretCtx;
    activeAtMatch = atMatch;

    if (!queryChanged && !popEl.hidden) {
      return;
    }

    const seq = ++reqSeq;
    if (fileItems.length === 0) {
      renderSuggestPopover(true);
    }
    const execFetch = () => {
      void sendBridge({
        channel: 'gcb:composer-bridge',
        action: 'suggestFiles',
        workspaceId: bridgeCtx?.selectedWorkspaceId ?? undefined,
        query: atMatch.cleanPathQuery,
        limit: 20,
        includeDirs: true,
      }).then((resp) => {
        if (seq !== reqSeq || !activeAtMatch) return;
        if (resp && resp.ok && 'items' in resp) {
          fileItems = resp.items;
          isMultiFolder = resp.isMultiFolder;
        } else {
          fileItems = [];
        }
        selectedIdx = 0;
        renderSuggestPopover(false);
      });
    };
    if (immediate) {
      execFetch();
    } else {
      setTimeout(execFetch, 20);
    }
  }

  function findNativeSendButton(): HTMLButtonElement | null {
    for (const sel of GEMINI_SELECTORS.sendButtons) {
      const btn = doc.querySelector<HTMLButtonElement>(sel);
      if (btn && !isInsideGcbUi(btn) && !btn.disabled) {
        return btn;
      }
    }
    return null;
  }

  /**
   * Checks whether the outgoing native Gemini prompt contains any in-flight or hand-typed unmounted
   * `@path` mentions. If so, returns the pending Promises that must settle before native send fires!
   */
  function collectPendingMountsBeforeSubmit(): Promise<boolean>[] {
    const plain = readGeminiComposerPlainText(doc);
    const parsed = extractAllFileMentionsFromText(plain);
    const pending: Promise<boolean>[] = [];

    for (const m of parsed) {
      const key = `${m.relativePath}::${m.startLine ?? ''}::${m.endLine ?? ''}`;
      const existing = stagedByKey.get(key);
      if (existing) {
        if (existing.state === 'mounting' && existing.promise) {
          pending.push(existing.promise);
        }
      } else if (bridgeCtx?.selectedWorkspaceId) {
        const displayPath = m.startLine
          ? `${m.relativePath}:${m.startLine}${m.endLine && m.endLine !== m.startLine ? `-${m.endLine}` : ''}`
          : m.relativePath;
        pending.push(
          mountLocalFileAttachment({
            tokenKey: key,
            displayPath,
            relativePath: m.relativePath,
            startLine: m.startLine,
            endLine: m.endLine,
          }),
        );
      }
    }
    return pending;
  }

  function gateAndContinueNativeSend(originalEvent: Event): void {
    if (gatingSendInFlight) {
      originalEvent.preventDefault();
      originalEvent.stopImmediatePropagation();
      return;
    }
    const pending = collectPendingMountsBeforeSubmit();
    if (pending.length === 0) {
      // All @files already prewarmed & settled — clear chip strip right after native send
      setTimeout(() => {
        stagedByKey.clear();
        syncBarPositionAndState();
      }, 150);
      return;
    }

    originalEvent.preventDefault();
    originalEvent.stopImmediatePropagation();
    gatingSendInFlight = true;
    void Promise.all(pending).finally(() => {
      gatingSendInFlight = false;
      const sendBtn = findNativeSendButton();
      if (sendBtn) {
        sendBtn.click();
      }
      setTimeout(() => {
        stagedByKey.clear();
        syncBarPositionAndState();
      }, 180);
    });
  }

  wsBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!wsMenuEl.hidden) {
      closeWsPopover();
      return;
    }
    wsMenuEl.replaceChildren();
    const hdr = doc.createElement('div');
    hdr.className = 'gcb-pop-tabs';
    hdr.textContent = '切换当前标签页绑定的本地工作区';
    wsMenuEl.appendChild(hdr);

    const list = doc.createElement('div');
    list.className = 'gcb-list';
    for (const ws of bridgeCtx?.workspaces ?? []) {
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = `gcb-item${ws.workspaceId === bridgeCtx?.selectedWorkspaceId ? ' is-selected' : ''}`;
      btn.dataset.testid = 'gcb-native-ws-option';
      const main = doc.createElement('span');
      main.className = 'gcb-item-main';
      const nm = doc.createElement('span');
      nm.className = 'gcb-item-name';
      nm.textContent = ws.name;
      const hint = doc.createElement('span');
      hint.className = 'gcb-item-dir';
      hint.textContent = ws.displayHint;
      main.append(nm, hint);
      btn.appendChild(main);
      btn.addEventListener('click', () => {
        closeWsPopover();
        void sendBridge({
          channel: 'gcb:composer-bridge',
          action: 'selectWorkspace',
          workspaceId: ws.workspaceId,
        }).then((resp) => {
          if (resp && resp.ok && 'context' in resp) {
            bridgeCtx = resp.context;
            syncBarPositionAndState();
          }
        });
      });
      list.appendChild(btn);
    }
    wsMenuEl.appendChild(list);
    wsMenuEl.hidden = false;
    const r = wsBtn.getBoundingClientRect();
    const vh = win.innerHeight || 800;
    wsMenuEl.style.left = `${Math.max(12, Math.round(r.left))}px`;
    wsMenuEl.style.bottom = `${Math.max(12, Math.round(vh - r.top + 8))}px`;
  });

  atBtn.addEventListener('click', (e) => {
    if (!allowUntrusted && !e.isTrusted) return;
    e.stopPropagation();
    const input = findActiveGeminiComposer(doc);
    if (!input) return;
    input.focus();
    const ctx = readGeminiCaretTokenContext(doc, input);
    if (ctx) {
      const before = ctx.blockText.slice(0, ctx.caretOffset);
      const ins = before.length > 0 && !/\s$/.test(before) ? ' @' : '@';
      replaceGeminiComposerTokenRange(doc, ctx, ctx.caretOffset, ctx.caretOffset, ins);
    }
    yieldedToNativeExtensions = false;
    evaluateComposerCaret(true);
  });

  handoffBtn.addEventListener('click', (e) => {
    if (!allowUntrusted && !e.isTrusted) return;
    e.stopPropagation();
    const draft = readGeminiComposerPlainText(doc);
    closeSuggestPopover();
    stagedByKey.clear();
    void sendBridge({
      channel: 'gcb:composer-bridge',
      action: 'handoffToWorkbench',
      draftText: draft,
      workspaceId: bridgeCtx?.selectedWorkspaceId ?? undefined,
    });
  });

  const onInput = (e: Event) => {
    const ie = e as InputEvent;
    if (ie.isComposing) return;
    const composer = findActiveGeminiComposer(doc);
    if (!composer || !(e.target instanceof Node) || !composer.contains(e.target)) return;
    reconcileStagedMentionsWithDraft();
    evaluateComposerCaret(false);
  };

  const onCompositionEnd = (e: CompositionEvent) => {
    const composer = findActiveGeminiComposer(doc);
    if (!composer || !(e.target instanceof Node) || !composer.contains(e.target)) return;
    evaluateComposerCaret(true);
  };

  const onCaptureKeyDown = (e: KeyboardEvent) => {
    if (!isActiveSurface() || e.isComposing || e.keyCode === 229) return;
    const composer = findActiveGeminiComposer(doc);
    if (!composer || !(e.target instanceof Node) || !composer.contains(e.target)) return;

    // `Alt+@` (or `Alt+2`) toggles between GCB Local Files and Gemini Native @Extensions
    if (e.altKey && (e.key === '@' || e.key === '2')) {
      e.preventDefault();
      e.stopImmediatePropagation();
      yieldedToNativeExtensions = !yieldedToNativeExtensions;
      if (yieldedToNativeExtensions) {
        popEl.hidden = true;
        setSuppressNativeAtOverlay(false);
      } else {
        evaluateComposerCaret(true);
      }
      return;
    }

    if (!popEl.hidden && activeAtMatch && !yieldedToNativeExtensions) {
      if (e.key === 'ArrowDown' && fileItems.length > 0) {
        e.preventDefault();
        e.stopImmediatePropagation();
        selectedIdx = (selectedIdx + 1) % fileItems.length;
        renderSuggestPopover(false);
        return;
      }
      if (e.key === 'ArrowUp' && fileItems.length > 0) {
        e.preventDefault();
        e.stopImmediatePropagation();
        selectedIdx = (selectedIdx - 1 + fileItems.length) % fileItems.length;
        renderSuggestPopover(false);
        return;
      }
      if (e.key === 'Enter' && !e.shiftKey && fileItems.length > 0) {
        if (!allowUntrusted && !e.isTrusted) return;
        const chosen = fileItems[selectedIdx];
        if (chosen) {
          e.preventDefault();
          e.stopImmediatePropagation();
          selectFileCandidate(chosen, false);
          return;
        }
      }
      if (e.key === 'Tab' && !e.shiftKey && fileItems.length > 0) {
        if (!allowUntrusted && !e.isTrusted) return;
        const chosen = fileItems[selectedIdx];
        if (chosen) {
          e.preventDefault();
          e.stopImmediatePropagation();
          selectFileCandidate(chosen, true);
          return;
        }
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        closeSuggestPopover();
        return;
      }
    }

    // Native Enter submit gate when `@file` mount is still settling or hand-typed
    if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.altKey && popEl.hidden) {
      if (!allowUntrusted && !e.isTrusted) return;
      gateAndContinueNativeSend(e);
    }
  };

  const onCaptureClick = (e: MouseEvent) => {
    const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
    if (path.includes(hostEl)) return;
    closeWsPopover();
    const target = e.target as HTMLElement | null;
    const composer = findActiveGeminiComposer(doc);
    if (!target || !composer || !composer.contains(target)) {
      closeSuggestPopover();
    }

    // Check if user clicked Gemini's native Send button while local @files need settling
    if (isActiveSurface() && target && (allowUntrusted || e.isTrusted)) {
      for (const sel of GEMINI_SELECTORS.sendButtons) {
        const btn = target.closest<HTMLButtonElement>(sel);
        if (btn && !isInsideGcbUi(btn)) {
          gateAndContinueNativeSend(e);
          break;
        }
      }
    }
  };

  async function refreshContext(): Promise<void> {
    if (!isActiveSurface()) return;
    const resp = await sendBridge({ channel: 'gcb:composer-bridge', action: 'getContext' });
    if (resp && resp.ok && 'context' in resp) {
      bridgeCtx = resp.context;
      syncBarPositionAndState();
    }
  }

  const layoutTimer = setInterval(() => {
    if ((win.location?.href ?? '') !== lastHref) {
      lastHref = win.location?.href ?? '';
      stagedByKey.clear();
      closeSuggestPopover();
    }
    syncBarPositionAndState();
  }, 900);

  doc.addEventListener('input', onInput, true);
  doc.addEventListener('compositionend', onCompositionEnd as EventListener, true);
  doc.addEventListener('keydown', onCaptureKeyDown, true);
  doc.addEventListener('click', onCaptureClick, true);
  win.addEventListener('resize', syncBarPositionAndState);

  void refreshContext();

  return {
    setWorkbenchMode(nextMode) {
      workbenchMode = nextMode;
      syncBarPositionAndState();
      if (isActiveSurface()) {
        void refreshContext();
      }
    },
    setPageSupported(supported) {
      pageSupported = supported;
      syncBarPositionAndState();
      if (isActiveSurface()) {
        void refreshContext();
      }
    },
    refreshContext,
    getShadowRootForTesting() {
      return shadow;
    },
    dispose() {
      clearInterval(layoutTimer);
      closeSuggestPopover();
      closeWsPopover();
      setSuppressNativeAtOverlay(false);
      doc.removeEventListener('input', onInput, true);
      doc.removeEventListener('compositionend', onCompositionEnd as EventListener, true);
      doc.removeEventListener('keydown', onCaptureKeyDown, true);
      doc.removeEventListener('click', onCaptureClick, true);
      win.removeEventListener('resize', syncBarPositionAndState);
      hostEl.remove();
    },
  };
}
