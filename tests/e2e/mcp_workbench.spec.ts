import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import esbuild from 'esbuild';

test.describe('V4 External MCP Inspector, Project Trust Gate & Cloud Connector Handoff E2E', () => {
  test.use({ viewport: { width: 1420, height: 880 } });

  let bundleJs: string;
  let workbenchCss: string;

  test.beforeAll(async () => {
    const repoRoot = resolve(__dirname, '../..');
    workbenchCss = readFileSync(
      resolve(repoRoot, 'extension/entrypoints/workbench/style.css'),
      'utf-8',
    );

    const entryCode = `
      import { mountWorkbenchApp } from './entrypoints/workbench/ui.ts';
      window.__mcpCalls = [];
      window.__bootV4WorkbenchE2E = (st) => {
        let currentState = st;
        const ui = mountWorkbenchApp(document.getElementById('workbench-app'), {
          async openSetupPage() {},
          async openActivityPage() {},
          async focusGeminiTab(tabId) { window.__mcpCalls.push({ fn: 'focusGeminiTab', tabId }); },
          async pickWorkspace() {},
          async selectWorkspace() {},
          async updatePreferences() {},
          async startTask() {},
          async enqueueSteering() {},
          async refreshMcpHub() { window.__mcpCalls.push({ fn: 'refreshMcpHub' }); },
          async scanMcpImports() { window.__mcpCalls.push({ fn: 'scanMcpImports' }); },
          async importMcpJson(jsonText) {
            window.__mcpCalls.push({ fn: 'importMcpJson', jsonText });
          },
          async toggleMcpServer(serverId, enabled) {
            window.__mcpCalls.push({ fn: 'toggleMcpServer', serverId, enabled });
          },
          async removeMcpServer(serverId) {
            window.__mcpCalls.push({ fn: 'removeMcpServer', serverId });
          },
          async updateMcpToolPolicy(params) {
            window.__mcpCalls.push({ fn: 'updateMcpToolPolicy', params });
          },
          async setProjectMcpTrust(workspaceId, trusted) {
            window.__mcpCalls.push({ fn: 'setProjectMcpTrust', workspaceId, trusted });
            const next = structuredClone(currentState);
            next.mcpHub.projectMcpTrusted = trusted;
            next.mcpHub.servers[0].status = 'connected';
            next.mcpHub.servers[0].connected = true;
            currentState = next;
            ui.updateState(currentState);
          },
          async confirmSend() {},
          async decideApproval() {},
          async pause() {},
          async resume() {},
          async stop() {},
          async requestCompaction() { return ''; },
          async restoreLatestCheckpoint() { return []; },
        });
        ui.updateState(currentState);
        return ui;
      };
    `;

    const built = await esbuild.build({
      stdin: {
        contents: entryCode,
        resolveDir: resolve(repoRoot, 'extension'),
        loader: 'ts',
      },
      bundle: true,
      format: 'iife',
      write: false,
    });
    bundleJs = built.outputFiles[0]!.text;
  });

  test('navigates via /mcp slash command, enforces project .mcp.json trust gate, manages tools, and surfaces Cloud Connector confirm banner', async ({
    page,
  }) => {
    await page.setContent(`<!doctype html><html><head><style>${workbenchCss}</style></head><body><div id="workbench-app"></div></body></html>`);
    await page.addScriptTag({ content: bundleJs });

    const mockState = {
      hostConnected: true,
      hostError: null,
      hostInfo: {
        hostName: 'com.geminicoding.bridge',
        hostVersion: '0.1.0',
        protocolVersion: 1,
        os: 'windows',
        arch: 'x64',
        maxFrameBytes: 262144,
        privilegeNotice: '',
        capabilities: ['mcp.nativeClientHub'],
      },
      workspaces: [
        {
          workspaceId: 'ws-proj-1',
          name: 'fintech-core',
          displayHint: 'D:\\repos\\fintech-core',
          allowSendToGemini: true,
          lastUsedAtMs: Date.now(),
        },
      ],
      preferences: {
        mode: 'edit',
        autoSend: true,
        selectedWorkspaceId: 'ws-proj-1',
        agentAllowedCommands: [],
        maxConcurrentWorkers: 3,
      },
      mcpHub: {
        projectMcpPath: 'D:\\repos\\fintech-core\\.mcp.json',
        projectMcpTrusted: false,
        servers: [
          {
            serverId: 'sqlite_local',
            scope: 'project',
            enabled: true,
            connected: false,
            status: 'untrusted_project',
            transport: 'stdio',
            command: 'uvx',
            args: ['mcp-server-sqlite', '--db-path', './dev.db'],
            envKeys: ['DB_PASSPHRASE'],
            url: null,
            headerKeys: [],
            trust: 'ask_by_annotation',
            timeoutMs: 30000,
            disabledTools: [],
            readOnlyOverrides: [],
            tools: [
              {
                qualifiedName: 'local_mcp__sqlite_local__read_query',
                serverId: 'sqlite_local',
                rawName: 'read_query',
                description: 'Execute a SELECT query on local SQLite db',
                inputSchema: { type: 'object', required: ['query'] },
                enabled: true,
                readOnlyHint: true,
                destructiveHint: false,
                effectiveReadOnly: true,
              },
            ],
            lastError: null,
            stderrTail: ['sqlite mcp ready'],
            cloudOverlapHint: null,
          },
        ],
        tools: [
          {
            qualifiedName: 'local_mcp__sqlite_local__read_query',
            serverId: 'sqlite_local',
            rawName: 'read_query',
            description: 'Execute a SELECT query on local SQLite db',
            inputSchema: { type: 'object', required: ['query'] },
            enabled: true,
            readOnlyHint: true,
            destructiveHint: false,
            effectiveReadOnly: true,
          },
        ],
      },
      mcpImportCandidates: [
        {
          sourceApp: 'Cursor',
          sourcePath: '~/.cursor/mcp.json',
          serverId: 'github',
          transport: 'stdio',
          commandOrUrl: 'npx -y @modelcontextprotocol/server-github',
          cloudOverlapHint: '检测到 GitHub 属于公网服务：若已在 Gemini 网页的 Customize → Connectors 中连接，建议此处保持关闭。',
          config: { enabled: false },
        },
      ],
      activeTabGemini: {
        tabId: 77,
        conversationKey: 'conv:abc',
        documentId: 'doc-1',
        generating: false,
        hasDraft: false,
        nativeConfirmationPending: 'Allow @GitHub MCP Server to push commit to winse/demo?',
      },
      checkpoint: null,
    };

    await page.evaluate((st) => (window as any).__bootV4WorkbenchE2E(st), mockState);

    const cloudCard = page.getByTestId('wb-cloud-connector-confirm-card');
    await expect(cloudCard).toBeVisible();
    await expect(cloudCard).toContainText('Customize → Connectors');
    await page.getByTestId('wb-btn-jump-cloud-confirm').click();

    const composer = page.getByTestId('wb-composer-input');
    await composer.fill('/mcp');
    await composer.press('Enter');

    await expect(page.getByTestId('wb-mcp-dual-channel-card')).toBeVisible();
    await expect(page.getByTestId('wb-mcp-project-trust-card')).toBeVisible();
    await expect(page.getByTestId('wb-mcp-candidates')).toContainText('Customize → Connectors');

    await page.getByTestId('wb-btn-trust-project-mcp').click();
    await expect(page.getByTestId('wb-mcp-project-trust-card')).toHaveCount(0);
    const srvCard = page.getByTestId('wb-mcp-server-sqlite_local');
    await expect(srvCard).toContainText('DB_PASSPHRASE');

    await page.getByTestId('wb-mcp-expand-sqlite_local').click();
    await expect(srvCard).toContainText('read_query');
    await expect(srvCard).toContainText('sqlite mcp ready');

    await page.getByTestId('wb-btn-toggle-mcp-add').click();
    await expect(page.getByTestId('wb-mcp-import-form')).toBeVisible();
    await page.getByTestId('wb-btn-save-mcp-json').click();

    const calls = await page.evaluate(() => (window as any).__mcpCalls);
    expect(calls.some((c: any) => c.fn === 'focusGeminiTab')).toBe(true);
    expect(calls.some((c: any) => c.fn === 'setProjectMcpTrust' && c.trusted === true)).toBe(true);
    expect(calls.some((c: any) => c.fn === 'importMcpJson')).toBe(true);
  });
});
