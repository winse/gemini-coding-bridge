import {
  DEFAULT_WEB_MODEL_PLATFORM,
  formatPlatformConversationShortId,
  getPlatformDescriptor,
  hydratePluginRegistryFromStorage,
  listPlatformDescriptors,
  normalizePlatformId,
  registerPluginPlatforms,
  subscribePlatformRegistry,
  WebModelPlatform,
} from '../platform/registry';
import { BridgeDashboardState } from '../runtime-messages';

export interface PlatformSwitcherUiDeps {
  isEmbedded?: boolean;
  updatePreferences(patch: { preferredPlatform?: WebModelPlatform }): Promise<void>;
  showToast?(message: string): void;
}

export interface PlatformSwitcherUiHandle {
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
  const candidate =
    (isEmbedded ? state?.activeTabGemini?.platform : undefined) ??
    (isActive ? cp?.platform : undefined) ??
    state?.preferences?.preferredPlatform ??
    DEFAULT_WEB_MODEL_PLATFORM;
  return normalizePlatformId(candidate);
}

/**
 * Reactive Workbench UI enhancer rendering built-in platforms (`gemini`, `aistudio`) plus any
 * dynamically loaded Lite Plugins (`listPlatformDescriptors()`) into `[data-testid="wb-platform-switcher"]`
 * without touching the 385 KB `entrypoints/workbench/ui.ts` monolith.
 * Automatically removes plugin buttons when a plugin is uninstalled or unloaded.
 */
export function mountWorkbenchPlatformSwitcherUi(
  root: HTMLElement,
  deps: PlatformSwitcherUiDeps,
  doc: Document = document,
): PlatformSwitcherUiHandle {
  let latestState: BridgeDashboardState | null = null;
  let applyingDom = false;

  const ensureAndSyncDom = () => {
    if (applyingDom) return;
    applyingDom = true;
    try {
      const descriptors = listPlatformDescriptors();
      const activeIdSet = new Set<string>(descriptors.map((d) => d.id));
      const currentPlatform = resolveEffectivePlatform(latestState, Boolean(deps.isEmbedded));
      const currentDesc = getPlatformDescriptor(currentPlatform);
      const cpPlatform = normalizePlatformId(
        latestState?.checkpoint?.platform ?? currentPlatform,
        currentPlatform,
      );
      const cpDesc = getPlatformDescriptor(cpPlatform);

      const switcher = root.querySelector<HTMLElement>('[data-testid="wb-platform-switcher"]');
      if (switcher) {
        // Remove stale buttons for plugins that were uninstalled/unloaded
        for (const existingPluginBtn of Array.from(
          switcher.querySelectorAll<HTMLElement>('[data-gcb-plugin-btn="true"]'),
        )) {
          const pid = existingPluginBtn.dataset.platformId ?? '';
          if (!activeIdSet.has(pid)) {
            existingPluginBtn.remove();
          }
        }

        for (const desc of descriptors) {
          const testId = `wb-platform-btn-${desc.id}`;
          let btn = switcher.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`);
          if (!btn) {
            btn = doc.createElement('button');
            btn.type = 'button';
            btn.className = 'wb-mode-btn';
            btn.dataset.testid = testId;
            btn.dataset.platformId = desc.id;
            if (desc.isPlugin) {
              btn.dataset.gcbPluginBtn = 'true';
            }
            const suffix = desc.isPlugin ? '（外部插件通道）' : '';
            btn.title = `切换默认模型入口至 ${desc.displayName}${suffix}`;
            btn.setAttribute('aria-label', `切换默认模型入口至 ${desc.displayName}${suffix}`);

            const iconSpan = doc.createElement('span');
            iconSpan.className = 'wb-tool-ic';
            iconSpan.textContent = desc.switcherIcon;
            const labelSpan = doc.createElement('span');
            labelSpan.className = 'wb-tool-txt';
            labelSpan.textContent = desc.shortLabel;
            btn.append(iconSpan, labelSpan);

            const targetBtn = btn;
            targetBtn.addEventListener('click', () => {
              const activeNow = resolveEffectivePlatform(latestState, Boolean(deps.isEmbedded));
              if (activeNow === desc.id) return;
              if (isActiveCheckpointRun(latestState)) {
                deps.showToast?.('任务正在执行中，如需热备迁移请先暂停或使用交接面板切换。');
                return;
              }
              for (const b of Array.from(switcher.querySelectorAll<HTMLElement>('.wb-mode-btn'))) {
                b.classList.toggle('active', b === targetBtn);
              }
              targetBtn.classList.add('gcb-ux-pending');
              void deps
                .updatePreferences({ preferredPlatform: desc.id })
                .then(() => {
                  targetBtn.classList.remove('gcb-ux-pending');
                  deps.showToast?.(`已切换默认模型入口至 ${desc.displayName}。`);
                })
                .catch((err) => {
                  targetBtn.classList.remove('gcb-ux-pending');
                  deps.showToast?.(err instanceof Error ? err.message : String(err));
                });
            });
            switcher.appendChild(targetBtn);
          }

          if (!btn.classList.contains('gcb-ux-pending')) {
            btn.classList.toggle('active', currentPlatform === desc.id);
          }
        }
      }

      if (currentDesc.isPlugin) {
        const channelStrong = root.querySelector<HTMLElement>(
          '.wb-channel-pill strong.wb-channel-name',
        );
        if (channelStrong && channelStrong.textContent === 'Gemini') {
          channelStrong.textContent = currentDesc.shortLabel;
        }
        const channelPill = root.querySelector<HTMLElement>('.wb-channel-pill');
        if (channelPill) {
          const rawConvKey = latestState?.activeTabGemini?.conversationKey ?? '';
          const cleanShort = formatPlatformConversationShortId(rawConvKey, '');
          if (cleanShort) {
            for (const prefix of currentDesc.conversationKeyPrefixes) {
              const token = `(${prefix}`;
              for (const node of Array.from(channelPill.childNodes)) {
                if (node.nodeType === Node.TEXT_NODE && node.textContent?.includes(token)) {
                  const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                  node.textContent = node.textContent.replace(
                    new RegExp(`\\(${escaped}[^)]*\\)`),
                    `(${cleanShort})`,
                  );
                }
              }
            }
          }
        }
      }

      if (cpDesc.isPlugin) {
        const streamNodes = root.querySelectorAll<HTMLElement>(
          '.wb-live-status, .wb-stream-status, .wb-turn-meta, .wb-msg-meta',
        );
        for (const node of Array.from(streamNodes)) {
          for (const child of Array.from(node.childNodes)) {
            if (child.nodeType === Node.TEXT_NODE && child.textContent?.includes('Gemini')) {
              child.textContent = child.textContent
                .replace(/Gemini Web/g, cpDesc.displayName)
                .replace(/Gemini/g, cpDesc.shortLabel);
            }
          }
        }
      }
    } finally {
      applyingDom = false;
    }
  };

  void hydratePluginRegistryFromStorage();
  const unsubRegistry = subscribePlatformRegistry(() => {
    ensureAndSyncDom();
  });

  const observer = new MutationObserver(() => {
    ensureAndSyncDom();
  });
  observer.observe(root, { childList: true, subtree: true });
  ensureAndSyncDom();

  return {
    syncState(state) {
      if (state?.hostInfo?.plugins) {
        registerPluginPlatforms(state.hostInfo.plugins);
      }
      latestState = state;
      ensureAndSyncDom();
    },
    dispose() {
      unsubRegistry();
      observer.disconnect();
    },
  };
}
