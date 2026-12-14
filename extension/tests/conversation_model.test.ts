import { beforeEach, describe, expect, it } from 'vitest';
import {
  __resetConversationModelsForTests,
  getConversationModel,
  isNewConversationKey,
  resolveConversationModel,
  setConversationModel,
} from '../src/storage/conversation-model';

const neon = { currentLabel: 'Neon High', primaryLabel: 'Deeper analysis', updatedAtMs: 1 };
const carbon = { currentLabel: 'Carbon High', primaryLabel: 'Code and complex work', updatedAtMs: 2 };

describe('per-conversation model ownership', () => {
  beforeEach(() => __resetConversationModelsForTests());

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
});
