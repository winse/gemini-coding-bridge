import { BridgeDashboardState } from '../runtime-messages';
import { parseSessionIdStartedAtMs, resolveCheckpointStartedAtMs } from '../storage/history-sync';
import { ChatMessage, ChatMessagePart } from '../storage/indexeddb';
import { createWorkbenchIcon } from './icons';
import { StateUpdatableApp } from './responsiveness';
import { formatSessionStartedLabel, makeSessionCompositeKey } from './sidebar-model';
import {
  formatModelSwitchDividerText,
  groupChatTimelineSegments,
  isModelSwitchMessage,
  MODEL_SWITCH_TIMELINE_TOOLTIP,
} from './timeline';

type ModelSwitchPart = Extract<ChatMessagePart, { kind: 'model_switch' }>;

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function extractSwitchParts(msg: ChatMessage): ModelSwitchPart[] {
  return msg.parts.filter((p): p is ModelSwitchPart => p.kind === 'model_switch');
}

export function buildModelSwitchDividerElement(
  fromModel: string,
  toModel: string,
  doc: Document = document,
): HTMLElement {
  const mk = <K extends keyof HTMLElementTagNameMap>(
    tag: K,
    cls?: string,
    txt?: string,
  ): HTMLElementTagNameMap[K] => {
    const n = doc.createElement(tag);
    if (cls) n.className = cls;
    if (txt !== undefined) n.textContent = txt;
    return n;
  };

  const row = mk('div', 'wb-model-switch-divider');
  row.dataset.testid = 'wb-model-switch-divider';
  row.dataset.switchSig = `${fromModel}\u0000${toModel}`;
  row.setAttribute('role', 'status');

  const lineLeft = mk('span', 'wb-model-switch-divider-line');
  lineLeft.setAttribute('aria-hidden', 'true');

  const content = mk('span', 'wb-model-switch-divider-content');
  const label = mk(
    'span',
    'wb-model-switch-divider-text',
    formatModelSwitchDividerText(fromModel, toModel),
  );

  const infoWrap = mk('span', 'wb-model-switch-divider-info');
  infoWrap.dataset.testid = 'wb-model-switch-divider-info';
  infoWrap.dataset.tip = MODEL_SWITCH_TIMELINE_TOOLTIP;
  infoWrap.setAttribute('aria-label', MODEL_SWITCH_TIMELINE_TOOLTIP);
  infoWrap.tabIndex = 0;
  infoWrap.appendChild(createWorkbenchIcon('info', 'wb-svg-icon wb-model-switch-divider-icon'));

  content.append(label, infoWrap);

  const lineRight = mk('span', 'wb-model-switch-divider-line');
  lineRight.setAttribute('aria-hidden', 'true');

  row.append(lineLeft, content, lineRight);
  return row;
}

/**
 * Modular Workbench UI enhancer (`model-switch-and-tooltip-ui.ts`), composed alongside
 * `enhanceWorkbenchWithDockUi` & `enhanceUiResponsiveness`:
 * 1. Renders inline centered horizontal model-switch dividers (`── 模型已从 X 更改为 Y ⓘ ──`)
 *    across completed, collapsed/expanded mid-run, and active conversation turns.
 * 2. Augments the left sidebar task list rich floating tooltip (`[data-testid="wb-sidebar-session-tooltip"]`)
 *    with the task's start time (`Started HH:mm` / `Started MM-DD HH:mm`).
 */
export function enhanceWorkbenchTimelineAndTooltips<T extends StateUpdatableApp>(
  root: HTMLElement,
  app: T,
): T {
  let latestState: BridgeDashboardState | null = null;
  const startedAtByCompositeKey = new Map<string, number>();

  function rebuildSessionStartTimeIndex(state: BridgeDashboardState | null): void {
    startedAtByCompositeKey.clear();
    if (!state) return;

    const recordMin = (ck: string, ts: number | undefined) => {
      if (!ck || typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return;
      const prev = startedAtByCompositeKey.get(ck);
      if (prev === undefined || ts < prev) {
        startedAtByCompositeKey.set(ck, ts);
      }
    };

    for (const s of state.recentSessions ?? []) {
      if (!s.conversationKey || s.conversationKey === 'conv:new') continue;
      const ck = makeSessionCompositeKey(s.platform, s.conversationKey);
      const ts =
        (typeof s.startedAtMs === 'number' && s.startedAtMs > 0 ? s.startedAtMs : undefined) ??
        parseSessionIdStartedAtMs(s.sessionId) ??
        s.updatedAtMs;
      recordMin(ck, ts);
    }

    const cp = state.checkpoint;
    if (cp && cp.binding.conversationKey) {
      const ck = makeSessionCompositeKey(cp.platform ?? 'gemini', cp.binding.conversationKey);
      recordMin(ck, resolveCheckpointStartedAtMs(cp));
    }

    for (const lt of state.activeTasks ?? []) {
      const isNew = !lt.conversationKey || lt.conversationKey === 'conv:new';
      const ck = isNew
        ? `${lt.platform}::conv:new::tab:${lt.tabId}`
        : makeSessionCompositeKey(lt.platform, lt.conversationKey);
      const ts =
        (typeof lt.startedAtMs === 'number' && lt.startedAtMs > 0 ? lt.startedAtMs : undefined) ??
        parseSessionIdStartedAtMs(lt.sessionId) ??
        lt.updatedAtMs;
      recordMin(ck, ts);
    }
  }

  function syncSidebarSessionTooltipStartTime(): void {
    const doc = root.ownerDocument ?? document;
    const tip = doc.body.querySelector<HTMLElement>('[data-testid="wb-sidebar-session-tooltip"]');
    if (!tip || tip.style.display === 'none') return;
    const sessionKey = tip.dataset.sessionKey;
    if (!sessionKey) return;

    const startedAtMs = startedAtByCompositeKey.get(sessionKey);
    const startedLabel = startedAtMs ? formatSessionStartedLabel(startedAtMs) : '';
    const existingRow = tip.querySelector<HTMLElement>(
      '[data-testid="wb-sidebar-session-tip-started"]',
    );

    if (!startedLabel) {
      existingRow?.remove();
      return;
    }

    if (existingRow) {
      const txt = existingRow.querySelector<HTMLElement>('.wb-sidebar-session-tip-text');
      if (txt && txt.textContent !== startedLabel) {
        txt.textContent = startedLabel;
      }
      return;
    }

    let metaWrap = tip.querySelector<HTMLElement>('.wb-sidebar-session-tip-meta');
    if (!metaWrap) {
      metaWrap = el('div', 'wb-sidebar-session-tip-meta');
      tip.appendChild(metaWrap);
    }

    const startRow = el('div', 'wb-sidebar-session-tip-row');
    startRow.dataset.testid = 'wb-sidebar-session-tip-started';
    startRow.append(
      createWorkbenchIcon('calendar', 'wb-svg-icon wb-sidebar-session-tip-icon'),
      el('span', 'wb-sidebar-session-tip-text', startedLabel),
    );

    const rows = Array.from(metaWrap.querySelectorAll<HTMLElement>('.wb-sidebar-session-tip-row'));
    const updatedRow = rows.find((r) =>
      (r.textContent ?? '').trim().startsWith('Updated '),
    );
    if (updatedRow) {
      metaWrap.insertBefore(startRow, updatedRow);
    } else {
      metaWrap.appendChild(startRow);
    }
  }

  function syncTimelineModelSwitchDividers(): void {
    const doc = root.ownerDocument ?? document;
    const messages = latestState?.checkpoint?.messages ?? [];
    const hasAnySwitch = messages.some(
      (m) => isModelSwitchMessage(m) || m.parts.some((p) => p.kind === 'model_switch'),
    );

    const turnEls = Array.from(root.querySelectorAll<HTMLElement>('[data-testid="wb-turn"]'));
    for (const tEl of turnEls) {
      for (const old of Array.from(
        tEl.querySelectorAll<HTMLElement>('[data-testid="wb-model-switch-divider"]'),
      )) {
        old.remove();
      }
    }
    if (!hasAnySwitch || turnEls.length === 0) return;

    const segments = groupChatTimelineSegments(messages);
    const pairCount = Math.min(segments.length, turnEls.length);

    for (let sIdx = 0; sIdx < pairCount; sIdx += 1) {
      const seg = segments[sIdx]!;
      const turnEl = turnEls[sIdx]!;

      if (seg.completed) {
        const stepsWrap = turnEl.querySelector<HTMLElement>('[data-testid="wb-process-steps"]');
        const finalEl = turnEl.querySelector<HTMLElement>('.wb-msg-final');

        // 1. Mid-turn model switches inside intermediateMessages
        const midSwitches: ModelSwitchPart[] = [];
        for (const m of seg.intermediateMessages) {
          midSwitches.push(...extractSwitchParts(m));
        }
        if (midSwitches.length > 0) {
          if (stepsWrap) {
            // Process drawer is expanded: place inside stepsWrap
            for (const sp of midSwitches) {
              stepsWrap.appendChild(buildModelSwitchDividerElement(sp.fromModel, sp.toModel, doc));
            }
          } else {
            // Process drawer is collapsed: keep visible right above final answer!
            for (const sp of midSwitches) {
              const divEl = buildModelSwitchDividerElement(sp.fromModel, sp.toModel, doc);
              if (finalEl && finalEl.parentElement === turnEl) {
                turnEl.insertBefore(divEl, finalEl);
              } else {
                turnEl.appendChild(divEl);
              }
            }
          }
        }

        // 2. Any model_switch attached directly to finalMessages or trailingMessages
        const postSwitches: ModelSwitchPart[] = [];
        for (const m of seg.finalMessages) {
          postSwitches.push(...extractSwitchParts(m));
        }
        for (const m of seg.trailingMessages) {
          postSwitches.push(...extractSwitchParts(m));
        }
        for (const sp of postSwitches) {
          turnEl.appendChild(buildModelSwitchDividerElement(sp.fromModel, sp.toModel, doc));
        }
      } else {
        // Active or paused turn: interleave dividers at their exact chronological child offset
        const activeCombined = [...seg.finalMessages, ...seg.trailingMessages];
        const baseChildren = Array.from(turnEl.children);
        let domCursor = seg.userMessage && baseChildren.length > 0 ? 1 : 0;

        for (const m of activeCombined) {
          const spList = extractSwitchParts(m);
          if (isModelSwitchMessage(m)) {
            const anchor = baseChildren[domCursor] ?? null;
            for (const sp of spList) {
              turnEl.insertBefore(
                buildModelSwitchDividerElement(sp.fromModel, sp.toModel, doc),
                anchor,
              );
            }
            continue;
          }
          if (domCursor < baseChildren.length) {
            domCursor += 1;
          }
          if (spList.length > 0) {
            const anchor = baseChildren[domCursor] ?? null;
            for (const sp of spList) {
              turnEl.insertBefore(
                buildModelSwitchDividerElement(sp.fromModel, sp.toModel, doc),
                anchor,
              );
            }
          }
        }
      }
    }
  }

  root.addEventListener('mouseover', () => {
    syncSidebarSessionTooltipStartTime();
  });
  root.addEventListener('focusin', () => {
    syncSidebarSessionTooltipStartTime();
  });
  root.addEventListener('click', () => {
    syncTimelineModelSwitchDividers();
  });

  const origUpdateState = app.updateState.bind(app);
  app.updateState = (next: BridgeDashboardState) => {
    latestState = next;
    rebuildSessionStartTimeIndex(next);
    origUpdateState(next);
    syncTimelineModelSwitchDividers();
    syncSidebarSessionTooltipStartTime();
  };

  return app;
}
