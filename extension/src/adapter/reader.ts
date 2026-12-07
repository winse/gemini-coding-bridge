import {
  GEMINI_SELECTORS,
  PLATFORM_BLOCK_KEYWORDS,
  queryAllOrdered,
  queryFirstVisible,
} from './selectors';
import { ConversationSnapshot } from './types';

export function deriveConversationKey(pathname: string, search = ''): string {
  const cleaned = pathname.replace(/\/+$/, '') || '/app';
  const appMatch = cleaned.match(/\/app\/([A-Za-z0-9_-]+)/);
  if (appMatch?.[1]) {
    return `conv:${appMatch[1]}`;
  }
  const gemMatch = cleaned.match(/\/gem\/[^/]+\/([A-Za-z0-9_-]+)/);
  if (gemMatch?.[1]) {
    return `conv:${gemMatch[1]}`;
  }
  const params = new URLSearchParams(search);
  const queryConv = params.get('chat') || params.get('c');
  if (queryConv) {
    return `conv:${queryConv}`;
  }
  return 'conv:new';
}

function computeStableMessageKey(el: HTMLElement, prefix: 'a' | 'u', index: number): string {
  const explicitId =
    el.getAttribute('data-message-id') ||
    el.getAttribute('id') ||
    el.getAttribute('data-turn-id');
  if (explicitId) {
    return `${prefix}:${explicitId}`;
  }
  const textLen = (el.textContent ?? '').trim().length;
  return `${prefix}:idx-${index}:len-${textLen}`;
}

export function readComposerDraft(doc: Document): string {
  const input = queryFirstVisible<HTMLElement>(doc, GEMINI_SELECTORS.composerInputs);
  if (!input) return '';
  if (input instanceof HTMLTextAreaElement || input instanceof HTMLInputElement) {
    return input.value.trim();
  }
  return (input.textContent ?? '').replace(/\u200B/g, '').trim();
}

export function readDomSnapshot(
  doc: Document,
  locationHref: string,
  documentId: string,
): ConversationSnapshot {
  const url = new URL(locationHref, 'https://gemini.google.com');
  const route = `${url.pathname}${url.search}`;
  const conversationKey = deriveConversationKey(url.pathname, url.search);

  const assistantEls = queryAllOrdered(doc, GEMINI_SELECTORS.assistantMessages);
  const userEls = queryAllOrdered(doc, GEMINI_SELECTORS.userMessages);

  const lastAssistant = assistantEls.length > 0 ? assistantEls[assistantEls.length - 1]! : null;
  const lastUser = userEls.length > 0 ? userEls[userEls.length - 1]! : null;

  const assistantMessageKey = lastAssistant
    ? computeStableMessageKey(lastAssistant, 'a', assistantEls.length - 1)
    : null;
  const userMessageKey = lastUser
    ? computeStableMessageKey(lastUser, 'u', userEls.length - 1)
    : null;

  const text = lastAssistant ? (lastAssistant.textContent ?? '').trim() : '';

  const gcbCodeBlocks: string[] = [];
  if (lastAssistant) {
    for (const sel of GEMINI_SELECTORS.gcbCodeBlocks) {
      const blocks = Array.from(lastAssistant.querySelectorAll<HTMLElement>(sel));
      if (blocks.length > 0) {
        for (const block of blocks) {
          if (block.closest('blockquote')) {
            continue;
          }
          const codeText = (block.textContent ?? '').trim();
          if (codeText) {
            gcbCodeBlocks.push(codeText);
          }
        }
        break;
      }
    }
    // Gemini Web renders unknown fence languages (like ```gcb) as generic "Code snippet" blocks
    // without language-gcb attributes. Fallback to detecting standalone GCB/1 JSON code blocks.
    if (gcbCodeBlocks.length === 0) {
      const seen = new Set<string>();
      const genericBlocks = Array.from(
        lastAssistant.querySelectorAll<HTMLElement>('pre code, code-block pre, pre'),
      );
      for (const block of genericBlocks) {
        if (block.closest('blockquote')) continue;
        if (block.tagName === 'PRE' && block.querySelector('code')) continue;
        const codeText = (block.textContent ?? '').trim();
        if (!codeText.startsWith('{') || !codeText.endsWith('}') || seen.has(codeText)) {
          continue;
        }
        try {
          const parsed = JSON.parse(codeText) as Record<string, unknown>;
          if (
            parsed &&
            typeof parsed === 'object' &&
            !Array.isArray(parsed) &&
            parsed.v === 1 &&
            (parsed.type === 'calls' || parsed.type === 'ask' || parsed.type === 'done')
          ) {
            seen.add(codeText);
            gcbCodeBlocks.push(codeText);
          }
        } catch {
          // Not a valid JSON code block; ignore.
        }
      }
    }
  }

  const stopBtn = queryFirstVisible<HTMLButtonElement>(doc, GEMINI_SELECTORS.stopButtons);
  const stopGeneratingActive = Boolean(stopBtn && !stopBtn.disabled);
  const cloudToolBusy = Boolean(
    lastAssistant && queryFirstVisible(lastAssistant, GEMINI_SELECTORS.cloudConnectorBusyIndicators),
  );
  const busyIndicator = Boolean(
    queryFirstVisible(doc, GEMINI_SELECTORS.streamingIndicators) ||
      (lastAssistant && lastAssistant.getAttribute('data-streaming') === 'true') ||
      cloudToolBusy,
  );
  const generating = stopGeneratingActive || busyIndicator;

  let nativeConfirmationPending: string | null = null;
  if (lastAssistant) {
    const confirmCard = queryFirstVisible<HTMLElement>(
      lastAssistant,
      GEMINI_SELECTORS.nativeConnectorConfirmCards,
    );
    if (confirmCard) {
      const enabledButtons = Array.from(confirmCard.querySelectorAll<HTMLButtonElement>('button')).filter(
        (b) => !b.disabled,
      );
      if (enabledButtons.length > 0) {
        const rawSummary = (confirmCard.textContent ?? '').replace(/\s+/g, ' ').trim();
        nativeConfirmationPending = rawSummary.slice(0, 160) || 'Gemini 云端连接器请求操作确认';
      }
    }
  }

  const draft = readComposerDraft(doc);

  let error: string | null = null;
  let platformBlocked = false;
  for (const sel of GEMINI_SELECTORS.platformAlertBanners) {
    const alerts = Array.from(doc.querySelectorAll<HTMLElement>(sel));
    for (const alertEl of alerts) {
      const msg = (alertEl.textContent ?? '').trim();
      if (!msg) continue;
      error = msg;
      const lower = msg.toLowerCase();
      if (PLATFORM_BLOCK_KEYWORDS.some((kw) => lower.includes(kw))) {
        platformBlocked = true;
      }
    }
  }

  return {
    route,
    conversationKey,
    assistantMessageKey,
    userMessageKey,
    assistantTurnCount: assistantEls.length,
    userTurnCount: userEls.length,
    text,
    gcbCodeBlocks,
    generating,
    cloudToolBusy,
    nativeConfirmationPending,
    draft,
    error,
    platformBlocked,
    documentId,
  };
}
