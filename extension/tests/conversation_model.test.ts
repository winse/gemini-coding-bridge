import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  __resetConversationModelsForTests,
  getConversationModel,
  isNewConversationKey,
  resolveConversationModel,
  setConversationModel,
} from '../src/storage/conversation-model';

const neon = { currentLabel: 'Neon High', primaryLabel: 'Deeper analysis', updatedAtMs: 1 };
const carbon = { currentLabel: 'Carbon High', primaryLabel: 'Code and complex work', updatedAtMs: 2 };

function installMockChromeStorage(opts?: { setDelayMs?: number }) {
  const disk: Record<string, unknown> = {};
  const prevChrome = (globalThis as { chrome?: unknown }).chrome;
  const area = {
    async get(key: string) {
      const val = disk[key];
      return val === undefined ? {} : { [key]: structuredClone(val) };
    },
    async set(items: Record<string, unknown>) {
      if (opts?.setDelayMs) {
        await new Promise((r) => setTimeout(r, opts.setDelayMs));
      }
      for (const [k, v] of Object.entries(items)) {
        disk[k] = structuredClone(v);
      }
    },
  };
  (globalThis as { chrome?: unknown }).chrome = { storage: { local: area } };
  return {
    disk,
    restore() {
      if (prevChrome === undefined) {
        delete (globalThis as { chrome?: unknown }).chrome;
      } else {
        (globalThis as { chrome?: unknown }).chrome = prevChrome;
      }
    },
  };
}

describe('per-conversation model ownership', () => {
  let restoreChrome: (() => void) | null = null;

  beforeEach(() => __resetConversationModelsForTests());
  afterEach(() => {
    restoreChrome?.();
    restoreChrome = null;
    __resetConversationModelsForTests();
  });

  it('treats conv:new as "no conversation yet"', () => {
    expect(isNewConversationKey('conv:new')).toBe(true);
    expect(isNewConversationKey(null)).toBe(true);
    expect(isNewConversationKey('conv:abc')).toBe(false);
  });

  it('a new conversation starts from the GCB-wide model', async () => {
    const m = await resolveConversationModel({
      platform: 'gemini',
      conversationKey: 'conv:new',
      globalSelection: carbon,
    });
    expect(m?.currentLabel).toBe('Carbon High');
  });

  it('an existing conversation keeps its own model regardless of the GCB-wide model', async () => {
    await setConversationModel('gemini', 'conv:a', neon);
    await setConversationModel('gemini', 'conv:b', carbon);
    const a = await resolveConversationModel({
      platform: 'gemini',
      conversationKey: 'conv:a',
      globalSelection: carbon, // latest choice made in conv:b
    });
    expect(a?.currentLabel).toBe('Neon High');
  });

  it('an existing conversation without a record is left alone (never forced to the global model)', async () => {
    const m = await resolveConversationModel({
      platform: 'gemini',
      conversationKey: 'conv:unknown',
      globalSelection: carbon,
    });
    expect(m).toBeUndefined();
  });

  it('onlyIfAbsent never overwrites an owned model; conv:new is never stored', async () => {
    await setConversationModel('gemini', 'conv:a', neon);
    expect(await setConversationModel('gemini', 'conv:a', carbon, { onlyIfAbsent: true })).toBe(false);
    expect((await getConversationModel('gemini', 'conv:a'))?.currentLabel).toBe('Neon High');
    expect(await setConversationModel('gemini', 'conv:new', carbon)).toBe(false);
  });

  it('reads fresh chrome.storage.local updates written by another context (prevents background reverting Workbench model switches)', async () => {
    const mock = installMockChromeStorage();
    restoreChrome = mock.restore;

    // 1. Conversation starts on Carbon High; background reads and caches/resolves it on turn 1.
    mock.disk['gcb:conversationModels:v1'] = {
      'gemini|conv:9e8d356b': carbon,
    };
    const turn1 = await resolveConversationModel({
      platform: 'gemini',
      conversationKey: 'conv:9e8d356b',
      globalSelection: carbon,
    });
    expect(turn1?.currentLabel).toBe('Carbon High');

    // 2. User switches the model in Workbench (separate JS context) from Carbon High -> Neon High.
    mock.disk['gcb:conversationModels:v1'] = {
      'gemini|conv:9e8d356b': neon,
    };

    // 3. On the next turn ("继续"), background MUST see Neon High instead of stale Carbon High!
    const turn2 = await resolveConversationModel({
      platform: 'gemini',
      conversationKey: 'conv:9e8d356b',
      globalSelection: neon,
    });
    expect(turn2?.currentLabel).toBe('Neon High');
  });

  it('performs read-modify-write so writes in one context do not clobber conversations written by another context', async () => {
    const mock = installMockChromeStorage();
    restoreChrome = mock.restore;

    mock.disk['gcb:conversationModels:v1'] = {
      'gemini|conv:a': carbon,
    };
    expect((await getConversationModel('gemini', 'conv:a'))?.currentLabel).toBe('Carbon High');

    // Another tab records conv:b while this context already read earlier.
    (mock.disk['gcb:conversationModels:v1'] as Record<string, unknown>)['gemini|conv:b'] = neon;

    // Updating conv:a here must preserve conv:b and respect onlyIfAbsent against external writes.
    await setConversationModel('gemini', 'conv:a', neon);
    expect(await setConversationModel('gemini', 'conv:b', carbon, { onlyIfAbsent: true })).toBe(false);
    expect((await getConversationModel('gemini', 'conv:a'))?.currentLabel).toBe('Neon High');
    expect((await getConversationModel('gemini', 'conv:b'))?.currentLabel).toBe('Neon High');
  });

  it('serializes in-process writes before reads so a quick read sees a just-issued write', async () => {
    const mock = installMockChromeStorage({ setDelayMs: 15 });
    restoreChrome = mock.restore;

    await setConversationModel('gemini', 'conv:fast', carbon);
    const writePromise = setConversationModel('gemini', 'conv:fast', neon);
    const readAfter = await getConversationModel('gemini', 'conv:fast');
    await writePromise;
    expect(readAfter?.currentLabel).toBe('Neon High');
  });
});
