import { ChatMessage } from '../../storage/indexeddb';
import { createWorkbenchIcon, WorkbenchIconName } from '../icons';
import { el } from '../inspector';
import { renderSafeMarkdown } from '../markdown';
import {
  classifyCollapsedAssistantReply,
  CollapsedAssistantReplyInfo,
} from '../timeline';
import {
  ChatStreamStore,
  CollapsedDriftFoldEntry,
  formatShortTime,
  sanitizeAssistantProse,
} from './types';

export function renderCollapsedDriftReply(
  store: ChatStreamStore,
  foldKey: string,
  timestampMs: number,
  sanitizedText: string,
  info: CollapsedAssistantReplyInfo,
  onRender: () => void,
): HTMLElement {
  const isExpanded = store.expandedDriftReplies.has(foldKey);
  const box = el(
    'div',
    `wb-activity-group wb-drift-fold ${info.tone === 'warn' ? 'is-warn' : ''} ${isExpanded ? 'expanded' : ''}`.trim(),
  );
  box.dataset.testid = 'wb-drift-reply-fold';
  box.dataset.driftCategory = info.category;

  const toggle = el('button', 'wb-activity-head wb-drift-fold-head');
  toggle.type = 'button';
  toggle.dataset.testid = 'wb-drift-reply-toggle';
  toggle.setAttribute('aria-expanded', String(isExpanded));
  const timeText = formatShortTime(timestampMs);
  toggle.title = timeText ? `${info.tooltip} · ${timeText}` : info.tooltip;

  const iconName: WorkbenchIconName =
    info.category === 'capability_refusal' || info.tone === 'warn'
      ? 'alert-triangle'
      : 'list-return';
  toggle.append(
    createWorkbenchIcon(iconName, 'wb-svg-icon wb-activity-icon wb-drift-fold-icon'),
    el('span', 'wb-activity-label', info.label),
    el('span', 'wb-activity-detail', info.detail),
    createWorkbenchIcon('chevron-right', 'wb-svg-icon wb-activity-chevron'),
  );

  toggle.addEventListener('click', () => {
    if (store.expandedDriftReplies.has(foldKey)) store.expandedDriftReplies.delete(foldKey);
    else store.expandedDriftReplies.add(foldKey);
    onRender();
  });
  box.appendChild(toggle);

  if (isExpanded) {
    const rail = el('div', 'wb-activity-rail wb-drift-fold-rail');
    rail.dataset.testid = 'wb-drift-reply-body';
    const captionText = timeText ? `${info.caption} · ${timeText}` : info.caption;
    rail.appendChild(el('div', 'wb-drift-fold-caption', captionText));
    const proseHost = el('div', 'md-body wb-drift-fold-prose');
    renderSafeMarkdown(proseHost, sanitizedText);
    rail.appendChild(proseHost);
    box.appendChild(rail);
  }

  return box;
}

export function renderCollapsedDriftReplyGroup(
  store: ChatStreamStore,
  entries: readonly CollapsedDriftFoldEntry[],
  onRender: () => void,
): HTMLElement {
  if (entries.length === 1) {
    const only = entries[0]!;
    return renderCollapsedDriftReply(
      store,
      only.foldKey,
      only.timestampMs,
      only.sanitizedText,
      only.info,
      onRender,
    );
  }

  const groupKey = `group:${entries[0]!.foldKey}:${entries.length}`;
  const isExpanded = store.expandedDriftReplies.has(groupKey);
  const hasWarn = entries.some((e) => e.info.tone === 'warn');
  const refusalCount = entries.filter((e) => e.info.category === 'capability_refusal').length;
  const driftCount = entries.length - refusalCount;

  const breakdownParts: string[] = [];
  if (driftCount > 0) breakdownParts.push(`${driftCount} 次未附带工具块`);
  if (refusalCount > 0) breakdownParts.push(`${refusalCount} 次能力限制`);
  const label = hasWarn
    ? `已折起 ${entries.length} 条异常回复`
    : refusalCount > 0
      ? `已折起 ${entries.length} 条异常回复`
      : `已自动自愈 ${entries.length} 次`;
  const detail = `${breakdownParts.join(' · ')} · 点击展开原文`;

  const box = el(
    'div',
    `wb-activity-group wb-drift-fold ${hasWarn ? 'is-warn' : ''} ${isExpanded ? 'expanded' : ''}`.trim(),
  );
  box.dataset.testid = 'wb-drift-reply-fold';
  box.dataset.driftCategory = refusalCount > 0 ? 'capability_refusal' : 'protocol_drift';
  box.dataset.driftCount = String(entries.length);

  const toggle = el('button', 'wb-activity-head wb-drift-fold-head');
  toggle.type = 'button';
  toggle.dataset.testid = 'wb-drift-reply-toggle';
  toggle.setAttribute('aria-expanded', String(isExpanded));
  toggle.title = `${label}（${detail}）`;

  const iconName: WorkbenchIconName =
    hasWarn || refusalCount > 0 ? 'alert-triangle' : 'list-return';
  toggle.append(
    createWorkbenchIcon(iconName, 'wb-svg-icon wb-activity-icon wb-drift-fold-icon'),
    el('span', 'wb-activity-label', label),
    el('span', 'wb-activity-detail', detail),
    createWorkbenchIcon('chevron-right', 'wb-svg-icon wb-activity-chevron'),
  );

  toggle.addEventListener('click', () => {
    if (store.expandedDriftReplies.has(groupKey)) store.expandedDriftReplies.delete(groupKey);
    else store.expandedDriftReplies.add(groupKey);
    onRender();
  });
  box.appendChild(toggle);

  if (isExpanded) {
    const rail = el('div', 'wb-activity-rail wb-drift-fold-rail');
    rail.dataset.testid = 'wb-drift-reply-body';
    for (const entry of entries) {
      const itemEl = el('div', 'wb-drift-fold-entry');
      const timeText = formatShortTime(entry.timestampMs);
      const captionText = timeText ? `${entry.info.caption} · ${timeText}` : entry.info.caption;
      itemEl.appendChild(el('div', 'wb-drift-fold-caption', captionText));
      const proseHost = el('div', 'md-body wb-drift-fold-prose');
      renderSafeMarkdown(proseHost, entry.sanitizedText);
      itemEl.appendChild(proseHost);
      rail.appendChild(itemEl);
    }
    box.appendChild(rail);
  }

  return box;
}

export function extractPureFoldedReply(
  store: ChatStreamStore,
  msg: ChatMessage,
  isRecovered: boolean,
): CollapsedDriftFoldEntry | null {
  if (msg.role !== 'assistant' || msg.parts.length === 0) return null;
  const textChunks: string[] = [];
  for (const part of msg.parts) {
    if (part.kind !== 'text') return null;
    const sanitized = sanitizeAssistantProse(store, part.text);
    if (sanitized) textChunks.push(sanitized);
  }
  const mergedText = textChunks.join('\n\n').trim();
  if (!mergedText) return null;
  const info = classifyCollapsedAssistantReply(msg, mergedText, { isRecovered });
  if (!info) return null;
  return {
    foldKey: `${msg.id}-drift-0`,
    round: msg.round,
    timestampMs: msg.timestampMs,
    sanitizedText: mergedText,
    info,
  };
}

export function appendActiveMessagesCoalesced(
  store: ChatStreamStore,
  container: HTMLElement,
  list: readonly ChatMessage[],
  isRecoveredAt: (idx: number) => boolean,
  renderOne: (msg: ChatMessage, isRecovered: boolean) => HTMLElement | null,
  onRender: () => void,
): void {
  let pendingFolded: CollapsedDriftFoldEntry[] = [];
  const flushFolded = () => {
    if (pendingFolded.length === 0) return;
    const wrap = el('div', 'wb-msg wb-msg-assistant wb-msg-live-step is-drift-folded');
    const body = el('div', 'wb-assistant-body');
    body.appendChild(renderCollapsedDriftReplyGroup(store, pendingFolded, onRender));
    wrap.appendChild(body);
    container.appendChild(wrap);
    pendingFolded = [];
  };

  for (let i = 0; i < list.length; i += 1) {
    const msg = list[i]!;
    const recovered = isRecoveredAt(i);
    const folded = extractPureFoldedReply(store, msg, recovered);
    if (folded) {
      pendingFolded.push(folded);
      continue;
    }
    flushFolded();
    const rendered = renderOne(msg, recovered);
    if (rendered) {
      container.appendChild(rendered);
    }
  }
  flushFolded();
}
