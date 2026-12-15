// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import {
  extractAllFileMentionsFromText,
  formatCompletedMentionToken,
  parseActiveAtMentionAtCaret,
  parseActiveSlashCommandAtCaret,
} from '../src/workbench/at-mention-parser';
import { mountWorkbenchAtFileSuggest } from '../src/workbench/at-file-suggest-ui';
import { mountWorkbenchComposerImages } from '../src/workbench/composer-images';
import { mountWorkbenchComposerCapabilities } from '../src/workbench/composer-capabilities-ui';

describe('V9 @mention parser, /slash commands, multi-format attachments, and Workbench @suggest UI', () => {
  it('triggers @ after start, whitespace, punctuation, and CJK chars while ignoring emails, SSH, and code fences', () => {
    expect(parseActiveAtMentionAtCaret('@host/src/rpc.rs', 16)?.cleanPathQuery).toBe(
      'host/src/rpc.rs',
    );
    expect(parseActiveAtMentionAtCaret('请分析一下@extension\\src\\main.ts:12-40', 33)).toMatchObject({
      cleanPathQuery: 'extension/src/main.ts',
      lineRangeSuffix: ':12-40',
      startLine: 12,
      endLine: 40,
    });

    // Strips pasted absolute workspace root prefix
    expect(
      parseActiveAtMentionAtCaret('看 @E:\\winsegit\\gemini-coding-bridge\\host\\src\\rpc.rs#L10-L25', 59, {
        workspaceRootHints: ['E:\\winsegit\\gemini-coding-bridge'],
      }),
    ).toMatchObject({
      cleanPathQuery: 'host/src/rpc.rs',
      lineRangeSuffix: '#L10-L25',
      startLine: 10,
      endLine: 25,
    });

    // Never triggers on emails or git SSH remotes or inside unclosed ``` fences
    expect(parseActiveAtMentionAtCaret('联系 user@gmail.com', 17)).toBeNull();
    expect(parseActiveAtMentionAtCaret('git@github.com:winse/repo.git', 14)).toBeNull();
    expect(parseActiveAtMentionAtCaret('```ts\nimport x from @scope/pkg', 30)).toBeNull();
    expect(
      parseActiveAtMentionAtCaret('```ts\n@host/src/rpc.rs', 22, {
        forceOpenInCodeFence: true,
      })?.cleanPathQuery,
    ).toBe('host/src/rpc.rs');
  });

  it('formats single-folder, multi-folder, quoted space-paths, directory drilldowns, and extracts prose mentions', () => {
    expect(
      formatCompletedMentionToken({
        relativePath: 'src/rpc.rs',
        lineRangeSuffix: ':10-30',
      }),
    ).toBe('@src/rpc.rs:10-30 ');

    expect(
      formatCompletedMentionToken({
        relativePath: 'src/proto.ts',
        folderName: 'shared-sdk',
        isMultiFolder: true,
        isPrimaryWorkspace: false,
      }),
    ).toBe('@shared-sdk/src/proto.ts ');

    expect(
      formatCompletedMentionToken({
        relativePath: 'my docs/design spec.md',
      }),
    ).toBe('@"my docs/design spec.md" ');

    expect(
      formatCompletedMentionToken({
        relativePath: 'host/src',
        isDir: true,
        drillDownDir: true,
      }),
    ).toBe('@host/src/');

    const extracted = extractAllFileMentionsFromText(
      '对比 @host/src/rpc.rs:180-245、@"docs/my spec.md" 和 @Google Drive，忽略 foo@bar.com 与 ```\n@ignored/in_fence.ts\n``` 以及 @sub-1',
      { knownSubagentIds: new Set(['sub-1']) },
    );
    expect(extracted.map((m) => [m.relativePath, m.startLine, m.endLine])).toEqual([
      ['host/src/rpc.rs', 180, 245],
      ['docs/my spec.md', undefined, undefined],
    ]);

    expect(parseActiveSlashCommandAtCaret('/rev', 4)).toEqual({
      startOffset: 0,
      endOffset: 4,
      query: 'rev',
    });
    expect(parseActiveSlashCommandAtCaret('hello /rev', 10)).toBeNull();
  });

  it('supports keyboard navigation, IME composing guard, Tab directory drilldown, and /command completion in Workbench', async () => {
    document.body.innerHTML = '';
    const root = document.createElement('div');
    const comp = document.createElement('div');
    comp.className = 'wb-composer';
    const ta = document.createElement('textarea');
    ta.dataset.testid = 'wb-composer-input';
    const left = document.createElement('div');
    left.className = 'wb-composer-left';
    comp.append(ta, left);
    root.appendChild(comp);
    document.body.appendChild(root);

    const suggestSpy = vi.fn(async ({ query }: { query: string }) => {
      if (query === 'host/') {
        return {
          items: [
            {
              workspaceId: 'ws-1',
              folderName: 'gcb',
              isPrimaryWorkspace: true,
              relativePath: 'host/src',
              isDir: true,
              size: 0,
              mtimeMs: 100,
              gitActive: false,
              score: 2000,
              matchIndices: [0, 1, 2, 3, 4],
            },
          ],
          isMultiFolder: false,
        };
      }
      if (query === 'host/src/') {
        return {
          items: [
            {
              workspaceId: 'ws-1',
              folderName: 'gcb',
              isPrimaryWorkspace: true,
              relativePath: 'host/src/rpc.rs',
              isDir: false,
              size: 67600,
              mtimeMs: 200,
              gitActive: true,
              score: 1800,
              matchIndices: [0, 1, 2, 3, 4, 5, 6, 7, 8],
            },
          ],
          isMultiFolder: false,
        };
      }
      return { items: [], isMultiFolder: false };
    });

    const handle = mountWorkbenchAtFileSuggest(root, { suggestWorkspaceFiles: suggestSpy }, document);
    handle.updateDashboardState({
      hostConnected: true,
      hostError: null,
      hostInfo: null,
      workspaces: [
        {
          workspaceId: 'ws-1',
          name: 'gcb',
          displayHint: '.../winse/gcb',
          allowSendToGemini: true,
          lastUsedAtMs: 1,
        },
      ],
      preferences: {
        mode: 'edit',
        approvalPolicy: 'smart',
        agentAllowedCommands: [],
        followUpBehavior: 'queue',
        autoSend: true,
        selectedWorkspaceId: 'ws-1',
      },
      activeTabGemini: {
        tabId: 1,
        platform: 'gemini',
        conversationKey: 'conv:1',
        documentId: 'doc-1',
        generating: false,
        hasDraft: false,
      },
      checkpoint: null,
    });

    ta.value = '检查 @host/';
    ta.setSelectionRange(ta.value.length, ta.value.length);
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 45));

    expect(handle.isOpen()).toBe(true);

    // During IME composition (`isComposing: true`), Enter MUST NOT hijack or close the suggest menu
    const imeEnter = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
      isComposing: true,
    });
    ta.dispatchEvent(imeEnter);
    expect(ta.value).toBe('检查 @host/');
    expect(handle.isOpen()).toBe(true);

    // Pressing Tab on directory `host/src` drills down into `@host/src/` and loads `host/src/rpc.rs`
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    expect(ta.value).toBe('检查 @host/src/');
    await new Promise((r) => setTimeout(r, 40));
    expect(suggestSpy).toHaveBeenCalledWith(expect.objectContaining({ query: 'host/src/' }));

    // Pressing Enter confirms `@host/src/rpc.rs `
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(ta.value).toBe('检查 @host/src/rpc.rs ');
    expect(handle.isOpen()).toBe(false);

    // Typing `/rev` triggers slash command suggest and completes `/review`
    ta.value = '/rev';
    ta.setSelectionRange(4, 4);
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    expect(handle.isOpen()).toBe(true);
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(ta.value).toBe('/review');

    handle.dispose();
  });

  it('upgrades left-sidebar brand badge to V9, accepts code/PDF attachments, and renders tools conflict banner', async () => {
    document.body.innerHTML = '';
    const root = document.createElement('div');
    const brandBar = document.createElement('div');
    brandBar.className = 'wb-brand-bar';
    const brandTitle = document.createElement('span');
    brandTitle.className = 'wb-brand-title';
    brandTitle.textContent = 'Gemini Coding Bridge';
    const brandPill = document.createElement('span');
    brandPill.className = 'wb-pill';
    brandPill.textContent = 'V7';
    brandBar.append(brandTitle, brandPill);
    const comp = document.createElement('div');
    comp.className = 'wb-composer';
    const ta = document.createElement('textarea');
    ta.dataset.testid = 'wb-composer-input';
    const bar = document.createElement('div');
    bar.className = 'wb-composer-bar';
    const left = document.createElement('div');
    left.className = 'wb-composer-left';
    bar.appendChild(left);
    comp.append(ta, bar);
    root.append(brandBar, comp);
    document.body.appendChild(root);

    const imgs = mountWorkbenchComposerImages(root, { doc: document });
    const rsFile = new File(['pub fn demo() {}\n'], 'rpc.rs', { type: 'text/plain' });
    const pdfFile = new File(['%PDF-1.4'], 'spec.pdf', { type: 'application/pdf' });
    const addedCount = await imgs.addFiles([rsFile, pdfFile]);
    expect(addedCount).toBe(2);
    expect(imgs.getImages()[0]?.uploadFileName).toBe('rpc.rs.txt');
    expect(imgs.getImages()[1]?.uploadFileName).toBe('spec.pdf');
    expect(root.querySelectorAll('[data-testid="wb-composer-file-chip"]')).toHaveLength(2);

    const toggleSpy = vi.fn(async () => ({
      available: [{ id: 'deep-research', label: 'Deep Research', active: false, conflictsWithGcbProtocol: true }],
      activeLabels: [],
      hasProtocolConflict: false,
    }));
    const caps = mountWorkbenchComposerCapabilities(
      root,
      {
        onTriggerAtFileSuggest: vi.fn(),
        fetchGeminiComposerTools: async () => ({
          available: [{ id: 'deep-research', label: 'Deep Research', active: true, conflictsWithGcbProtocol: true }],
          activeLabels: ['Deep Research'],
          hasProtocolConflict: true,
        }),
        toggleGeminiComposerTool: toggleSpy,
      },
      document,
    );
    expect(brandPill.textContent).toBe('V9');
    // Simulate left pane rebuild recreating V7 pill -> MutationObserver keeps it at V9
    brandPill.textContent = 'V7';
    const rebuiltMarker = document.createElement('span');
    brandBar.appendChild(rebuiltMarker);
    await new Promise((r) => setTimeout(r, 10));
    expect(brandPill.textContent).toBe('V9');
    caps.updateState({
      hostConnected: true,
      hostError: null,
      hostInfo: null,
      workspaces: [],
      preferences: {
        mode: 'edit',
        approvalPolicy: 'smart',
        agentAllowedCommands: [],
        followUpBehavior: 'queue',
        autoSend: true,
        selectedWorkspaceId: null,
      },
      activeTabGemini: {
        tabId: 1,
        platform: 'gemini',
        conversationKey: 'conv:1',
        documentId: 'doc-1',
        generating: false,
        hasDraft: false,
      },
      checkpoint: null,
    });
    await new Promise((r) => setTimeout(r, 30));
    const banner = root.querySelector('[data-testid="wb-tool-conflict-banner"]');
    expect(banner).not.toBeNull();
    banner?.querySelector('button')?.click();
    await new Promise((r) => setTimeout(r, 20));
    expect(toggleSpy).toHaveBeenCalledWith('deep-research');

    caps.dispose();
    imgs.dispose();
  });
});
