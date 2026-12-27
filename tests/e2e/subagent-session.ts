import type { AdapterEvent, ConversationSnapshot, PlatformAdapter } from '../../extension/src/adapter/common/types';
import { AgentRuntime } from '../../extension/src/agent/loop';
import { NativeHostClient } from '../../extension/src/native/client';
import { NativeTransport } from '../../extension/src/native/transport';
import { IndexedDbCheckpointStore } from '../../extension/src/storage/indexeddb';
import { SubagentOrchestrator } from '../../extension/src/subagent/orchestrator';
import { ManagedWorkerTabPool } from '../../extension/src/subagent/tab-pool';

// Only the website is scripted. The runtime, worker lifetimes, store and Host are real.
class Conversation implements PlatformAdapter {
  private listeners = new Set<(e: AdapterEvent) => void>();
  private current: ConversationSnapshot;
  sent: { key: string; text: string }[] = [];

  constructor(id: string) {
    this.current = {
      route: '/app/' + id, conversationKey: 'conv:' + id, documentId: 'doc-' + id,
      assistantMessageKey: null, userMessageKey: null, userTurnCount: 0, assistantTurnCount: 0,
      text: '', gcbCodeBlocks: [], generating: false, draft: '', error: null, platformBlocked: false,
    };
  }

  async snapshot() { return structuredClone(this.current); }
  markTurnBaseline() {}
  async stopGeneration() {}
  observe(listener: (e: AdapterEvent) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async send(text: string) {
    const state = this.current;
    this.sent.push({ key: state.conversationKey, text });
    state.userMessageKey = 'u-' + ++state.userTurnCount;
    return {
      ok: true, submittedAtMs: Date.now(), userMessageKey: state.userMessageKey,
      assistantBaselineKey: state.assistantMessageKey, assistantBaselineCount: state.assistantTurnCount,
    };
  }

  async reply(payload: Record<string, unknown>) {
    const state = this.current;
    state.assistantMessageKey = 'a-' + ++state.assistantTurnCount;
    const raw = JSON.stringify({ v: 1, ...payload });
    state.text = '```gcb\n' + raw + '\n```';
    state.gcbCodeBlocks = [raw];
    const snapshot = await this.snapshot();
    for (const cb of this.listeners) cb({ type: 'turn_completed', snapshot });
  }

  async switchTo(id: string) {
    const previousKey = this.current.conversationKey;
    const currentKey = 'conv:' + id;
    this.current.conversationKey = currentKey;
    this.current.route = '/app/' + id;
    const snapshot = await this.snapshot();
    for (const cb of this.listeners) cb({ type: 'route_changed', previousKey, currentKey, snapshot });
  }
}

declare global {
  interface Window {
    __sessionRpc(request: unknown): Promise<unknown>;
    sessionTest: typeof sessionTest;
  }
}

const primary = new Conversation('primary');
const worker = new Conversation('worker');
const store = new IndexedDbCheckpointStore();
const client = new NativeHostClient(new NativeTransport(() => {
  const listeners = new Set<(response: unknown) => void>();
  return {
    postMessage(request) {
      void window.__sessionRpc(request).then(response => listeners.forEach(cb => cb(response)));
    },
    disconnect() {},
    onMessage: { addListener(cb) { listeners.add(cb); } },
    onDisconnect: { addListener() {} },
  };
}));
const runtime = new AgentRuntime(primary, client, store);
const pool = new ManagedWorkerTabPool(async () => ({
  tabId: 2, adapter: worker, destroy: async () => {},
}), 1);
const orchestrator = new SubagentOrchestrator(client, pool, {
  onStateChanged: () => runtime.syncSubagentSnapshot(),
  pushRootMailbox: message => runtime.pushMailboxNotification(message),
});
runtime.attachOrchestrator(orchestrator);

const sessionTest = {
  async start() {
    const { workspaceId } = await client.pickWorkspace(true);
    await runtime.startTask({ workspaceId, tabId: 1, userTask: '分析目录结构', mode: 'agent', autoSend: true });
    const cp = runtime.getCheckpoint()!;
    await primary.reply({
      type: 'calls', session: cp.sessionId, request: cp.requestId, round: cp.round,
      calls: [{
        id: 'inspect', name: 'spawn_subagents',
        args: { mode: 'parallel', wait: true, tasks: [
          { id: 'scout', role: 'explore', title: '检查目录', prompt: '总结目录结构' },
        ] },
      }],
    });
  },
  switchTo(id: string) { return primary.switchTo(id); },
  async finishWorker() {
    const session = runtime.getCheckpoint()!.subagents![0]!.childSessionId;
    await worker.reply({ type: 'done', session, request: 'r1', round: 1, summary: 'SCOUT_COMPLETED' });
  },
  async state() {
    const cp = runtime.getCheckpoint()!;
    const persisted = await store.loadCheckpoint(cp.sessionId);
    return {
      state: cp.state, round: cp.round,
      workerMessages: worker.sent.length,
      workerStatus: cp.subagents?.[0]?.status,
      sentTo: primary.sent.map(message => message.key),
      delivered: primary.sent.filter(message => message.text.includes('SCOUT_COMPLETED')).length,
      persistedRound: persisted?.round,
    };
  },
  dispose() { runtime.dispose(); },
};
window.sessionTest = sessionTest;
