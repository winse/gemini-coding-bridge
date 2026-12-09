import { GeminiUsageLimitItem, GeminiUsageSnapshot } from '../adapter/usage-reader';

const STORAGE_KEY = 'gcb_gemini_usage_v1';
let memoryFallback: GeminiUsageSnapshot | null = null;

function sanitizeLimitItem(raw: unknown): GeminiUsageLimitItem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const label = typeof obj.label === 'string' ? obj.label.trim().slice(0, 80) : '';
  if (!label) return null;
  const rawLabel =
    typeof obj.rawLabel === 'string' && obj.rawLabel.trim()
      ? obj.rawLabel.trim().slice(0, 80)
      : label;
  const kind = obj.kind === 'weekly' || obj.kind === 'current' ? obj.kind : 'other';
  const remainingPercent = Number.isFinite(Number(obj.remainingPercent))
    ? Math.max(0, Math.min(100, Math.round(Number(obj.remainingPercent))))
    : 0;
  const usedPercent = Number.isFinite(Number(obj.usedPercent))
    ? Math.max(0, Math.min(100, Math.round(Number(obj.usedPercent))))
    : Math.max(0, Math.min(100, 100 - remainingPercent));
  const id =
    typeof obj.id === 'string' && obj.id.trim()
      ? obj.id.trim().slice(0, 80)
      : `${kind}:${label.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
  const resetText =
    typeof obj.resetText === 'string' && obj.resetText.trim()
      ? obj.resetText.trim().slice(0, 120)
      : null;
  const resetsAtMs =
    typeof obj.resetsAtMs === 'number' && Number.isFinite(obj.resetsAtMs) ? obj.resetsAtMs : null;
  return {
    id,
    kind,
    label,
    rawLabel,
    remainingPercent,
    usedPercent,
    resetText,
    resetsAtMs,
  };
}

export function normalizeGeminiUsageSnapshot(raw: unknown): GeminiUsageSnapshot | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const fetchedAtMs =
    typeof obj.fetchedAtMs === 'number' && Number.isFinite(obj.fetchedAtMs) && obj.fetchedAtMs > 0
      ? Math.round(obj.fetchedAtMs)
      : Date.now();
  const status =
    obj.status === 'ok' || obj.status === 'unauthenticated' || obj.status === 'error'
      ? obj.status
      : 'error';
  const items = Array.isArray(obj.items)
    ? obj.items.map(sanitizeLimitItem).filter((item): item is GeminiUsageLimitItem => item !== null)
    : [];
  return {
    sourceUrl:
      typeof obj.sourceUrl === 'string' && obj.sourceUrl.trim()
        ? obj.sourceUrl.trim()
        : 'https://gemini.google.com/usage',
    planBadge:
      typeof obj.planBadge === 'string' && obj.planBadge.trim()
        ? obj.planBadge.trim().slice(0, 24)
        : null,
    pageUpdatedText:
      typeof obj.pageUpdatedText === 'string' && obj.pageUpdatedText.trim()
        ? obj.pageUpdatedText.trim().slice(0, 80)
        : null,
    extraUsageStatus:
      typeof obj.extraUsageStatus === 'string' && obj.extraUsageStatus.trim()
        ? obj.extraUsageStatus.trim().slice(0, 24)
        : null,
    items,
    fetchedAtMs,
    status,
    error:
      typeof obj.error === 'string' && obj.error.trim() ? obj.error.trim().slice(0, 200) : null,
  };
}

export async function loadCachedGeminiUsage(): Promise<GeminiUsageSnapshot | null> {
  if (typeof chrome !== 'undefined' && chrome.storage?.local) {
    try {
      const data = await chrome.storage.local.get(STORAGE_KEY);
      const normalized = normalizeGeminiUsageSnapshot(data[STORAGE_KEY]);
      memoryFallback = normalized;
      return normalized;
    } catch {
      return memoryFallback;
    }
  }
  return memoryFallback;
}

export async function saveCachedGeminiUsage(
  snapshot: GeminiUsageSnapshot,
): Promise<GeminiUsageSnapshot> {
  const normalized = normalizeGeminiUsageSnapshot(snapshot) ?? snapshot;
  memoryFallback = normalized;
  if (typeof chrome !== 'undefined' && chrome.storage?.local) {
    try {
      await chrome.storage.local.set({ [STORAGE_KEY]: normalized });
    } catch {
      // Keep memory fallback
    }
  }
  return normalized;
}
