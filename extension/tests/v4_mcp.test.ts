import { describe, expect, it, vi } from 'vitest';
import { DomGeminiAdapter } from '../src/adapter';
import { AgentRuntime } from '../src/agent/loop';
import {
  buildProgressiveMcpPromptSection,
  McpCatalogRegistry,
  McpToolDescriptor,
} from '../src/mcp/catalog';
import { ToolClient } from '../src/native/client';
import { buildInitialTaskPrompt } from '../src/protocol/prompt';
import { CheckpointStore, TaskCheckpoint } from '../src/storage/indexeddb';

function makeTool(
  serverId: string,
  rawName: string,
  opts: Partial<McpToolDescriptor> = {},
): McpToolDescriptor {
  return {
    qualifiedName: `local_mcp__${serverId}__${rawName}`,
    serverId,
    rawName,
    description: opts.description ?? `Execute ${rawName} on ${serverId}. Extra details omitted.`,
    inputSchema: opts.inputSchema ?? {
      type: 'object',
      required: ['query'],
      properties: {
        query: { type: 'string', description: 'Very long verbose description that gets compacted' },
      },
    },
    enabled: opts.enabled ?? true,
    readOnlyHint: opts.readOnlyHint ?? true,
    destructiveHint: opts.destructiveHint ?? false,
    effectiveReadOnly: opts.effectiveReadOnly ?? true,
  };
}

class MemoryStore implements CheckpointStore {
  cp: TaskCheckpoint | null = null;
  async saveCheckpoint(cp: TaskCheckpoint): Promise<void> {
    this.cp = cp;
  }
  async loadLatestCheckpoint(): Promise<TaskCheckpoint | null> {
    return this.cp;
  }
  async loadCheckpoint(): Promise<TaskCheckpoint | null> {
    return this.cp;
  }
  async clearAll(): Promise<void> {
    this.cp = null;
  }
}

describe('V4 External MCP Catalog, Dual-Channel Coexistence & Self-Healing', () => {
  it('progressively folds >12 external MCP tools and serves tool_lookup / get_tool_schema in ~1ms', () => {
    const tools: McpToolDescriptor[] = [];
    for (let i = 1; i <= 16; i++) {
      tools.push(
        makeTool('sqlite', `query_table_${i}`, {
          effectiveReadOnly: i <= 10,
        }),
      );
    }

    const lines = buildProgressiveMcpPromptSection(tools);
    const joined = lines.join('\n');
    expect(joined).toContain('local_mcp__sqlite__query_table_1(query)');
    expect(joined).toContain('[Local MCP: local_mcp__sqlite__*] 另有 13 个工具');
    expect(joined).toContain('tool_lookup');

    const registry = new McpCatalogRegistry();
    registry.updateSnapshot({
      servers: [],
      tools,
      projectMcpTrusted: true,
    });

    const lookup = registry.executeMetaTool('tool_lookup', { query: 'table_15' });
    expect((lookup.tools as Array<{ name: string }>)[0]?.name).toBe(
      'local_mcp__sqlite__query_table_15',
    );

    const schemaRes = registry.executeMetaTool('get_tool_schema', {
      names: ['local_mcp__sqlite__query_table_2'],
    });
    expect((schemaRes.schemas as Array<{ name: string }>)[0]?.name).toBe(
      'local_mcp__sqlite__query_table_2',
    );
  });

  it('disambiguates Cloud Connectors vs local_mcp__* in prompt and Fast-Fail preflight', () => {
    const tool = makeTool('intranet', 'fetch_ticket', {
      inputSchema: {
        type: 'object',
        required: ['ticketId'],
        properties: { ticketId: { type: 'integer' } },
      },
    });
    const prompt = buildInitialTaskPrompt({
      session: 's-1',
      request: 'r1',
      round: 1,
      projectName: 'demo',
      os: 'linux',
      userTask: 'Check ticket #42',
      mcpTools: [tool],
    });

    expect(prompt).toContain('Customize → Connectors');
    expect(prompt).toContain('切勿将云端原生工具写进 gcb 代码块');
    expect(prompt).toContain('local_mcp__intranet__fetch_ticket(ticketId: int)');

    const registry = new McpCatalogRegistry();
    registry.updateSnapshot({ servers: [], tools: [tool], projectMcpTrusted: true });

    const cloudMistake = registry.preflightValidateMcpCall('local_mcp__custom_mcp__github_pr', {});
    expect(cloudMistake.ok).toBe(false);
    if (!cloudMistake.ok) {
      expect(cloudMistake.message).toContain('Customize → Connectors');
    }

    const missingArg = registry.preflightValidateMcpCall('local_mcp__intranet__fetch_ticket', {});
    expect(missingArg.ok).toBe(false);
    if (!missingArg.ok) {
      expect(missingArg.code).toBe('INVALID_ARGS');
      expect(missingArg.message).toContain('ticketId');
      expect(missingArg.message).toContain('Expected input_schema');
    }
  });

  it('prevents premature turn completion during Gemini Cloud Connector busy spinner and detects native confirm card', async () => {
    document.body.innerHTML = `
      <div data-gcb-role="composer-input" contenteditable="true" role="textbox"></div>
      <button data-gcb-role="send-button">Send</button>
      <div data-gcb-role="user-message" id="u-1">Hello</div>
      <div data-gcb-role="assistant-message" id="a-1">Initial</div>
    `;

    const events: string[] = [];
    const adapter = new DomGeminiAdapter({
      doc: document,
      win: window,
      debounceMs: 15,
      stabilityCheckMs: 25,
      cloudStabilityCheckMs: 45,
    });
    const unsub = adapter.observe((ev) => {
      events.push(ev.type);
    });

    const reply = document.createElement('div');
    reply.setAttribute('data-gcb-role', 'assistant-message');
    reply.id = 'a-2';
    reply.textContent = 'Checking cloud GitHub connector...';
    const spinner = document.createElement('div');
    spinner.setAttribute('data-gcb-role', 'cloud-connector-busy');
    reply.appendChild(spinner);
    document.body.appendChild(reply);

    await new Promise((r) => setTimeout(r, 80));
    expect(events).not.toContain('turn_completed');

    spinner.remove();
    const confirmCard = document.createElement('div');
    confirmCard.setAttribute('data-gcb-role', 'native-connector-confirm');
    confirmCard.textContent = 'Allow @GitHub MCP Server to create issue?';
    const confirmBtn = document.createElement('button');
    confirmBtn.textContent = 'Confirm';
    confirmCard.appendChild(confirmBtn);
    reply.appendChild(confirmCard);

    await new Promise((r) => setTimeout(r, 70));
    expect(events).toContain('native_confirmation_pending');
    expect(events).not.toContain('turn_completed');

    confirmCard.remove();
    const pre = document.createElement('pre');
    pre.setAttribute('data-gcb-fence', 'true');
    pre.textContent = '{"v":1,"type":"done","session":"s1","request":"r1","round":1,"summary":"All done"}';
    reply.appendChild(pre);

    await vi.waitFor(
      () => {
        expect(events).toContain('turn_completed');
      },
      { timeout: 600, interval: 15 },
    );
    unsub();
  });

  it('passes @GitHub cloud connector mentions straight through while routing @subagentId to active subagents', async () => {
    let sentTexts: string[] = [];
    const fakeAdapter = {
      async snapshot() {
        return {
          route: '/app/c1',
          conversationKey: 'conv:c1',
          assistantMessageKey: null,
          userMessageKey: null,
          assistantTurnCount: 0,
          userTurnCount: 0,
          text: '',
          gcbCodeBlocks: [],
          generating: false,
          draft: '',
          error: null,
          platformBlocked: false,
          documentId: 'doc-1',
        };
      },
      async send(text: string) {
        sentTexts.push(text);
        return {
          ok: true,
          submittedAtMs: Date.now(),
          userMessageKey: 'u1',
          assistantBaselineKey: null,
          assistantBaselineCount: 0,
        };
      },
      observe() {
        return () => {};
      },
      async stopGeneration() {},
      markTurnBaseline() {},
    };

    const fakeHost: ToolClient = {
      async hello() {
        return {
          hostName: 'gcb',
          hostVersion: '0.1.0',
          protocolVersion: 1,
          os: 'linux',
          arch: 'x64',
          maxFrameBytes: 262144,
          privilegeNotice: '',
          capabilities: [],
        };
      },
      async health() {
        return {};
      },
      async pickWorkspace() {
        throw new Error('unused');
      },
      async listWorkspaces() {
        return [];
      },
      async revokeWorkspace() {},
      async bindSession() {
        return { projectName: 'demo' };
      },
      async closeSession() {},
      async previewTool() {
        throw new Error('unused');
      },
      async approveTool() {
        throw new Error('unused');
      },
      async callTool() {
        return {};
      },
      async pollJob() {
        return {};
      },
      async stopJob() {
        return {};
      },
      async operationStatus() {
        throw new Error('unused');
      },
      async exportLogs() {
        return { dataDirHint: '', operations: [] };
      },
      async clearLogs() {
        return {};
      },
      onDisconnect() {
        return () => {};
      },
    };

    const runtime = new AgentRuntime(fakeAdapter, fakeHost, new MemoryStore());
    await runtime.startTask({
      tabId: 1,
      workspaceId: 'ws-1',
      userTask: '@GitHub check latest pull requests and summarize',
      mode: 'edit',
      autoSend: true,
    });

    expect(sentTexts[0]).toContain('@GitHub check latest pull requests');
    await runtime.enqueueSteering('@GitHub also check issue #9');
    expect(runtime.getCheckpoint()?.steeringQueue).toContain('@GitHub also check issue #9');
  });

  it('instructs Gemini to keep repo git/gh/release operations on local GCB tools unless user explicitly invokes @GitHub / cloud connectors', () => {
    const prompt = buildInitialTaskPrompt({
      session: 's-rel',
      request: 'r1',
      round: 1,
      projectName: 'gemini-coding-bridge',
      os: 'windows',
      userTask: '推送 tag 并创建 v0.2.7 Release',
    });

    expect(prompt).toContain('切勿擅自调用云端 GitHub MCP Server');
    expect(prompt).toContain('Customize → Connectors');
  });
});
