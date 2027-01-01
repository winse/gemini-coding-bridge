import { createUngroupedTab } from './tab-adapter';

export const GEMINI_USAGE_URL = 'https://gemini.google.com/usage';

export interface GeminiUsageServiceDeps {
  activateTabAndWindow: (tabId: number) => Promise<void>;
}

/** Opens (or focuses) the official Gemini usage page. No scraping or caching. */
export class GeminiUsageService {
  constructor(private readonly deps: GeminiUsageServiceDeps) {}

  async openUsagePage(): Promise<void> {
    const existing = await chrome.tabs
      .query({ url: 'https://gemini.google.com/usage*' })
      .catch(() => []);
    const reusable = existing.find((t) => typeof t.id === 'number');
    if (reusable && typeof reusable.id === 'number') {
      await this.deps.activateTabAndWindow(reusable.id);
      return;
    }
    await createUngroupedTab({ url: GEMINI_USAGE_URL, active: true });
  }
}
