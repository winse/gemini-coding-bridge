import { BridgeDashboardState } from '../runtime-messages';
import { WebModelPlatform } from '../storage/preferences';

export interface ChatGptPlatformUiDeps {
  isEmbedded?: boolean;
  updatePreferences(patch: { preferredPlatform?: WebModelPlatform }): Promise<void>;
  showToast?(message: string): void;
}

export interface ChatGptPlatformUiHandle {
  syncState(state: BridgeDashboardState | null): void;
  dispose(): void;
}

function isActiveCheckpointRun(state: BridgeDashboardState | null): boolean {
  const cpState = state?.checkpoint?.state;
  return Boolean(
    cpState &&
      cpState !== 'IDLE' &&
      cpState !== 'COMPLETED' &&
      cpState !== 'FAILED',
  );
}

function resolveEffectivePlatform(
  state: BridgeDashboardState | null,
  isEmbedded: boolean,
): WebModelPlatform {
  const cp = state?.checkpoint;
  const isActive = isActiveCheckpointRun(state);
  return (
    (isEmbedded ? state?.activeTabGemini?.platform : undefined) ??
    (isActive ? cp?.platform : undefined) ??
    state?.preferences?.preferredPlatform ??
    'gemini'
  );
}

/**
 * Modular Workbench UI enhancer adding `ChatGPT` as the 3rd channel in `[data-testid="wb-platform-switcher"]`
 * and synchronizing channel badges/pills when `currentPlatform === 'chatgpt'`, without touching the
 * 385 KB `entrypoints/workbench/ui.ts` monolith (V9/V10 Redline D).
 */
export function mountWorkbenchChatGptPlatformUi(
  root: HTMLElement,
  deps: ChatGptPlatformUiDeps,
  doc: Document = document,
): ChatGptPlatformUiHandle {
  let latestState: BridgeDashboardState | null = null;
  let applyingDom = false;

  const ensureAndSyncDom = () => {
    if (applyingDom) return;
    applyingDom = true;
    try {
      const currentPlatform = resolveEffectivePlatform(latestState, Boolean(deps.isEmbedded));
      const cpPlatform = latestState?.checkpoint?.platform ?? currentPlatform;

      const switcher = root.querySelector<HTMLElement>('[data-testid="wb-platform-switcher"]');
      if (switcher) {
        let chatgptBtn = switcher.querySelector<HTMLButtonElement>(
          '[data-testid="wb-platform-btn-chatgpt"]',
        );
        if (!chatgptBtn) {
          chatgptBtn = doc.createElement('button');
          chatgptBtn.type = 'button';
          chatgptBtn.className = 'wb-mode-btn';
          chatgptBtn.dataset.testid = 'wb-platform-btn-chatgpt';
          chatgptBtn.title = '切换默认模型入口至 ChatGPT Web';
          chatgptBtn.setAttribute('aria-label', '切换默认模型入口至 ChatGPT Web');

          const iconSpan = doc.createElement('span');
          iconSpan.className = 'wb-tool-ic';
          iconSpan.textContent = '◎';
          const labelSpan = doc.createElement('span');
          labelSpan.className = 'wb-tool-txt';
          labelSpan.textContent = 'ChatGPT';
          chatgptBtn.append(iconSpan, labelSpan);

          chatgptBtn.addEventListener('click', () => {
            const activeNow = resolveEffectivePlatform(latestState, Boolean(deps.isEmbedded));
            if (activeNow === 'chatgpt') return;
            if (isActiveCheckpointRun(latestState)) {
              deps.showToast?.('任务正在执行中，如需热备迁移请先暂停或使用交接面板切换。');
              return;
            }
            for (const b of Array.from(switcher.querySelectorAll<HTMLElement>('.wb-mode-btn'))) {
              b.classList.toggle('active', b === chatgptBtn);
            }
            chatgptBtn?.classList.add('gcb-ux-pending');
            void deps
              .updatePreferences({ preferredPlatform: 'chatgpt' })
              .then(() => {
                chatgptBtn?.classList.remove('gcb-ux-pending');
                deps.showToast?.('已切换默认模型入口至 ChatGPT Web。');
              })
              .catch((err) => {
                chatgptBtn?.classList.remove('gcb-ux-pending');
                deps.showToast?.(err instanceof Error ? err.message : String(err));
              });
          });
          switcher.appendChild(chatgptBtn);
        }

        for (const id of ['gemini', 'aistudio', 'chatgpt'] as const) {
          const btn = switcher.querySelector<HTMLElement>(`[data-testid="wb-platform-btn-${id}"]`);
          if (btn && !btn.classList.contains('gcb-ux-pending')) {
            btn.classList.toggle('active', currentPlatform === id);
          }
        }
      }

      if (currentPlatform === 'chatgpt') {
        const channelStrong = root.querySelector<HTMLElement>(
          '.wb-channel-pill strong.wb-channel-name',
        );
        if (channelStrong && channelStrong.textContent === 'Gemini') {
          channelStrong.textContent = 'ChatGPT';
        }
        const channelPill = root.querySelector<HTMLElement>('.wb-channel-pill');
        if (channelPill) {
          for (const node of Array.from(channelPill.childNodes)) {
            if (node.nodeType === Node.TEXT_NODE && node.textContent?.includes('(chatgpt:')) {
              const rawConvKey = latestState?.activeTabGemini?.conversationKey ?? '';
              const cleanShort = rawConvKey.replace(/^chatgpt:c:/, '').slice(0, 8);
              if (cleanShort) {
                node.textContent = node.textContent.replace(/\(chatgpt:[^)]*\)/, `(${cleanShort})`);
              }
            }
          }
        }
      }

      if (cpPlatform === 'chatgpt') {
        const streamNodes = root.querySelectorAll<HTMLElement>(
          '.wb-live-status, .wb-stream-status, .wb-turn-meta, .wb-msg-meta',
        );
        for (const node of Array.from(streamNodes)) {
          for (const child of Array.from(node.childNodes)) {
            if (child.nodeType === Node.TEXT_NODE && child.textContent?.includes('Gemini')) {
              child.textContent = child.textContent
                .replace(/Gemini Web/g, 'ChatGPT Web')
                .replace(/Gemini/g, 'ChatGPT');
            }
          }
        }
      }
    } finally {
      applyingDom = false;
    }
  };

  const observer = new MutationObserver(() => {
    ensureAndSyncDom();
  });
  observer.observe(root, { childList: true, subtree: true });
  ensureAndSyncDom();

  return {
    syncState(state) {
      latestState = state;
      ensureAndSyncDom();
    },
    dispose() {
      observer.disconnect();
    },
  };
}
