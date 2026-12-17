import {
  DEFAULT_WEB_MODEL_PLATFORM,
  getPlatformDescriptor,
  listPlatformDescriptors,
  normalizePlatformId,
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
 * Reactive Workbench platform switcher synchronizer for all compiled platforms in the active
 * build flavor (`google` = Gemini + AI Studio, `chatgpt` = ChatGPT Web, `all` = all 3).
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

      const switcher = root.querySelector<HTMLElement>('[data-testid="wb-platform-switcher"]');
      if (switcher) {
        for (const existingBtn of Array.from(
          switcher.querySelectorAll<HTMLElement>('[data-testid^="wb-platform-btn-"]'),
        )) {
          const pid =
            existingBtn.dataset.platformId ||
            (existingBtn.dataset.testid ?? '').replace(/^wb-platform-btn-/, '');
          if (pid && !activeIdSet.has(pid)) {
            existingBtn.remove();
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
            btn.title = `切换默认模型入口至 ${desc.displayName}`;
            btn.setAttribute('aria-label', `切换默认模型入口至 ${desc.displayName}`);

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
