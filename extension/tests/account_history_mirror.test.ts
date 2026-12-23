import { describe, expect, it } from 'vitest';
import {
  accountKeyFromEmail,
  fallbackAccountKey,
  readAccountIdentity,
} from '../src/adapter/common/account';
import { buildActivityLogsFromHostJournal } from '../src/activity/model';
import {
  HistoryHostApi,
  HistoryListing,
  HostMirroredCheckpointStore,
  MirrorMeta,
  MirrorMetaStore,
} from '../src/storage/host-mirror-store';
import { CheckpointStore, SaveCheckpointOptions, TaskCheckpoint } from '../src/storage/indexeddb';
import { WebModelPlatform } from '../src/storage/preferences';

class MemoryCheckpointStore implements CheckpointStore {
  readonly map = new Map<string, TaskCheckpoint>();
  latestId: string | null = null;

  async saveCheckpoint(cp: TaskCheckpoint, options?: SaveCheckpointOptions): Promise<void> {
    const clone = structuredClone(cp);
    clone.logs = (clone.logs ?? []).slice(-500);
    if (!options?.preserveUpdatedAt || !clone.updatedAtMs) {
      clone.updatedAtMs = Date.now();
    }
    this.map.set(clone.sessionId, clone);
    if (options?.updateLatest !== false) {
      this.latestId = clone.sessionId;
    }
  }

  async loadLatestCheckpoint(): Promise<TaskCheckpoint | null> {
    return this.latestId ? structuredClone(this.map.get(this.latestId) ?? null) : null;
  }

  async loadCheckpoint(sessionId: string): Promise<TaskCheckpoint | null> {
    return structuredClone(this.map.get(sessionId) ?? null);
  }

  async listCheckpoints(): Promise<TaskCheckpoint[]> {
    return Array.from(this.map.values())
      .map((cp) => structuredClone(cp))
      .sort((a, b) => (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0));
  }

  async loadCheckpointsForConversation(
    platform: WebModelPlatform,
    conversationKey: string,
  ): Promise<TaskCheckpoint[]> {
    return (await this.listCheckpoints())
      .filter((cp) => (cp.platform ?? 'gemini') === platform && cp.binding.conversationKey === conversationKey)
      .sort((a, b) => (a.updatedAtMs ?? 0) - (b.updatedAtMs ?? 0));
  }

  async updateCheckpointTitle(sessionId: string, title: string): Promise<void> {
    const cur = this.map.get(sessionId);
    if (cur) this.map.set(sessionId, { ...cur, title });
  }

  async deleteCheckpoint(sessionId: string): Promise<void> {
    this.map.delete(sessionId);
    if (this.latestId === sessionId) this.latestId = null;
  }

  async clearLatestPointer(): Promise<void> {
    this.latestId = null;
  }

  async clearAll(): Promise<void> {
    this.map.clear();
    this.latestId = null;
  }
}

class MemoryMetaStore implements MirrorMetaStore {
  meta: MirrorMeta = { tombstones: {} };
  async load(): Promise<MirrorMeta> {
    return structuredClone(this.meta);
  }
  async save(meta: MirrorMeta): Promise<void> {
    this.meta = structuredClone(meta);
  }
}

class FakeHistoryHost implements HistoryHostApi {
  readonly dbs = new Map<string, Map<string, { label?: string; doc: TaskCheckpoint }>>();
  failMode: null | 'offline' | 'unsupported' = null;
  putCount = 0;
  deleteCount = 0;

  private guard(): void {
    if (this.failMode === 'offline') throw new Error('Host disconnected');
    if (this.failMode === 'unsupported') throw new Error("Unknown RPC method 'history.list'");
  }

  async listHistory(accountKey: string): Promise<HistoryListing> {
    this.guard();
    const bucket = this.dbs.get(accountKey);
    if (!bucket) return { exists: false, items: [], total: 0, truncated: false };
    const items = Array.from(bucket.values())
      .map(({ doc }) => ({
        sessionId: doc.sessionId,
        updatedAtMs: doc.updatedAtMs,
        platform: doc.platform ?? 'gemini',
        conversationKey: doc.binding.conversationKey,
        title: doc.title ?? '',
        projectName: doc.projectName,
        round: doc.round,
        state: doc.state,
        messageCount: doc.messages?.length ?? 0,
        logCount: doc.logs?.length ?? 0,
      }))
      .sort((a, b) => b.updatedAtMs - a.updatedAtMs);
    return { exists: true, items, total: items.length, truncated: false };
  }

  async getHistory(accountKey: string, sessionId: string): Promise<TaskCheckpoint | null> {
    this.guard();
    const rec = this.dbs.get(accountKey)?.get(sessionId);
    return rec ? structuredClone(rec.doc) : null;
  }

  async putHistory(params: {
    accountKey: string;
    accountLabel?: string;
    sessionId: string;
    json: string;
  }): Promise<void> {
    this.guard();
    this.putCount += 1;
    let bucket = this.dbs.get(params.accountKey);
    if (!bucket) {
      bucket = new Map();
      this.dbs.set(params.accountKey, bucket);
    }
    bucket.set(params.sessionId, {
      label: params.accountLabel,
      doc: JSON.parse(params.json) as TaskCheckpoint,
    });
  }

  async deleteHistory(accountKey: string, sessionId: string): Promise<void> {
    this.guard();
    this.deleteCount += 1;
    this.dbs.get(accountKey)?.delete(sessionId);
  }
}

function makeCp(overrides: Partial<TaskCheckpoint> & { sessionId: string }): TaskCheckpoint {
  return {
    projectName: 'gemini-coding-bridge',
    os: 'windows',
    platform: 'gemini',
    binding: {
      tabId: 1,
      documentId: 'doc-1',
      conversationKey: `conv:${overrides.sessionId}`,
      route: `/app/${overrides.sessionId}`,
      workspaceId: 'ws-1',
    },
    mode: 'edit',
    autoSend: true,
    state: 'COMPLETED',
    round: 5,
    maxRounds: 0,
    requestId: 'r5',
    pendingOutboundText: null,
    pendingNextRequestId: null,
    pendingNextRound: null,
    pendingApproval: null,
    activeJobId: null,
    operations: [],
    recentSummary: 'ok',
    modifiedFiles: ['src/app.ts'],
    testStatus: 'passed',
    pauseReason: null,
    aiQuestion: null,
    finalSummary: 'Done',
    logs: [
      {
        id: 'log-1',
        timestampMs: 1000,
        round: 1,
        kind: 'tool',
        toolName: 'edit_files',
        status: 'ok',
        summary: 'Edited src/app.ts',
      },
    ],
    messages: [
      {
        id: 'm1',
        role: 'user',
        round: 1,
        timestampMs: 900,
        parts: [{ kind: 'text', text: 'Fix bug' }],
      },
    ],
    updatedAtMs: 5_000,
    ...overrides,
  };
}

describe('readAccountIdentity', () => {
  const parseHtml = (html: string): Document =>
    new DOMParser().parseFromString(html, 'text/html');

  it('detects English and Chinese Google Account chips and ignores emails inside chat messages', () => {
    const docEn = parseHtml(`
      <html><body>
        <header>
          <a href="https://accounts.google.com/SignOutOptions?hl=en" aria-label="Google Account: Alice Chen (Alice.Chen@Gmail.com)"></a>
        </header>
        <main><message-content>Contact fake@example.com</message-content></main>
      </body></html>
    `);
    const idEn = readAccountIdentity(docEn, 'https://gemini.google.com/u/1/app/abc');
    expect(idEn).toMatchObject({
      accountKey: 'alice.chen@gmail.com',
      email: 'alice.chen@gmail.com',
      displayName: 'Alice Chen',
      source: 'dom',
    });

    const docZh = parseHtml(`
      <html><body>
        <header>
          <button aria-label="Google 账号：张三 (zhangsan@company.com)"></button>
        </header>
      </body></html>
    `);
    const idZh = readAccountIdentity(docZh, 'https://gemini.google.com/app');
    expect(idZh).toMatchObject({
      accountKey: 'zhangsan@company.com',
      email: 'zhangsan@company.com',
      displayName: '张三',
      source: 'dom',
    });
  });

  it('never reads emails from conversation content or GCB overlay and falls back to /u/<n>/', () => {
    const doc = parseHtml(`
      <html><body>
        <div data-gcb-ui="true"><a aria-label="Google Account: Trap (trap@evil.com)"></a></div>
        <main><span aria-label="chat@content.com">chat@content.com</span></main>
      </body></html>
    `);
    const id = readAccountIdentity(doc, 'https://gemini.google.com/u/2/app');
    expect(id.source).toBe('url-index');
    expect(id.accountKey).toBe(fallbackAccountKey('https://gemini.google.com/u/2/app'));
    expect(id.accountKey).toBe('google-u2');
    expect(accountKeyFromEmail('Test+1@Example.COM')).toBe('test+1@example.com');
  });
});

describe('HostMirroredCheckpointStore (per-account durable DB)', () => {
  it('isolates accounts, survives complete IndexedDB wipe, and restores full logs', async () => {
    const local = new MemoryCheckpointStore();
    const host = new FakeHistoryHost();
    const meta = new MemoryMetaStore();
    let now = 10_000;

    const store = new HostMirroredCheckpointStore(local, host, {
      resolveAccount: async () => ({ accountKey: 'alice@gmail.com', label: 'Alice', source: 'dom' }),
      meta,
      idleDebounceMs: 0,
      now: () => now,
    });

    const richLogs = Array.from({ length: 120 }, (_, i) => ({
      id: `l-${i}`,
      timestampMs: 1000 + i,
      round: i + 1,
      kind: 'tool' as const,
      toolName: 'read_files',
      status: 'ok' as const,
      summary: `Step ${i}`,
    }));
    const aliceCp = makeCp({ sessionId: 's-alice-1', logs: richLogs, updatedAtMs: 10_000 });
    await store.saveCheckpoint(aliceCp);
    await store.flushPending();

    // Seed another account directly on host (e.g. from another browser tab/profile).
    const bobCp = makeCp({
      sessionId: 's-bob-1',
      accountKey: 'bob@gmail.com',
      title: 'Bob task',
      updatedAtMs: 11_000,
    });
    await host.putHistory({
      accountKey: 'bob@gmail.com',
      sessionId: 's-bob-1',
      json: JSON.stringify(bobCp),
    });

    // Simulate Chrome wiping IndexedDB completely!
    await local.clearAll();
    expect(await local.listCheckpoints()).toHaveLength(0);

    // Hydrate Alice -> only Alice's DB is restored, including all 120 logs (not truncated to 80).
    const restoredAlice = await store.hydrateAccount({
      accountKey: 'alice@gmail.com',
      label: 'Alice',
      source: 'dom',
    });
    expect(restoredAlice.restored).toBe(1);
    const loadedAlice = await local.loadCheckpoint('s-alice-1');
    expect(loadedAlice?.logs).toHaveLength(120);
    expect(loadedAlice?.accountKey).toBe('alice@gmail.com');
    expect(await local.loadCheckpoint('s-bob-1')).toBeNull();

    // Hydrate Bob -> Bob's DB is restored cleanly under bob@gmail.com.
    const restoredBob = await store.hydrateAccount({
      accountKey: 'bob@gmail.com',
      label: 'Bob',
      source: 'dom',
    });
    expect(restoredBob.restored).toBe(1);
    expect((await local.loadCheckpoint('s-bob-1'))?.accountKey).toBe('bob@gmail.com');
  });

  it('never lets a newer lossy DOM-synthesized checkpoint overwrite a rich Host checkpoint', async () => {
    const local = new MemoryCheckpointStore();
    const host = new FakeHistoryHost();
    const meta = new MemoryMetaStore();

    // Rich checkpoint already saved on Host earlier (round 26, 33 logs, modified files).
    const richHostCp = makeCp({
      sessionId: 's-mxfxkywe-sbmd',
      accountKey: 'alice@gmail.com',
      round: 26,
      modifiedFiles: ['src/a.ts', 'src/b.ts'],
      logs: Array.from({ length: 33 }, (_, i) => ({
        id: `log-${i}`,
        timestampMs: 2000 + i,
        round: i + 1,
        kind: 'tool' as const,
        toolName: 'edit_files',
        status: 'ok' as const,
        summary: `Edit #${i}`,
      })),
      updatedAtMs: 50_000,
    });
    await host.putHistory({
      accountKey: 'alice@gmail.com',
      sessionId: richHostCp.sessionId,
      json: JSON.stringify(richHostCp),
    });

    // IndexedDB was wiped while Host was disconnected, so DOM synthesis wrote a NEWER lossy checkpoint.
    const domLossyCp = makeCp({
      sessionId: 's-mxfxkywe-sbmd',
      accountKey: 'alice@gmail.com',
      round: 10,
      modifiedFiles: [],
      logs: [],
      domSynthesized: true,
      updatedAtMs: 90_000,
    });
    await local.saveCheckpoint(domLossyCp, { preserveUpdatedAt: true });

    const store = new HostMirroredCheckpointStore(local, host, {
      resolveAccount: async () => ({ accountKey: 'alice@gmail.com', source: 'dom' }),
      meta,
      idleDebounceMs: 0,
    });

    const res = await store.hydrateAccount({ accountKey: 'alice@gmail.com', source: 'dom' });
    expect(res.pushed).toBe(0);
    expect(res.restored).toBe(1);

    const recovered = await local.loadCheckpoint('s-mxfxkywe-sbmd');
    expect(recovered?.round).toBe(26);
    expect(recovered?.logs).toHaveLength(33);
    expect(recovered?.modifiedFiles).toEqual(['src/a.ts', 'src/b.ts']);
  });

  it('adopts legacy untagged checkpoints only once a real DOM email is identified (not url-index fallback)', async () => {
    const local = new MemoryCheckpointStore();
    const host = new FakeHistoryHost();
    const meta = new MemoryMetaStore();
    await local.saveCheckpoint(makeCp({ sessionId: 's-legacy-1', updatedAtMs: 1_000 }), {
      preserveUpdatedAt: true,
    });

    const store = new HostMirroredCheckpointStore(local, host, {
      resolveAccount: async () => null,
      meta,
      idleDebounceMs: 0,
    });

    // Transient url-index fallback during page load must NOT steal legacy checkpoints.
    const fallbackRes = await store.hydrateAccount({
      accountKey: 'google-u0',
      source: 'url-index',
    });
    expect(fallbackRes.adoptedLegacy).toBe(0);
    expect((await local.loadCheckpoint('s-legacy-1'))?.accountKey).toBeUndefined();

    // Once real DOM email resolves, legacy checkpoints are adopted and pushed to Alice's DB.
    const realRes = await store.hydrateAccount({
      accountKey: 'alice@gmail.com',
      label: 'Alice',
      source: 'dom',
    });
    await store.flushPending();
    expect(realRes.adoptedLegacy).toBe(1);
    expect((await local.loadCheckpoint('s-legacy-1'))?.accountKey).toBe('alice@gmail.com');
    expect(host.dbs.get('alice@gmail.com')?.has('s-legacy-1')).toBe(true);
  });

  it('respects tombstones when a session is deleted while Host is offline', async () => {
    const local = new MemoryCheckpointStore();
    const host = new FakeHistoryHost();
    const meta = new MemoryMetaStore();
    let clock = 10_000;

    const store = new HostMirroredCheckpointStore(local, host, {
      resolveAccount: async () => ({ accountKey: 'alice@gmail.com', source: 'dom' }),
      meta,
      idleDebounceMs: 0,
      hydrateRetryMs: 100,
      now: () => clock,
    });

    await store.saveCheckpoint(makeCp({ sessionId: 's-del-1', updatedAtMs: 10_000 }));
    await store.flushPending();
    expect(host.dbs.get('alice@gmail.com')?.has('s-del-1')).toBe(true);

    // Host goes offline, user deletes the session locally.
    host.failMode = 'offline';
    await store.deleteCheckpoint('s-del-1');
    expect(await local.loadCheckpoint('s-del-1')).toBeNull();
    expect(host.dbs.get('alice@gmail.com')?.has('s-del-1')).toBe(true);

    // Host comes back online: hydrate must delete on Host instead of resurrecting locally.
    host.failMode = null;
    clock += 500;
    const res = await store.hydrateAccount(
      { accountKey: 'alice@gmail.com', source: 'dom' },
      { force: true },
    );
    expect(res.restored).toBe(0);
    expect(await local.loadCheckpoint('s-del-1')).toBeNull();
    expect(host.dbs.get('alice@gmail.com')?.has('s-del-1')).toBe(false);
  });

  it('degrades gracefully when talking to an older Host without history RPCs', async () => {
    const local = new MemoryCheckpointStore();
    const host = new FakeHistoryHost();
    host.failMode = 'unsupported';
    const store = new HostMirroredCheckpointStore(local, host, {
      resolveAccount: async () => ({ accountKey: 'alice@gmail.com', source: 'dom' }),
      meta: new MemoryMetaStore(),
      idleDebounceMs: 0,
    });

    const res = await store.hydrateAccount({ accountKey: 'alice@gmail.com', source: 'dom' });
    expect(res.error).toMatch(/Unknown RPC method/);
    expect(store.getMirrorStatus().unsupported).toBe(true);

    // Local IndexedDB saves continue working cleanly with zero crashes.
    await store.saveCheckpoint(makeCp({ sessionId: 's-ok-1' }));
    expect(await local.loadCheckpoint('s-ok-1')).not.toBeNull();
  });

  it('never uploads external non-Workbench checkpoints and purges legacy external records from Host during hydration', async () => {
    const local = new MemoryCheckpointStore();
    const host = new FakeHistoryHost();
    const meta = new MemoryMetaStore();

    // Seed Host with one real Workbench session and one legacy auto-synced external session.
    const realCp = makeCp({
      sessionId: 's-workbench-1',
      accountKey: 'alice@gmail.com',
      title: '工作台功能优化',
      updatedAtMs: 10_000,
    });
    const externalHostCp = makeCp({
      sessionId: 's-dom-e58cc337',
      accountKey: 'alice@gmail.com',
      title: 'MCP-SuperAssistant-G 项目集成修复',
      protocolBootstrapped: false,
      domSynthesized: true,
      updatedAtMs: 20_000,
    });
    await host.putHistory({
      accountKey: 'alice@gmail.com',
      sessionId: realCp.sessionId,
      json: JSON.stringify(realCp),
    });
    await host.putHistory({
      accountKey: 'alice@gmail.com',
      sessionId: externalHostCp.sessionId,
      json: JSON.stringify(externalHostCp),
    });

    // Also seed local with a legacy external checkpoint that must never be uploaded.
    const externalLocalCp = makeCp({
      sessionId: 's-dom-localext',
      accountKey: 'alice@gmail.com',
      protocolBootstrapped: false,
      domSynthesized: true,
      updatedAtMs: 30_000,
    });
    await local.saveCheckpoint(externalLocalCp, { preserveUpdatedAt: true });

    const store = new HostMirroredCheckpointStore(local, host, {
      resolveAccount: async () => ({ accountKey: 'alice@gmail.com', source: 'dom' }),
      meta,
      idleDebounceMs: 0,
    });

    const res = await store.hydrateAccount({ accountKey: 'alice@gmail.com', source: 'dom' });
    expect(res.restored).toBe(1);
    expect(res.pushed).toBe(0);

    // Real Workbench session is restored; external Host session is NOT restored and is deleted from Host.
    expect(await local.loadCheckpoint('s-workbench-1')).not.toBeNull();
    expect(await local.loadCheckpoint('s-dom-e58cc337')).toBeNull();
    expect(await host.getHistory('alice@gmail.com', 's-dom-e58cc337')).toBeNull();
    expect(await host.getHistory('alice@gmail.com', 's-dom-localext')).toBeNull();

    // Direct saveCheckpoint with protocolBootstrapped=false must never schedule Host upload.
    await store.saveCheckpoint(
      makeCp({
        sessionId: 's-dom-direct',
        accountKey: 'alice@gmail.com',
        protocolBootstrapped: false,
        domSynthesized: true,
      }),
    );
    await store.flushPending();
    expect(await host.getHistory('alice@gmail.com', 's-dom-direct')).toBeNull();
  });
});

describe('buildActivityLogsFromHostJournal', () => {
  it('reconstructs deduplicated ActivityLogEntry timeline and modifiedFiles from Host journal.jsonl', () => {
    const { logs, modifiedFiles } = buildActivityLogsFromHostJournal({
      operations: [
        {
          operationId: 's-mxfxkywe-sbmd:r18:a:idx-17:c2',
          toolName: 'edit_files',
          state: 'PREPARED',
          updatedAtMs: 1000,
        },
        {
          operationId: 's-mxfxkywe-sbmd:r18:a:idx-17:c2',
          toolName: 'edit_files',
          state: 'SUCCEEDED',
          updatedAtMs: 1050,
          afterHashes: { 'extension/entrypoints/background.ts': 'sha256:abc' },
          cachedResult: { diff: '+hello' },
        },
        {
          operationId: 's-mxfxkywe-sbmd:r20:a:idx-19:c1',
          toolName: 'run_command',
          state: 'FAILED',
          updatedAtMs: 2000,
          cachedResult: { exitCode: 1, stderr: 'boom', durationMs: 320 },
          error: { code: 'EXEC_FAILED', message: 'exit 1' },
        },
      ],
    });

    expect(logs).toHaveLength(2);
    expect(logs[0]).toMatchObject({
      round: 18,
      toolName: 'edit_files',
      status: 'ok',
      diff: '+hello',
      targetPaths: ['extension/entrypoints/background.ts'],
    });
    expect(logs[1]).toMatchObject({
      round: 20,
      toolName: 'run_command',
      kind: 'error',
      status: 'error',
      exitCode: 1,
      stderr: 'boom',
      durationMs: 320,
    });
    expect(modifiedFiles).toEqual(['extension/entrypoints/background.ts']);
  });

  it('restores dual-track uiDiff, uiStdout, and uiStderr from Host journal cachedResult', () => {
    const { logs } = buildActivityLogsFromHostJournal({
      operations: [
        {
          operationId: 's-ui:r3:a:idx-1:c1',
          toolName: 'edit_files',
          state: 'SUCCEEDED',
          updatedAtMs: 1000,
          afterHashes: { 'src/app.ts': 'sha256:def' },
          cachedResult: {
            files: [{ path: 'src/app.ts', status: 'applied' }],
            uiDiff: '--- a/src/app.ts\n+++ b/src/app.ts\n-old\n+new',
          },
        },
        {
          operationId: 's-ui:r4:a:idx-2:c1',
          toolName: 'run_command',
          state: 'SUCCEEDED',
          updatedAtMs: 2000,
          cachedResult: {
            exitCode: 0,
            stdout: 'compacted',
            uiStdout: 'full local stdout',
            stderr: '',
            uiStderr: 'full local stderr',
          },
        },
      ],
    });

    expect(logs[0]?.diff).toContain('+new');
    expect(logs[1]?.stdout).toBe('full local stdout');
    expect(logs[1]?.stderr).toBe('full local stderr');
  });
});
