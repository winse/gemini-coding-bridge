import { McpHubSnapshot, McpImportCandidate } from '../../mcp/catalog';
import { el } from './dom-helpers';

export const DEFAULT_MCP_SERVERS_JSON_TEMPLATE =
  '{\n  "mcpServers": {\n    "sqlite_local": {\n      "command": "uvx",\n      "args": ["mcp-server-sqlite", "--db-path", "./dev.db"]\n    }\n  }\n}';

export interface McpInspectorPaneContext {
  mcpHub: McpHubSnapshot | null | undefined;
  mcpImportCandidates: McpImportCandidate[] | undefined;
  currentWorkspaceId: string | null;
  showMcpAddForm: boolean;
  mcpJsonDraft: string;
  expandedMcpServers: ReadonlySet<string>;
  onToggleAddForm: () => void;
  onMcpJsonDraftChange: (draft: string) => void;
  onMcpJsonImported: () => void;
  onToggleExpandServer: (serverId: string) => void;
  scanMcpImports?: () => Promise<void>;
  refreshMcpHub?: () => Promise<void>;
  setProjectMcpTrust?: (workspaceId: string, trusted: boolean) => Promise<void>;
  importMcpJson?: (jsonText: string) => Promise<void>;
  toggleMcpServer?: (serverId: string, enabled: boolean) => Promise<void>;
  removeMcpServer?: (serverId: string) => Promise<void>;
  updateMcpToolPolicy?: (params: {
    serverId: string;
    toolName: string;
    enabled?: boolean;
    readOnlyOverride?: boolean;
  }) => Promise<void>;
  showToast: (message: string) => void;
}

export function renderMcpInspectorPane(
  container: HTMLElement,
  ctx: McpInspectorPaneContext,
): void {
  const hub: McpHubSnapshot = ctx.mcpHub ?? {
    servers: [],
    tools: [],
    projectMcpPath: null,
    projectMcpTrusted: false,
  };
  const candidates = ctx.mcpImportCandidates ?? [];
  const currentWsId = ctx.currentWorkspaceId;

  // Dual-Channel Golden Division Guidance Card
  const guideCard = el('div', 'wb-fleet-card');
  guideCard.dataset.testid = 'wb-mcp-dual-channel-card';
  guideCard.append(
    el('strong', undefined, '双通道 MCP 协同边界'),
    el(
      'div',
      'wb-muted',
      '1. 云端公网服务（GitHub / Workspace / Notion 等）：推荐直接在 Gemini 网页的 Customize → Connectors 开启，由 Google 服务器原生零配置执行，不占本地上下文。',
    ),
    el(
      'div',
      'wb-muted',
      '2. 本机命令行与内网服务（SQLite / Docker / Playwright / 内网 API）：在此由 Rust gcb-host 原生托管，使用 local_mcp__* 命名空间与三档安全审批。',
    ),
  );

  const actionRow = el('div', 'wb-composer-left');
  const toggleAddBtn = el(
    'button',
    'wb-btn wb-btn-primary',
    ctx.showMcpAddForm ? '收起配置框' : '+ 添加 / 导入 MCP JSON',
  );
  toggleAddBtn.type = 'button';
  toggleAddBtn.dataset.testid = 'wb-btn-toggle-mcp-add';
  toggleAddBtn.addEventListener('click', () => {
    ctx.onToggleAddForm();
  });
  actionRow.appendChild(toggleAddBtn);

  if (ctx.scanMcpImports) {
    const scanBtn = el('button', 'wb-btn', '扫描 Claude/Cursor 配置');
    scanBtn.type = 'button';
    scanBtn.dataset.testid = 'wb-btn-scan-mcp';
    scanBtn.addEventListener('click', () => {
      void ctx
        .scanMcpImports!()
        .then(() => ctx.showToast('已扫描本机 Claude Desktop / Cursor MCP 配置。'))
        .catch((err) =>
          ctx.showToast(`扫描失败：${err instanceof Error ? err.message : String(err)}`),
        );
    });
    actionRow.appendChild(scanBtn);
  }

  if (ctx.refreshMcpHub) {
    const refBtn = el('button', 'wb-btn wb-btn-ghost', '↻ 刷新重连');
    refBtn.type = 'button';
    refBtn.dataset.testid = 'wb-btn-refresh-mcp';
    refBtn.addEventListener('click', () => {
      void ctx
        .refreshMcpHub!()
        .then(() => ctx.showToast('已刷新本地 MCP 连接与工具目录。'))
        .catch((err) =>
          ctx.showToast(`刷新失败：${err instanceof Error ? err.message : String(err)}`),
        );
    });
    actionRow.appendChild(refBtn);
  }
  guideCard.appendChild(actionRow);
  container.appendChild(guideCard);

  // Untrusted Project `.mcp.json` Security Gate Banner
  if (hub.projectMcpPath && !hub.projectMcpTrusted && currentWsId && ctx.setProjectMcpTrust) {
    const trustCard = el('div', 'wb-decision-card');
    trustCard.dataset.testid = 'wb-mcp-project-trust-card';
    trustCard.append(
      el('strong', undefined, '⚠ 检测到项目级 MCP 配置（待信任授权）'),
      el(
        'div',
        'wb-muted',
        `当前仓库包含 ${hub.projectMcpPath}。为防止陌生仓库自动执行恶意命令，需你确认信任后才会启动其中的本地 MCP 进程。`,
      ),
    );
    const trustBtn = el('button', 'wb-btn wb-btn-attention', '信任并启用此项目 MCP →');
    trustBtn.type = 'button';
    trustBtn.dataset.testid = 'wb-btn-trust-project-mcp';
    trustBtn.addEventListener('click', () => {
      void ctx
        .setProjectMcpTrust!(currentWsId, true)
        .then(() => ctx.showToast('已信任并加载当前项目的本地 MCP 配置。'))
        .catch((err) => ctx.showToast(err instanceof Error ? err.message : String(err)));
    });
    trustCard.appendChild(trustBtn);
    container.appendChild(trustCard);
  }

  // Add / Paste standard `mcpServers` JSON form
  if (ctx.showMcpAddForm && ctx.importMcpJson) {
    const formCard = el('div', 'wb-fleet-card');
    formCard.dataset.testid = 'wb-mcp-import-form';
    formCard.appendChild(
      el('div', 'wb-sec-label', '粘贴兼容 Claude / Cursor 的 mcpServers JSON（支持 ${ENV_VAR}）'),
    );
    const ta = el('textarea', 'wb-textarea') as HTMLTextAreaElement;
    ta.dataset.testid = 'wb-mcp-json-input';
    ta.rows = 6;
    let currentDraft = ctx.mcpJsonDraft || DEFAULT_MCP_SERVERS_JSON_TEMPLATE;
    ta.value = currentDraft;
    if (!ctx.mcpJsonDraft) {
      ctx.onMcpJsonDraftChange(currentDraft);
    }
    ta.addEventListener('input', () => {
      currentDraft = ta.value;
      ctx.onMcpJsonDraftChange(currentDraft);
    });
    const saveBtn = el('button', 'wb-btn wb-btn-primary', '保存并连接 →');
    saveBtn.type = 'button';
    saveBtn.dataset.testid = 'wb-btn-save-mcp-json';
    saveBtn.addEventListener('click', () => {
      void ctx
        .importMcpJson!(currentDraft)
        .then(() => {
          ctx.onMcpJsonImported();
          ctx.showToast('已导入并保存本地 MCP Server 配置（密钥仅保存在本机 Host）。');
        })
        .catch((err) =>
          ctx.showToast(`导入失败：${err instanceof Error ? err.message : String(err)}`),
        );
    });
    formCard.append(ta, saveBtn);
    container.appendChild(formCard);
  }

  // Discovered Claude / Cursor Import Candidates
  if (candidates.length > 0 && ctx.importMcpJson) {
    const candSec = el('div', 'wb-fleet-card');
    candSec.dataset.testid = 'wb-mcp-candidates';
    candSec.appendChild(el('div', 'wb-sec-label', `发现本机可导入配置 (${candidates.length})`));
    for (const c of candidates) {
      const row = el('div', 'wb-fleet-card');
      const rTop = el('div', 'wb-row');
      rTop.append(
        el('strong', undefined, `${c.serverId} (${c.sourceApp})`),
        el('span', 'wb-role-tag', c.transport),
      );
      row.appendChild(rTop);
      row.appendChild(el('div', 'wb-muted', c.commandOrUrl));
      if (c.cloudOverlapHint) {
        row.appendChild(el('div', 'wb-muted', `💡 ${c.cloudOverlapHint}`));
      }
      const impBtn = el('button', 'wb-btn', '导入此服务');
      impBtn.type = 'button';
      impBtn.addEventListener('click', () => {
        const payload = JSON.stringify({ mcpServers: { [c.serverId]: c.config } });
        void ctx
          .importMcpJson!(payload)
          .then(() => ctx.showToast(`已导入 ${c.serverId}`))
          .catch((err) => ctx.showToast(err instanceof Error ? err.message : String(err)));
      });
      row.appendChild(impBtn);
      candSec.appendChild(row);
    }
    container.appendChild(candSec);
  }

  // Active / Configured Local MCP Servers List
  const srvLabel = el('div', 'wb-sec-label');
  srvLabel.append(
    el('span', undefined, `本地 MCP 服务 (${hub.servers.length})`),
    el('span', 'wb-muted', `已启用工具 ${hub.tools.length}`),
  );
  container.appendChild(srvLabel);

  if (hub.servers.length === 0) {
    container.appendChild(
      el(
        'div',
        'wb-muted',
        '尚未配置本地 MCP 服务。点击上方「+ 添加 / 导入 MCP JSON」即可接入本机 stdio 或内网 HTTP/SSE 工具。',
      ),
    );
    return;
  }

  for (const srv of hub.servers) {
    const sCard = el('div', 'wb-fleet-card');
    sCard.dataset.testid = `wb-mcp-server-${srv.serverId}`;

    const sTop = el('div', 'wb-row');
    const sTitle = el('div', 'wb-subagent-row-title-wrap');
    const dotCls =
      srv.status === 'connected'
        ? 'wb-dot dot-ok'
        : srv.status === 'error'
          ? 'wb-dot dot-err'
          : 'wb-dot';
    sTitle.append(
      el('span', dotCls),
      el('strong', undefined, srv.serverId),
      el('span', 'wb-role-tag', srv.transport === 'streamable_http' ? 'HTTP/SSE' : 'stdio'),
    );
    if (srv.scope === 'project') {
      sTitle.appendChild(el('span', 'wb-role-tag', '项目级'));
    }

    const sControls = el('div', 'wb-composer-left');
    const statusText =
      srv.status === 'connected'
        ? `${srv.tools.filter((t) => t.enabled).length}/${srv.tools.length} 工具`
        : srv.status === 'untrusted_project'
          ? '待信任'
          : srv.status === 'error'
            ? '连接失败'
            : '已停用';
    sControls.appendChild(
      el(
        'span',
        srv.status === 'connected'
          ? 'wb-status-tag ok'
          : srv.status === 'error'
            ? 'wb-status-tag err'
            : 'wb-status-tag',
        statusText,
      ),
    );

    if (srv.scope === 'global' && ctx.toggleMcpServer) {
      const togBtn = el('button', 'wb-btn wb-btn-ghost', srv.enabled ? '停用' : '启用');
      togBtn.type = 'button';
      togBtn.dataset.testid = `wb-mcp-toggle-${srv.serverId}`;
      togBtn.addEventListener('click', () => {
        void ctx
          .toggleMcpServer!(srv.serverId, !srv.enabled)
          .catch((err) => ctx.showToast(err instanceof Error ? err.message : String(err)));
      });
      sControls.appendChild(togBtn);
    }
    if (srv.scope === 'global' && ctx.removeMcpServer) {
      const delBtn = el('button', 'wb-btn wb-btn-danger', '移除');
      delBtn.type = 'button';
      delBtn.addEventListener('click', () => {
        void ctx
          .removeMcpServer!(srv.serverId)
          .then(() => ctx.showToast(`已移除本地 MCP 服务 ${srv.serverId}`))
          .catch((err) => ctx.showToast(err instanceof Error ? err.message : String(err)));
      });
      sControls.appendChild(delBtn);
    }

    sTop.append(sTitle, sControls);
    sCard.appendChild(sTop);

    const endpointDesc =
      srv.transport === 'streamable_http'
        ? (srv.url ?? '')
        : `${srv.command ?? ''} ${srv.args.join(' ')}`.trim();
    if (endpointDesc) {
      sCard.appendChild(el('div', 'wb-muted', endpointDesc));
    }
    if (srv.envKeys.length > 0 || srv.headerKeys.length > 0) {
      const secretKeys = [...srv.envKeys, ...srv.headerKeys];
      sCard.appendChild(
        el('div', 'wb-muted', `已托管密钥字段（Host 侧隔离）：${secretKeys.join(', ')}`),
      );
    }
    if (srv.cloudOverlapHint) {
      sCard.appendChild(el('div', 'wb-muted', `💡 ${srv.cloudOverlapHint}`));
    }
    if (srv.lastError) {
      sCard.appendChild(el('div', 'wb-badge-err', `错误：${srv.lastError}`));
    }

    const isExpanded = ctx.expandedMcpServers.has(srv.serverId);
    if (srv.tools.length > 0 || srv.stderrTail.length > 0) {
      const expBtn = el(
        'button',
        'wb-btn wb-btn-ghost',
        isExpanded
          ? '▾ 收起工具与日志'
          : `▸ 管理 ${srv.tools.length} 个工具${srv.stderrTail.length > 0 ? ' / 查看排障日志' : ''}`,
      );
      expBtn.type = 'button';
      expBtn.dataset.testid = `wb-mcp-expand-${srv.serverId}`;
      expBtn.addEventListener('click', () => {
        ctx.onToggleExpandServer(srv.serverId);
      });
      sCard.appendChild(expBtn);
    }

    if (isExpanded) {
      for (const t of srv.tools) {
        const tRow = el('div', 'wb-subagent-log-item');
        const tLeft = el('div', 'wb-subagent-row-title-wrap');
        const chk = document.createElement('input');
        chk.type = 'checkbox';
        chk.checked = t.enabled;
        chk.disabled = srv.scope !== 'global' || !ctx.updateMcpToolPolicy;
        chk.addEventListener('change', () => {
          void ctx.updateMcpToolPolicy?.({
            serverId: srv.serverId,
            toolName: t.rawName,
            enabled: chk.checked,
          });
        });
        tLeft.append(
          chk,
          el('span', 'wb-tool-name', t.rawName),
          el('span', 'wb-muted', t.effectiveReadOnly ? '只读免批' : '写/需审批'),
        );
        tRow.append(tLeft, el('div', 'wb-muted', t.description.slice(0, 80)));
        sCard.appendChild(tRow);
      }
      if (srv.stderrTail.length > 0) {
        sCard.append(
          el('div', 'wb-muted', 'STDERR 诊断日志'),
          el('pre', 'wb-pre', srv.stderrTail.join('\n')),
        );
      }
    }

    container.appendChild(sCard);
  }
}
