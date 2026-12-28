import { runAllowingProgrammaticComposerWrite } from '../../inpage/composer-send-lock';
import { runWithTemporaryHostFocus } from '../../inpage/focus-guard';
import {
  isSamePayloadText,
  readComposerInputText,
  selectAllInContentEditable,
} from '../common/payload';

export type HomePromptWriteResult = 'handled' | 'ignored' | 'changed' | 'unfocused';

export function isGeminiHomeComposer(input: HTMLElement): boolean {
  return input.matches('[contenteditable="true"]:is([data-testid="prompt-input"], [aria-label="Ask Gemini" i])') &&
    !input.closest('rich-textarea, .ql-editor');
}

function isFocusWithin(doc: Document, input: HTMLElement): boolean {
  const active = doc.activeElement;
  return (
    active === input ||
    (active !== null &&
      typeof (active as Node).nodeType === 'number' &&
      input.contains(active as Node))
  );
}

function isUnchangedDraft(actual: string, previous: string): boolean {
  if (actual === previous) return true;
  return actual.length > 0 && previous.length > 0 && isSamePayloadText(actual, previous);
}

/**
 * A controlled contenteditable can commit an insertion on a later render.
 * Replace the selected text in one edit. Never mirror an accepted edit via
 * textContent + a second input event, even if the DOM is still blank.
 */
export function writeHomePrompt(
  doc: Document,
  input: HTMLElement,
  previous: string,
  text: string,
  method: 'paste' | 'insertText',
): HomePromptWriteResult {
  return runWithTemporaryHostFocus(doc, () =>
    runAllowingProgrammaticComposerWrite(doc, () => {
      input.focus();
      if (!input.isConnected || !isFocusWithin(doc, input)) {
        return 'unfocused';
      }
      if (!isUnchangedDraft(readComposerInputText(input), previous)) {
        return 'changed';
      }
      selectAllInContentEditable(doc, input);
      if (method === 'insertText') {
        // Chromium dispatches input itself. Even a false return need not mean
        // nothing happened. Only the live editor can confirm the payload.
        if (typeof doc.execCommand !== 'function') return 'ignored';
        doc.execCommand('insertText', false, text);
        return 'handled';
      }
      const win = doc.defaultView as (Window & {
        DataTransfer?: typeof DataTransfer;
        ClipboardEvent?: typeof ClipboardEvent;
      }) | null;
      const DataTransferCtor = win?.DataTransfer ?? (typeof DataTransfer === 'function' ? DataTransfer : null);
      const ClipboardEventCtor = win?.ClipboardEvent ?? (typeof ClipboardEvent === 'function' ? ClipboardEvent : null);
      if (!DataTransferCtor || !ClipboardEventCtor) {
        return 'ignored';
      }
      const clipboardData = new DataTransferCtor();
      clipboardData.setData('text/plain', text);
      const paste = new ClipboardEventCtor('paste', {
        bubbles: true, cancelable: true, clipboardData,
      } as ClipboardEventInit);
      input.dispatchEvent(paste);
      return paste.defaultPrevented || !isUnchangedDraft(readComposerInputText(input), previous)
        ? 'handled'
        : 'ignored';
    }),
  );
}
