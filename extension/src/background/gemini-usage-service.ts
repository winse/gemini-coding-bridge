import { GeminiUsageSnapshot } from '../adapter/usage-reader';
import { BackgroundToContentMessage } from '../runtime-messages';
import {
  loadCachedGeminiUsage,
  normalizeGeminiUsageSnapshot,
  saveCachedGeminiUsage,
} from '../storage/usage-cache';

export const GEMINI_USAGE_URL = 'https://gemini.google.com/usage';

export interface GeminiUsageServiceDeps {
  sendTopFrameContentCmd: <T>(tabId: number, msg: BackgroundToContentMessage) => Promise<T>;
  activateTabAndWindow: (tabId: number) => Promise<void>;
  onStateChanged: () => void | Promise<void>;
}

export class GeminiUsageService {
  private readonly probeTabIds = new Set<number>();
  private cached: GeminiUsageSnapshot | null = null;
  private refreshing = false;
  private inFlight: Promise<GeminiUsageSnapshot> | null = null;

  constructor(private readonly deps: GeminiUsageServiceDeps) {
    void loadCachedGeminiUsage()
      .then((snap) => {
        if (snap && !this.cached) {
          this.cached = snap;
          void this.deps.onStateChanged();
        }
      })
      .catch(() => undefined);
  }

  isProbeTab(tabId: number): boolean {
    return this.probeTabIds.has(tabId);
  }

  handleTabRemoved(tabId: number): boolean {
    return this.probeTabIds.delete(tabId);
  }

  getSnapshot(): GeminiUsageSnapshot | null {
    return this.cached;
  }

  isRefreshing(): boolean {
    return this.refreshing;
  }

  async recordObservedUsage(raw: unknown): Promise<void> {
    const normalized = normalizeGeminiUsageSnapshot(raw);
    if (!normalized || normalized.status !== 'ok' || normalized.items.length === 0) {
      return;
    }
    this.cached = await saveCachedGeminiUsage(normalized);
    await this.deps.onStateChanged();
  }

  async openUsagePage(): Promise<void> {
    const existing = await chrome.tabs
      .query({ url: 'https://gemini.google.com/usage*' })
      .catch(() => []);
    const reusable = existing.find(
      (t) => typeof t.id === 'number' && !this.probeTabIds.has(t.id),
    );
    if (reusable && typeof reusable.id === 'number') {
      await this.deps.activateTabAndWindow(reusable.id);
      return;
    }
    await chrome.tabs.create({ url: GEMINI_USAGE_URL, active: true });
  }

  async refresh(): Promise<GeminiUsageSnapshot> {
    if (this.inFlight) {
      return this.inFlight;
    }
    const run = async (): Promise<GeminiUsageSnapshot> => {
      this.refreshing = true;
      await this.deps.onStateChanged();
      let probeTabId: number | null = null;
      const previousOk = this.cached?.status === 'ok' ? this.cached : null;
      try {
        const created = await chrome.tabs.create({ url: GEMINI_USAGE_URL, active: false });
        if (typeof created.id !== 'number') {
          throw new Error('无法创建后台标签页以获取 Gemini 使用量');
        }
        probeTabId = created.id;
        this.probeTabIds.add(probeTabId);
        const deadline = Date.now() + 14_000;
        let launcherSuppressed = false;
        let latestSnapshot: GeminiUsageSnapshot | null = null;
        while (Date.now() < deadline) {
          const tabInfo = await chrome.tabs.get(probeTabId).catch(() => null);
          if (!tabInfo) {
            throw new Error('用量刷新标签页已被意外关闭');
          }
          if (tabInfo.url) {
            try {
              const parsed = new URL(tabInfo.url);
              if (
                parsed.hostname === 'accounts.google.com' ||
                (parsed.hostname && parsed.hostname !== 'gemini.google.com' && parsed.protocol.startsWith('http'))
              ) {
                latestSnapshot = {
                  sourceUrl: tabInfo.url,
                  items: [],
                  fetchedAtMs: Date.now(),
                  status: 'unauthenticated',
                  error: '请先在浏览器中登录 Gemini 账号后再刷新使用量',
                };
                break;
              }
            } catch {
              // Ignore transitional URL
            }
          }
          if (!launcherSuppressed) {
            const sup = await this.deps
              .sendTopFrameContentCmd<{ ok: boolean }>(probeTabId, {
                channel: 'gcb:content-cmd',
                cmd: 'suppressLauncher',
                suppressed: true,
              })
              .catch(() => null);
            if (sup?.ok) launcherSuppressed = true;
          }
          const resp = await this.deps
            .sendTopFrameContentCmd<{ ok: boolean; ready?: boolean; snapshot?: GeminiUsageSnapshot }>(
              probeTabId,
              { channel: 'gcb:content-cmd', cmd: 'readUsage' },
            )
            .catch(() => null);
          if (resp?.ok && resp.snapshot) {
            latestSnapshot = resp.snapshot;
            if (resp.ready) break;
          }
          await new Promise((r) => setTimeout(r, 350));
        }
        const finalSnapshot: GeminiUsageSnapshot =
          latestSnapshot && (latestSnapshot.status === 'ok' || latestSnapshot.status === 'unauthenticated')
            ? latestSnapshot
            : {
                sourceUrl: GEMINI_USAGE_URL,
                planBadge: previousOk?.planBadge ?? null,
                pageUpdatedText: previousOk?.pageUpdatedText ?? null,
                extraUsageStatus: previousOk?.extraUsageStatus ?? null,
                items: previousOk?.items ?? [],
                fetchedAtMs: Date.now(),
                status: 'error',
                error: latestSnapshot?.error ?? '读取 Gemini 使用量超时，请确认已登录 gemini.google.com 后重试',
              };
        this.cached = await saveCachedGeminiUsage(finalSnapshot);
        return this.cached;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.cached = await saveCachedGeminiUsage({
          sourceUrl: GEMINI_USAGE_URL,
          planBadge: previousOk?.planBadge ?? null,
          pageUpdatedText: previousOk?.pageUpdatedText ?? null,
          extraUsageStatus: previousOk?.extraUsageStatus ?? null,
          items: previousOk?.items ?? [],
          fetchedAtMs: Date.now(),
          status: 'error',
          error: message,
        });
        return this.cached;
      } finally {
        if (probeTabId !== null) {
          this.probeTabIds.delete(probeTabId);
          await chrome.tabs.remove(probeTabId).catch(() => undefined);
        }
        this.refreshing = false;
        this.inFlight = null;
        await this.deps.onStateChanged();
      }
    };
    this.inFlight = run();
    return this.inFlight;
  }
}
