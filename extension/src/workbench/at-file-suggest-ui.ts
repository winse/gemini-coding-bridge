import { WorkspaceFileSuggestItem } from '../native/client';
import { getPlatformDescriptor } from '../platform/registry';
import { BridgeDashboardState } from '../runtime-messages';
import { SubagentSummaryRecord } from '../storage/indexeddb';
import {
  ActiveAtMentionMatch,
  ActiveSlashCommandMatch,
  BUILTIN_WORKBENCH_SLASH_COMMANDS,
  BuiltinSlashCommandDef,
  formatCompletedMentionToken,
  GEMINI_CLOUD_CONNECTORS,
  parseActiveAtMentionAtCaret,
  parseActiveSlashCommandAtCaret,
} from './at-mention-parser';
import { measureTextareaCaretViewportRect } from './textarea-caret';

export interface WorkbenchAtSuggestController {
  suggestWorkspaceFiles(params: {
    query: string;
    limit?: number;
    includeDirs?: boolean;
  }): Promise<{
    items: WorkspaceFileSuggestItem[];
    totalIndexed?: number;
    isMultiFolder?: boolean;
  }>;
}

export interface WorkbenchAtSuggestHandle {
  updateDashboardState(state: BridgeDashboardState | null): void;
  triggerAtSuggestOnComposer(): void;
  isOpen(): boolean;
  close(): void;
  dispose(): void;
}

type SuggestCandidate =
  | {
      kind: 'subagent';
      subagent: SubagentSummaryRecord;
    }
  | {
      kind: 'file';
      item: WorkspaceFileSuggestItem;
      isMultiFolder: boolean;
    }
  | {
      kind: 'connector';
      handle: string;
      label: string;
      description: string;
    }
  | {
      kind: 'slash';
      def: BuiltinSlashCommandDef;
    };

interface LruEntry {
  ts: number;
  items: WorkspaceFileSuggestItem[];
  isMultiFolder: boolean;
}

const TARGET_TEXTAREA_SELECTOR =
  '[data-testid="wb-composer-input"], [data-testid="wb-inline-edit-textarea"]';

const CACHE_MAX_ENTRIES = 32;
const CACHE_TTL_MS = 5_000;

function formatCompactBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function badgeForPath(relPath: string, isDir: boolean): { text: string; cls: string } {
  if (isDir) return { text: 'DIR', cls: 'is-dir' };
  const lower = relPath.toLowerCase();
  const ext = lower.includes('.') ? lower.slice(lower.lastIndexOf('.') + 1) : '';
  switch (ext) {
    case 'ts':
    case 'tsx':
      return { text: 'TS', cls: 'is-ts' };
    case 'js':
    case 'jsx':
    case 'mjs':
      return { text: 'JS', cls: 'is-js' };
    case 'rs':
      return { text: 'RS', cls: 'is-rs' };
    case 'py':
      return { text: 'PY', cls: 'is-py' };
    case 'md':
      return { text: 'MD', cls: 'is-md' };
    case 'json':
    case 'toml':
    case 'yaml':
    case 'yml':
      return { text: 'CFG', cls: 'is-cfg' };
    case 'css':
    case 'html':
      return { text: ext.toUpperCase(), cls: 'is-web' };
    case 'png':
    case 'jpg':
    case 'jpeg':
    case 'webp':
    case 'gif':
    case 'svg':
      return { text: 'IMG', cls: 'is-img' };
    case 'pdf':
      return { text: 'PDF', cls: 'is-pdf' };
    default:
      return { text: (ext.slice(0, 3) || 'FILE').toUpperCase(), cls: 'is-file' };
  }
}

/**
 * Renders `text` into `container` using pure DOM Text/Mark nodes (zero `innerHTML`, Trusted-Types safe),
 * highlighting UTF-16 code-unit offsets present in `highlightSet` offset by `baseOffset`.
 */
export function appendHighlightedPathText(
  doc: Document,
  container: HTMLElement,
  text: string,
  highlightSet: ReadonlySet<number>,
  baseOffset = 0,
): void {
  if (highlightSet.size === 0) {
    container.textContent = text;
    return;
  }
  let runStart = 0;
  let runHighlighted = highlightSet.has(baseOffset);

  for (let i = 1; i <= text.length; i += 1) {
    const isEnd = i === text.length;
    const nextHighlighted = !isEnd && highlightSet.has(baseOffset + i);
    if (isEnd || nextHighlighted !== runHighlighted) {
      const slice = text.slice(runStart, i);
      if (slice) {
        if (runHighlighted) {
          const mark = doc.createElement('mark');
          mark.className = 'gcb-at-hl';
          mark.textContent = slice;
          container.appendChild(mark);
        } else {
          container.appendChild(doc.createTextNode(slice));
        }
      }
      runStart = i;
      runHighlighted = nextHighlighted;
    }
  }
}

export function mountWorkbenchAtFileSuggest(
  root: HTMLElement,
  controller: WorkbenchAtSuggestController,
  doc: Document = document,
): WorkbenchAtSuggestHandle {
  let latestState: BridgeDashboardState | null = null;
  let activeTextarea: HTMLTextAreaElement | null = null;
  let activeAtMatch: ActiveAtMentionMatch | null = null;
  let activeSlashMatch: ActiveSlashCommandMatch | null = null;
  let popoverEl: HTMLDivElement | null = null;
  let candidates: SuggestCandidate[] = [];
  let selectedIdx = 0;
  let requestSeq = 0;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let forceOpenFenceOnce = false;
  const cache = new Map<string, LruEntry>();

  function getWorkspaceCacheKey(query: string): string {
    const wsId =
      latestState?.checkpoint?.binding.workspaceId ??
      latestState?.preferences?.selectedWorkspaceId ??
      latestState?.workspaces?.[0]?.workspaceId ??
      'none';
    const projId = latestState?.checkpoint?.projectId ?? latestState?.preferences?.selectedProjectId ?? '';
    return `${wsId}::${projId}::${query}`;
  }

  function getWorkspaceRootHints(): string[] {
    return (latestState?.workspaces ?? []).map((w) => w.displayHint).filter(Boolean);
  }

  function getActiveSubagents(queryLower: string): SubagentSummaryRecord[] {
    const subs = latestState?.checkpoint?.subagents ?? [];
    if (subs.length === 0) return [];
    if (!queryLower) return subs.slice(0, 5);
    return subs
      .filter(
        (s) =>
          (s.subagentId ?? '').toLowerCase().includes(queryLower) ||
          (s.title ?? '').toLowerCase().includes(queryLower) ||
          (s.role ?? '').toLowerCase().includes(queryLower),
      )
      .slice(0, 5);
  }

  function getMatchingCloudConnectors(queryLower: string) {
    if (
      latestState?.activeTabGemini?.platform &&
      !getPlatformDescriptor(latestState.activeTabGemini.platform).capabilities.supportsCloudConnectors
    ) {
      return [];
    }
    if (!queryLower) {
      return GEMINI_CLOUD_CONNECTORS.slice(0, 3);
    }
    if (queryLower.includes('/') || queryLower.includes('.')) {
      return [];
    }
    return GEMINI_CLOUD_CONNECTORS.filter(
      (c) =>
        c.label.toLowerCase().includes(queryLower) ||
        c.handle.slice(1).toLowerCase().includes(queryLower),
    );
  }

  function closePopover(): void {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    activeAtMatch = null;
    activeSlashMatch = null;
    candidates = [];
    selectedIdx = 0;
    if (popoverEl) {
      popoverEl.remove();
      popoverEl = null;
    }
  }

  function ensurePopoverElement(): HTMLDivElement {
    if (popoverEl && popoverEl.isConnected) {
      return popoverEl;
    }
    const pop = doc.createElement('div');
    pop.className = 'wb-at-suggest-popover';
    pop.dataset.testid = 'wb-at-suggest-popover';
    pop.setAttribute('role', 'listbox');
    pop.setAttribute('data-gcb-ui', 'true');
    (doc.body ?? root).appendChild(pop);
    popoverEl = pop;
    return pop;
  }

  function positionPopover(textarea: HTMLTextAreaElement, anchorOffset: number): void {
    if (!popoverEl) return;
    const caret = measureTextareaCaretViewportRect(textarea, anchorOffset);
    const win = doc.defaultView ?? window;
    const vw = win.innerWidth || 1200;
    const vh = win.innerHeight || 800;
    const popWidth = Math.min(440, vw - 24);
    popoverEl.style.width = `${popWidth}px`;

    const left = Math.max(12, Math.min(vw - popWidth - 12, caret.left));
    popoverEl.style.left = `${Math.round(left)}px`;

    const spaceAbove = caret.top - 12;
    const spaceBelow = vh - caret.bottom - 12;
    if (spaceAbove >= 220 || spaceAbove >= spaceBelow) {
      popoverEl.style.top = 'auto';
      popoverEl.style.bottom = `${Math.round(vh - caret.top + 6)}px`;
      popoverEl.style.maxHeight = `${Math.min(340, Math.max(150, spaceAbove - 8))}px`;
    } else {
      popoverEl.style.bottom = 'auto';
      popoverEl.style.top = `${Math.round(caret.bottom + 6)}px`;
      popoverEl.style.maxHeight = `${Math.min(340, Math.max(150, spaceBelow - 8))}px`;
    }
  }

  function replaceTextareaRange(
    textarea: HTMLTextAreaElement,
    start: number,
    end: number,
    replacement: string,
  ): void {
    const before = textarea.value.slice(0, start);
    const after = textarea.value.slice(end);
    const nextValue = `${before}${replacement}${after}`;
    const nextCaret = before.length + replacement.length;

    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
    if (setter) {
      setter.call(textarea, nextValue);
    } else {
      textarea.value = nextValue;
    }
    textarea.focus();
    textarea.setSelectionRange(nextCaret, nextCaret);
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function applyCandidate(cand: SuggestCandidate, viaTabKey = false): void {
    const ta = activeTextarea;
    if (!ta || !ta.isConnected) {
      closePopover();
      return;
    }

    if (cand.kind === 'slash') {
      if (activeSlashMatch) {
        replaceTextareaRange(
          ta,
          activeSlashMatch.startOffset,
          activeSlashMatch.endOffset,
          `${cand.def.command}`,
        );
      }
      closePopover();
      return;
    }

    if (!activeAtMatch) {
      closePopover();
      return;
    }

    if (cand.kind === 'subagent') {
      replaceTextareaRange(
        ta,
        activeAtMatch.startOffset,
        activeAtMatch.endOffset,
        `@${cand.subagent.subagentId} `,
      );
      closePopover();
      return;
    }

    if (cand.kind === 'connector') {
      replaceTextareaRange(
        ta,
        activeAtMatch.startOffset,
        activeAtMatch.endOffset,
        `${cand.handle} `,
      );
      closePopover();
      return;
    }

    const drillDown = viaTabKey && cand.item.isDir;
    const token = formatCompletedMentionToken({
      relativePath: cand.item.relativePath,
      folderName: cand.item.folderName,
      isMultiFolder: cand.isMultiFolder,
      isPrimaryWorkspace: cand.item.isPrimaryWorkspace,
      isDir: cand.item.isDir,
      lineRangeSuffix: activeAtMatch.lineRangeSuffix,
      drillDownDir: drillDown,
    });
    replaceTextareaRange(ta, activeAtMatch.startOffset, activeAtMatch.endOffset, token);
    if (drillDown) {
      // Immediately refresh inside the selected directory!
      evaluateTextarea(ta, true);
    } else {
      closePopover();
    }
  }

  function renderCandidates(loading = false): void {
    const ta = activeTextarea;
    const anchorOffset = activeAtMatch?.startOffset ?? activeSlashMatch?.startOffset ?? 0;
    if (!ta || (!activeAtMatch && !activeSlashMatch)) {
      closePopover();
      return;
    }

    if (candidates.length === 0 && !loading) {
      // Show compact empty state only when user explicitly typed `@...` and workspaces are missing
      const hasWs = (latestState?.workspaces?.length ?? 0) > 0;
      if (hasWs) {
        closePopover();
        return;
      }
    }

    const pop = ensurePopoverElement();
    pop.replaceChildren();

    const listEl = doc.createElement('div');
    listEl.className = 'wb-at-suggest-list';

    if (candidates.length === 0) {
      const empty = doc.createElement('div');
      empty.className = 'wb-at-suggest-empty';
      empty.textContent = loading
        ? '正在检索本地工作区文件...'
        : (latestState?.workspaces?.length ?? 0) === 0
          ? '尚未授权本地工作区目录，请先在左侧点击「+ 授权」'
          : '无匹配的本地文件';
      listEl.appendChild(empty);
    } else {
      selectedIdx = Math.max(0, Math.min(selectedIdx, candidates.length - 1));
      let currentGroup = '';

      candidates.forEach((cand, idx) => {
        const groupLabel =
          cand.kind === 'slash'
            ? '快捷指令'
            : cand.kind === 'subagent'
              ? '当前会话子代理'
              : cand.kind === 'file'
                ? '本地工作区文件与目录'
                : 'Gemini 云端 @扩展';
        if (groupLabel !== currentGroup) {
          currentGroup = groupLabel;
          const hdr = doc.createElement('div');
          hdr.className = 'wb-at-suggest-group';
          hdr.textContent = groupLabel;
          listEl.appendChild(hdr);
        }

        const row = doc.createElement('button');
        row.type = 'button';
        row.className = `wb-at-suggest-item${idx === selectedIdx ? ' is-selected' : ''}`;
        row.dataset.testid = 'wb-at-suggest-item';
        row.dataset.kind = cand.kind;
        row.setAttribute('role', 'option');
        row.setAttribute('aria-selected', String(idx === selectedIdx));

        if (cand.kind === 'slash') {
          const badge = doc.createElement('span');
          badge.className = 'wb-at-badge is-cmd';
          badge.textContent = '/';
          const main = doc.createElement('span');
          main.className = 'wb-at-item-main';
          const name = doc.createElement('span');
          name.className = 'wb-at-item-name';
          name.textContent = cand.def.command;
          const dir = doc.createElement('span');
          dir.className = 'wb-at-item-dir';
          dir.textContent = `${cand.def.title} — ${cand.def.description}`;
          main.append(name, dir);
          row.append(badge, main);
        } else if (cand.kind === 'subagent') {
          const badge = doc.createElement('span');
          badge.className = 'wb-at-badge is-sub';
          badge.textContent = 'AG';
          const main = doc.createElement('span');
          main.className = 'wb-at-item-main';
          const name = doc.createElement('span');
          name.className = 'wb-at-item-name';
          name.textContent = `@${cand.subagent.subagentId}`;
          const dir = doc.createElement('span');
          dir.className = 'wb-at-item-dir';
          dir.textContent = `${cand.subagent.role} · ${cand.subagent.title}`;
          main.append(name, dir);
          row.append(badge, main);
        } else if (cand.kind === 'connector') {
          const badge = doc.createElement('span');
          badge.className = 'wb-at-badge is-cloud';
          badge.textContent = '@';
          const main = doc.createElement('span');
          main.className = 'wb-at-item-main';
          const name = doc.createElement('span');
          name.className = 'wb-at-item-name';
          name.textContent = cand.handle;
          const dir = doc.createElement('span');
          dir.className = 'wb-at-item-dir';
          dir.textContent = cand.description;
          main.append(name, dir);
          row.append(badge, main);
        } else {
          const { item } = cand;
          const bMeta = badgeForPath(item.relativePath, item.isDir);
          const badge = doc.createElement('span');
          badge.className = `wb-at-badge ${bMeta.cls}`;
          badge.textContent = bMeta.text;

          const main = doc.createElement('span');
          main.className = 'wb-at-item-main';

          const slashIdx = item.relativePath.lastIndexOf('/');
          const baseName = slashIdx >= 0 ? item.relativePath.slice(slashIdx + 1) : item.relativePath;
          const parentDir = slashIdx >= 0 ? item.relativePath.slice(0, slashIdx) : '';
          const hlSet = new Set<number>(item.matchIndices ?? []);

          const name = doc.createElement('span');
          name.className = 'wb-at-item-name';
          appendHighlightedPathText(
            doc,
            name,
            item.isDir ? `${baseName}/` : baseName,
            hlSet,
            slashIdx >= 0 ? slashIdx + 1 : 0,
          );

          const dir = doc.createElement('span');
          dir.className = 'wb-at-item-dir';
          const folderPrefix =
            cand.isMultiFolder && !item.isPrimaryWorkspace ? `${item.folderName} · ` : '';
          if (folderPrefix) {
            dir.appendChild(doc.createTextNode(folderPrefix));
          }
          if (parentDir) {
            appendHighlightedPathText(doc, dir, parentDir, hlSet, 0);
          }

          main.append(name, dir);

          const metaRight = doc.createElement('span');
          metaRight.className = 'wb-at-item-meta';
          if (item.gitActive) {
            const gitDot = doc.createElement('span');
            gitDot.className = 'wb-at-git-badge';
            gitDot.title = 'Git 工作区有未提交变更';
            gitDot.textContent = 'M';
            metaRight.appendChild(gitDot);
          }
          if (!item.isDir && item.size > 0) {
            const sz = doc.createElement('span');
            sz.className = 'wb-at-size';
            sz.textContent = formatCompactBytes(item.size);
            metaRight.appendChild(sz);
          }

          row.append(badge, main, metaRight);
        }

        row.addEventListener('mouseenter', () => {
          if (selectedIdx === idx) return;
          selectedIdx = idx;
          const items = listEl.querySelectorAll<HTMLElement>('.wb-at-suggest-item');
          items.forEach((el, i) => {
            el.classList.toggle('is-selected', i === selectedIdx);
            el.setAttribute('aria-selected', String(i === selectedIdx));
          });
        });
        row.addEventListener('mousedown', (e) => {
          // Prevent textarea blur before selection completes
          e.preventDefault();
          applyCandidate(cand, false);
        });
        listEl.appendChild(row);
      });
    }

    const footer = doc.createElement('div');
    footer.className = 'wb-at-suggest-footer';
    footer.textContent = activeSlashMatch
      ? '↑↓ 选择 · Enter 填入快捷命令 · Esc 关闭'
      : '↑↓ 选择 · Enter 确认 · Tab 展开目录 · 支持 :行号 切片 · Esc 关闭';

    pop.append(listEl, footer);
    positionPopover(ta, anchorOffset);

    const activeRow = listEl.querySelector<HTMLElement>('.wb-at-suggest-item.is-selected');
    activeRow?.scrollIntoView?.({ block: 'nearest' });
  }

  function buildCombinedAtCandidates(
    query: string,
    fileItems: WorkspaceFileSuggestItem[],
    isMultiFolder: boolean,
  ): SuggestCandidate[] {
    const qLower = query.toLowerCase();
    const out: SuggestCandidate[] = [];

    for (const sub of getActiveSubagents(qLower)) {
      out.push({ kind: 'subagent', subagent: sub });
    }
    for (const item of fileItems) {
      out.push({ kind: 'file', item, isMultiFolder });
    }
    for (const conn of getMatchingCloudConnectors(qLower)) {
      out.push({
        kind: 'connector',
        handle: conn.handle,
        label: conn.label,
        description: conn.description,
      });
    }
    return out;
  }

  function fetchAndRenderAtQuery(match: ActiveAtMentionMatch, immediate = false): void {
    const query = match.cleanPathQuery;
    const cacheKey = getWorkspaceCacheKey(query);
    const now = Date.now();
    const cached = cache.get(cacheKey);
    if (cached && now - cached.ts <= CACHE_TTL_MS) {
      candidates = buildCombinedAtCandidates(query, cached.items, cached.isMultiFolder);
      selectedIdx = 0;
      renderCandidates(false);
      return;
    }

    const runFetch = () => {
      const seq = ++requestSeq;
      if (candidates.length === 0) {
        candidates = buildCombinedAtCandidates(query, [], false);
        renderCandidates(true);
      }
      void controller
        .suggestWorkspaceFiles({
          query,
          limit: 24,
          includeDirs: true,
        })
        .then((res) => {
          if (seq !== requestSeq || !activeAtMatch) return;
          const items = Array.isArray(res?.items) ? res.items : [];
          const isMulti = Boolean(res?.isMultiFolder);
          if (cache.size >= CACHE_MAX_ENTRIES) {
            const oldest = cache.keys().next().value;
            if (oldest !== undefined) cache.delete(oldest);
          }
          cache.set(cacheKey, { ts: Date.now(), items, isMultiFolder: isMulti });
          candidates = buildCombinedAtCandidates(query, items, isMulti);
          selectedIdx = 0;
          renderCandidates(false);
        })
        .catch(() => {
          if (seq !== requestSeq || !activeAtMatch) return;
          candidates = buildCombinedAtCandidates(query, [], false);
          renderCandidates(false);
        });
    };

    if (debounceTimer) clearTimeout(debounceTimer);
    if (immediate) {
      runFetch();
    } else {
      debounceTimer = setTimeout(runFetch, 24);
    }
  }

  function evaluateTextarea(ta: HTMLTextAreaElement, immediate = false): void {
    if (!ta.isConnected || ta.disabled || ta.readOnly) {
      closePopover();
      return;
    }
    const selStart = ta.selectionStart ?? ta.value.length;
    const selEnd = ta.selectionEnd ?? selStart;
    if (selStart !== selEnd) {
      closePopover();
      return;
    }

    // 1. Check `/` slash command at start of main composer only
    if (ta.matches('[data-testid="wb-composer-input"]')) {
      const slash = parseActiveSlashCommandAtCaret(ta.value, selStart);
      if (slash) {
        const matchedDefs = BUILTIN_WORKBENCH_SLASH_COMMANDS.filter((d) =>
          d.command.slice(1).startsWith(slash.query),
        );
        if (matchedDefs.length > 0) {
          activeTextarea = ta;
          activeSlashMatch = slash;
          activeAtMatch = null;
          candidates = matchedDefs.map((def) => ({ kind: 'slash', def }));
          selectedIdx = 0;
          renderCandidates(false);
          return;
        }
      }
    }

    // 2. Check `@` mention
    const atMatch = parseActiveAtMentionAtCaret(ta.value, selStart, {
      workspaceRootHints: getWorkspaceRootHints(),
      forceOpenInCodeFence: forceOpenFenceOnce,
    });
    if (!atMatch) {
      forceOpenFenceOnce = false;
      closePopover();
      return;
    }

    const prevQuery = activeAtMatch?.cleanPathQuery;
    activeTextarea = ta;
    activeAtMatch = atMatch;
    activeSlashMatch = null;
    if (prevQuery !== atMatch.cleanPathQuery || !popoverEl) {
      fetchAndRenderAtQuery(atMatch, immediate);
    } else {
      positionPopover(ta, atMatch.startOffset);
    }
  }

  const onInput = (e: Event) => {
    const ie = e as InputEvent;
    if (ie.isComposing) return;
    const target = e.target;
    if (target instanceof HTMLTextAreaElement && target.matches(TARGET_TEXTAREA_SELECTOR)) {
      evaluateTextarea(target, false);
    }
  };

  const onCompositionEnd = (e: CompositionEvent) => {
    const target = e.target;
    if (target instanceof HTMLTextAreaElement && target.matches(TARGET_TEXTAREA_SELECTOR)) {
      evaluateTextarea(target, true);
    }
  };

  const onClickOrFocus = (e: Event) => {
    const target = e.target as HTMLElement | null;
    if (popoverEl && target && popoverEl.contains(target)) {
      return;
    }
    if (target instanceof HTMLTextAreaElement && target.matches(TARGET_TEXTAREA_SELECTOR)) {
      evaluateTextarea(target, false);
      return;
    }
    closePopover();
  };

  const onCaptureKeyDown = (e: KeyboardEvent) => {
    if (e.isComposing || e.keyCode === 229) {
      return;
    }
    const target = e.target;
    if (
      target instanceof HTMLTextAreaElement &&
      target.matches(TARGET_TEXTAREA_SELECTOR) &&
      e.key === ' ' &&
      e.ctrlKey
    ) {
      e.preventDefault();
      forceOpenFenceOnce = true;
      evaluateTextarea(target, true);
      return;
    }

    if (!popoverEl || candidates.length === 0) {
      if (popoverEl && e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        closePopover();
      }
      return;
    }

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      e.stopImmediatePropagation();
      selectedIdx = (selectedIdx + 1) % candidates.length;
      renderCandidates(false);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      e.stopImmediatePropagation();
      selectedIdx = (selectedIdx - 1 + candidates.length) % candidates.length;
      renderCandidates(false);
    } else if (e.key === 'Enter' && !e.shiftKey) {
      const chosen = candidates[selectedIdx];
      if (chosen) {
        e.preventDefault();
        e.stopImmediatePropagation();
        applyCandidate(chosen, false);
      }
    } else if (e.key === 'Tab' && !e.shiftKey) {
      const chosen = candidates[selectedIdx];
      if (chosen) {
        e.preventDefault();
        e.stopImmediatePropagation();
        applyCandidate(chosen, true);
      }
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopImmediatePropagation();
      closePopover();
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      setTimeout(() => {
        if (activeTextarea) evaluateTextarea(activeTextarea, false);
      }, 0);
    }
  };

  root.addEventListener('input', onInput);
  root.addEventListener('compositionend', onCompositionEnd as EventListener);
  doc.addEventListener('click', onClickOrFocus);
  doc.addEventListener('keydown', onCaptureKeyDown, true);

  return {
    updateDashboardState(state) {
      const prevWs = latestState?.preferences?.selectedWorkspaceId;
      latestState = state;
      if (state?.preferences?.selectedWorkspaceId !== prevWs) {
        cache.clear();
      }
    },
    triggerAtSuggestOnComposer() {
      const ta = root.querySelector<HTMLTextAreaElement>('[data-testid="wb-composer-input"]');
      if (!ta) return;
      ta.focus();
      const pos = ta.selectionStart ?? ta.value.length;
      const before = ta.value.slice(0, pos);
      const needsLeadingSpace = before.length > 0 && !/[\s([{"'（【、，。：]$/.test(before);
      const ins = needsLeadingSpace ? ' @' : '@';
      replaceTextareaRange(ta, pos, ta.selectionEnd ?? pos, ins);
      evaluateTextarea(ta, true);
    },
    isOpen() {
      return Boolean(popoverEl && popoverEl.isConnected);
    },
    close() {
      closePopover();
    },
    dispose() {
      closePopover();
      root.removeEventListener('input', onInput);
      root.removeEventListener('compositionend', onCompositionEnd as EventListener);
      doc.removeEventListener('click', onClickOrFocus);
      doc.removeEventListener('keydown', onCaptureKeyDown, true);
    },
  };
}
