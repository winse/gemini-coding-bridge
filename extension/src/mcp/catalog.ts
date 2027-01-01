import { LOCAL_MCP_PREFIX } from '../protocol/schemas';
import {
  BuiltinCapabilityPack,
  BuiltinCapabilityToolSpec,
  getActiveBuiltinCapabilityPacks,
} from '../protocol/capability-packs';

export type McpTransportKind = 'stdio' | 'streamable_http';
export type McpTrustMode = 'always_ask' | 'ask_by_annotation';

export interface McpToolDescriptor {
  qualifiedName: string;
  serverId: string;
  rawName: string;
  description: string;
  inputSchema: Record<string, unknown>;
  enabled: boolean;
  readOnlyHint: boolean;
  destructiveHint: boolean;
  effectiveReadOnly: boolean;
}

export interface McpServerPublicView {
  serverId: string;
  scope: 'global' | 'project';
  enabled: boolean;
  connected: boolean;
  status: 'connected' | 'disabled' | 'error' | 'untrusted_project';
  transport: McpTransportKind;
  command?: string | null;
  args: string[];
  envKeys: string[];
  url?: string | null;
  headerKeys: string[];
  trust: McpTrustMode;
  timeoutMs: number;
  disabledTools: string[];
  readOnlyOverrides: string[];
  tools: McpToolDescriptor[];
  lastError?: string | null;
  stderrTail: string[];
  cloudOverlapHint?: string | null;
}

export interface McpImportCandidate {
  sourceApp: string;
  sourcePath: string;
  serverId: string;
  transport: McpTransportKind;
  commandOrUrl: string;
  cloudOverlapHint?: string | null;
  config: Record<string, unknown>;
}

export interface McpHubSnapshot {
  servers: McpServerPublicView[];
  tools: McpToolDescriptor[];
  projectMcpPath?: string | null;
  projectMcpTrusted: boolean;
}

const INTERNAL_SCHEMA_KEYS = new Set<string>(['_wc']);

export function oneLiner(desc?: string, maxLen = 64): string {
  const first =
    (desc || '')
      .trim()
      .replace(/\s+/g, ' ')
      .split(/(?<=[.!?。！？])\s*/)[0] || '';
  if (first.length <= maxLen) return first;
  return first.slice(0, maxLen - 1).replace(/[,;:\-，；：]+$/, '') + '…';
}

function formatObjectRequiredHint(schemaObj: Record<string, unknown>, fallback: string): string {
  const req = Array.isArray(schemaObj.required) ? schemaObj.required : null;
  if (!req) return fallback;
  const keys = req.filter(
    (name): name is string => typeof name === 'string' && !INTERNAL_SCHEMA_KEYS.has(name),
  );
  if (keys.length === 0) return fallback;
  return keys.length <= 3 ? `{${keys.join(', ')}}` : `{${keys.slice(0, 3).join(', ')}, …}`;
}

function formatCompactTypeHint(propSchema: unknown): string {
  if (!propSchema || typeof propSchema !== 'object' || Array.isArray(propSchema)) return '';
  const prop = propSchema as Record<string, unknown>;
  const rawType = Array.isArray(prop.type) ? prop.type.find((t) => t !== 'null') : prop.type;

  switch (rawType) {
    case 'boolean':
      return 'bool';
    case 'integer':
      return 'int';
    case 'number':
      return 'num';
    case 'object':
      return formatObjectRequiredHint(prop, 'object');
    case 'array': {
      const items = prop.items;
      const itemType =
        items && typeof items === 'object' && !Array.isArray(items)
          ? (items as Record<string, unknown>).type
          : undefined;
      if (itemType === 'object') {
        return `${formatObjectRequiredHint(items as Record<string, unknown>, 'object')}[]`;
      }
      if (itemType === 'string') return 'string[]';
      return 'array';
    }
    default:
      return '';
  }
}

function extractConditionalSelector(
  obj: Record<string, unknown>,
  requiredSet: Set<string>,
): string {
  const variants = Array.isArray(obj.oneOf)
    ? obj.oneOf
    : Array.isArray(obj.anyOf)
      ? obj.anyOf
      : null;
  if (!variants || variants.length < 2 || variants.length > 4) return '';

  const branches: string[] = [];
  for (const variant of variants) {
    if (!variant || typeof variant !== 'object' || Array.isArray(variant)) return '';
    const req = (variant as Record<string, unknown>).required;
    if (!Array.isArray(req)) return '';
    const keys = req.filter(
      (name): name is string =>
        typeof name === 'string' && !INTERNAL_SCHEMA_KEYS.has(name) && !requiredSet.has(name),
    );
    if (keys.length === 0) return '';
    branches.push(keys.join('+'));
  }
  return branches.length >= 2 ? branches.join(' | ') : '';
}

/**
 * Generates an ultra-compact required parameter signature like `(sql)` or `(table, rows: {id}[])`
 * inspired by MCP-SuperAssistant-G `formatCompactParamSignature`.
 */
export function formatCompactParamSignature(schema?: Record<string, unknown>): string {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return '()';
  const props =
    schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)
      ? (schema.properties as Record<string, unknown>)
      : null;
  const req = Array.isArray(schema.required) ? schema.required : null;
  const requiredNames = (req ?? []).filter(
    (name): name is string => typeof name === 'string' && !INTERNAL_SCHEMA_KEYS.has(name),
  );
  const selector = extractConditionalSelector(schema, new Set(requiredNames));
  if (!selector && requiredNames.length === 0) return '()';

  const maxParams = 5;
  const parts: string[] = [];
  if (selector) parts.push(selector);
  const remaining = Math.max(0, maxParams - parts.length);
  for (const name of requiredNames.slice(0, remaining)) {
    const hint = props ? formatCompactTypeHint(props[name]) : '';
    parts.push(hint ? `${name}: ${hint}` : name);
  }
  if (requiredNames.length > remaining) parts.push('…');
  return `(${parts.join(', ')})`;
}

/**
 * Strips overly verbose parameter descriptions and internal keys while preserving all structural
 * JSON Schema constraints (`required`, `enum`, `oneOf`, `anyOf`, `type`, `properties`).
 */
export function compactInputSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) {
    return schema.map((item) => compactInputSchema(item));
  }
  if (!schema || typeof schema !== 'object') {
    return schema;
  }
  const input = schema as Record<string, unknown>;
  const out: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(input)) {
    if (key === 'properties' && value && typeof value === 'object' && !Array.isArray(value)) {
      const nextProps: Record<string, unknown> = {};
      for (const [propName, propSchema] of Object.entries(value as Record<string, unknown>)) {
        if (INTERNAL_SCHEMA_KEYS.has(propName)) continue;
        nextProps[propName] = compactInputSchema(propSchema);
      }
      out[key] = nextProps;
      continue;
    }
    if (key === 'required' && Array.isArray(value)) {
      const filtered = value.filter(
        (req) => typeof req !== 'string' || !INTERNAL_SCHEMA_KEYS.has(req),
      );
      if (filtered.length > 0) out[key] = filtered;
      continue;
    }
    if (key === 'description' && typeof value === 'string') {
      out[key] = oneLiner(value, 140);
      continue;
    }
    out[key] = compactInputSchema(value);
  }
  return out;
}

/**
 * Builds the Tier-2 progressive MCP catalog prompt lines:
 * - <= 12 enabled tools: full compact single-line signatures
 * - > 12 enabled tools: top 3 tools per server + folded namespace group summary + meta-tool hint
 */
export function buildProgressiveMcpPromptSection(
  tools: McpToolDescriptor[],
  options: { readOnlyOnly?: boolean } = {},
): string[] {
  const active = tools.filter(
    (t) => t.enabled && (!options.readOnlyOnly || t.effectiveReadOnly),
  );
  if (active.length === 0) {
    return [];
  }

  const lines: string[] = ['[本机/内网扩展 MCP 工具（通过 GCB/1 gcb 代码块调用）]'];

  if (active.length <= 12) {
    for (const t of active) {
      const sig = formatCompactParamSignature(t.inputSchema);
      const desc = oneLiner(t.description, 60);
      const roTag = t.effectiveReadOnly ? '' : ' [需审批]';
      lines.push(`- ${t.qualifiedName}${sig}${roTag}${desc ? ` -> ${desc}` : ''}`);
    }
    lines.push(
      '- get_tool_schema({names:[...]}) -> 查询上述 local_mcp__* 工具的完整可选参数 JSON Schema',
    );
    return lines;
  }

  // Group by serverId for progressive folding
  const byServer = new Map<string, McpToolDescriptor[]>();
  for (const t of active) {
    const list = byServer.get(t.serverId) ?? [];
    list.push(t);
    byServer.set(t.serverId, list);
  }

  for (const [serverId, list] of byServer.entries()) {
    // Prioritize read-only tools in core preview
    const sorted = [...list].sort(
      (a, b) => Number(b.effectiveReadOnly) - Number(a.effectiveReadOnly),
    );
    const core = sorted.slice(0, 3);
    const deferred = sorted.slice(3);
    for (const t of core) {
      const sig = formatCompactParamSignature(t.inputSchema);
      const desc = oneLiner(t.description, 54);
      lines.push(`- ${t.qualifiedName}${sig}${desc ? ` -> ${desc}` : ''}`);
    }
    if (deferred.length > 0) {
      const previewNames =
        deferred.length <= 10
          ? deferred.map((d) => d.rawName).join(', ')
          : `${deferred
              .slice(0, 8)
              .map((d) => d.rawName)
              .join(', ')} …`;
      lines.push(
        `- [Local MCP: ${LOCAL_MCP_PREFIX}${serverId}__*] 另有 ${deferred.length} 个工具 (${previewNames}) — 调用前先用 tool_lookup / get_tool_schema 查询`,
      );
    }
  }

  lines.push(
    '- tool_lookup({query?, server?}) -> 按关键词检索本地已挂载 MCP 工具目录（1ms 内存返回）',
    '- get_tool_schema({names:[...]}) -> 拉取指定 local_mcp__* 工具的精确输入 JSON Schema',
  );
  return lines;
}

const CLOUD_CONNECTOR_KEYWORDS = [
  'custom_mcp__',
  'gmail:',
  'drive:',
  'calendar:',
  'google:',
  'github',
  'workspace',
  'notion',
  'slack',
  'linear',
];

/**
 * In-memory catalog & ~1ms Fast-Fail / Schema-on-Error self-healing helper.
 */
export class McpCatalogRegistry {
  private snapshot: McpHubSnapshot = {
    servers: [],
    tools: [],
    projectMcpPath: null,
    projectMcpTrusted: false,
  };

  updateSnapshot(next: McpHubSnapshot): void {
    this.snapshot = next;
  }

  getSnapshot(): McpHubSnapshot {
    return this.snapshot;
  }

  getActiveTools(options: { readOnlyOnly?: boolean } = {}): McpToolDescriptor[] {
    return this.snapshot.tools.filter(
      (t) => t.enabled && (!options.readOnlyOnly || t.effectiveReadOnly),
    );
  }

  findTool(qualifiedName: string): McpToolDescriptor | undefined {
    return this.snapshot.tools.find((t) => t.qualifiedName === qualifiedName && t.enabled);
  }

  /**
   * Executes client-side `tool_lookup` or `get_tool_schema` in ~1ms with zero network/Host overhead.
   * Unified progressive discovery across BOTH built-in deferred capability packs (e.g. `google_flow`)
   * and external `local_mcp__*` tools so Round-1 prompt stays lean as integrations scale.
   */
  executeMetaTool(
    name: 'tool_lookup' | 'get_tool_schema',
    args: Record<string, unknown>,
    options: { readOnlyOnly?: boolean; enableFlowTools?: boolean; enableBrowserTools?: boolean } = {},
  ): Record<string, unknown> {
    const mcpPool = this.getActiveTools(options);
    const activePacks = getActiveBuiltinCapabilityPacks({
      enableFlowTools: options.enableFlowTools,
      enableBrowserTools: options.enableBrowserTools,
    });
    const builtinPool: Array<{ pack: BuiltinCapabilityPack; tool: BuiltinCapabilityToolSpec }> = [];
    for (const pack of activePacks) {
      for (const tool of pack.tools) {
        if (!options.readOnlyOnly || tool.readOnly) {
          builtinPool.push({ pack, tool });
        }
      }
    }

    if (name === 'get_tool_schema') {
      const requested: string[] = Array.isArray(args.names)
        ? (args.names as unknown[]).filter((x): x is string => typeof x === 'string')
        : typeof args.name === 'string'
          ? [args.name]
          : [];

      const schemas = [];
      const unknown: string[] = [];
      const matchedPackMap = new Map<string, BuiltinCapabilityPack>();
      for (const reqName of requested) {
        const builtinMatch = builtinPool.find((b) => b.tool.name === reqName);
        if (builtinMatch) {
          matchedPackMap.set(builtinMatch.pack.packId, builtinMatch.pack);
          schemas.push({
            name: builtinMatch.tool.name,
            pack: builtinMatch.pack.packId,
            readOnly: builtinMatch.tool.readOnly,
            signature: builtinMatch.tool.compactSignature,
            description: builtinMatch.tool.description,
            inputSchema: compactInputSchema(builtinMatch.tool.inputSchema),
          });
          continue;
        }
        const match =
          mcpPool.find((t) => t.qualifiedName === reqName) ??
          mcpPool.find((t) => t.rawName === reqName);
        if (match) {
          schemas.push({
            name: match.qualifiedName,
            server: match.serverId,
            readOnly: match.effectiveReadOnly,
            description: oneLiner(match.description, 160),
            inputSchema: compactInputSchema(match.inputSchema),
          });
        } else {
          unknown.push(reqName);
        }
      }
      const matchedPacks = Array.from(matchedPackMap.values()).map((p) => ({
        packId: p.packId,
        title: p.title,
        guidelines: options.readOnlyOnly ? p.readOnlyGuidelines : p.guidelines,
      }));
      return {
        schemas,
        ...(matchedPacks.length > 0 ? { capabilityPacks: matchedPacks } : {}),
        ...(unknown.length > 0
          ? {
              unknownTools: unknown,
              hint: 'Use tool_lookup({query}) to search available built-in capability packs and local_mcp__* tools',
            }
          : {}),
      };
    }

    // tool_lookup
    const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
    const serverFilter =
      typeof args.pack === 'string' && args.pack.trim()
        ? args.pack.trim().toLowerCase()
        : typeof args.server === 'string'
          ? args.server.trim().toLowerCase()
          : '';
    const isWildcardQuery = !query || query === '*' || query === 'all';
    const tokens = isWildcardQuery ? [] : query.split(/[\s,，/]+/).filter(Boolean);

    // 1. Match built-in deferred capability packs
    let matchedBuiltin = builtinPool;
    if (serverFilter) {
      matchedBuiltin = matchedBuiltin.filter(
        ({ pack, tool }) =>
          pack.packId.toLowerCase().includes(serverFilter) ||
          pack.title.toLowerCase().includes(serverFilter) ||
          tool.name.toLowerCase().includes(serverFilter),
      );
    }
    if (tokens.length > 0) {
      const hayFor = ({ pack, tool }: { pack: BuiltinCapabilityPack; tool: BuiltinCapabilityToolSpec }) =>
        [
          pack.packId,
          pack.title,
          pack.summary,
          ...pack.keywords,
          tool.name,
          tool.description,
          ...tool.keywords,
        ]
          .join(' ')
          .toLowerCase();
      let strict = matchedBuiltin.filter((item) => {
        const hay = hayFor(item);
        return tokens.every((tok) => hay.includes(tok));
      });
      if (strict.length === 0 && tokens.length > 1) {
        strict = matchedBuiltin.filter((item) => {
          const hay = hayFor(item);
          return tokens.some((tok) => hay.includes(tok));
        });
      }
      matchedBuiltin = strict;
    }

    // 2. Match external local_mcp__* tools
    let matchedMcp = mcpPool;
    if (serverFilter) {
      matchedMcp = matchedMcp.filter((t) => t.serverId.toLowerCase().includes(serverFilter));
    }
    if (tokens.length > 0) {
      let strict = matchedMcp.filter((t) => {
        const hay = `${t.qualifiedName} ${t.rawName} ${t.description}`.toLowerCase();
        return tokens.every((tok) => hay.includes(tok));
      });
      if (strict.length === 0 && tokens.length > 1) {
        strict = matchedMcp.filter((t) => {
          const hay = `${t.qualifiedName} ${t.rawName} ${t.description}`.toLowerCase();
          return tokens.some((tok) => hay.includes(tok));
        });
      }
      matchedMcp = strict;
    }

    const matchedPackMap = new Map<string, BuiltinCapabilityPack>();
    const builtinEntries = matchedBuiltin.map(({ pack, tool }) => {
      matchedPackMap.set(pack.packId, pack);
      return {
        name: tool.name,
        pack: pack.packId,
        signature: tool.compactSignature,
        readOnly: tool.readOnly,
        description: tool.description,
      };
    });
    const mcpEntries = matchedMcp.map((t) => ({
      name: t.qualifiedName,
      server: t.serverId,
      signature: `${t.qualifiedName}${formatCompactParamSignature(t.inputSchema)}`,
      readOnly: t.effectiveReadOnly,
      description: oneLiner(t.description, 90),
    }));

    const combined = [...builtinEntries, ...mcpEntries];
    const capabilityPacks = Array.from(matchedPackMap.values()).map((p) => ({
      packId: p.packId,
      title: p.title,
      summary: p.summary,
      guidelines: options.readOnlyOnly ? p.readOnlyGuidelines : p.guidelines,
    }));

    return {
      totalMatches: combined.length,
      tools: combined.slice(0, 30),
      ...(capabilityPacks.length > 0
        ? {
            capabilityPacks,
            schemaHint: '如需查看某个工具的完整参数 JSON Schema，请调用 get_tool_schema({names:[...]})',
          }
        : {}),
    };
  }

  /**
   * Validates a non-builtin tool call locally in ~1ms:
   * - Distinguishes cloud connectors mistakenly placed in ```gcb block!
   * - Suggests closest `local_mcp__*` tool names on typo/missing prefix
   * - Checks top-level `required` fields against cached JSON Schema and attaches `Expected inputSchema` on error!
   */
  preflightValidateMcpCall(
    toolName: string,
    args: Record<string, unknown>,
    options: { readOnlyOnly?: boolean } = {},
  ): { ok: true; tool: McpToolDescriptor } | { ok: false; code: 'TOOL_NOT_FOUND' | 'INVALID_ARGS' | 'PERMISSION_DENIED'; message: string; retryable: boolean } {
    const allTools = this.snapshot.tools;
    const allowedPool = this.getActiveTools(options);

    const exact = allowedPool.find((t) => t.qualifiedName === toolName);
    if (!exact) {
      // Check if it exists in allTools but was filtered out due to readOnlyOnly (Ask mode / explore subagent)
      const inFull = allTools.find((t) => t.qualifiedName === toolName);
      if (inFull && !inFull.enabled) {
        return {
          ok: false,
          code: 'PERMISSION_DENIED',
          message: `本地 MCP 工具 '${toolName}' 已在工作台中被停用`,
          retryable: false,
        };
      }
      if (inFull && options.readOnlyOnly && !inFull.effectiveReadOnly) {
        return {
          ok: false,
          code: 'PERMISSION_DENIED',
          message: `当前会话或子代理处于只读权限，禁止调用非只读本地 MCP 工具 '${toolName}'`,
          retryable: false,
        };
      }

      // Check if model accidentally put a Gemini Cloud Connector tool inside ```gcb!
      const lower = toolName.toLowerCase();
      const looksLikeCloud = CLOUD_CONNECTOR_KEYWORDS.some((kw) => lower.includes(kw));
      const suggestions = this.suggestSimilarTools(toolName, allowedPool);

      const hintParts: string[] = [`未知的本地工具 '${toolName}'。`];
      if (looksLikeCloud) {
        hintParts.push(
          `提示：若 '${toolName}' 是 Gemini 云端原生工具或 Customize → Connectors 连接器，请直接使用你的云端原生 Function Calling 调用它，切勿将其放入 GCB/1 的 \`\`\`gcb 代码块中！`,
        );
      }
      if (suggestions.length > 0) {
        hintParts.push(`你是否想调用以下本地 MCP 工具：${suggestions.join(', ')} ？`);
      } else if (allowedPool.length > 0) {
        hintParts.push(`可调用 tool_lookup({}) 查询当前已挂载的 local_mcp__* 工具列表。`);
      }
      return {
        ok: false,
        code: 'TOOL_NOT_FOUND',
        message: hintParts.join(' '),
        retryable: true,
      };
    }

    // Check top-level required arguments from cached JSON Schema (Fast-Fail + Schema-on-Error!)
    const schema = exact.inputSchema;
    const requiredList = Array.isArray(schema?.required)
      ? (schema.required as unknown[]).filter((k): k is string => typeof k === 'string')
      : [];
    const missing = requiredList.filter(
      (reqKey) => !(reqKey in args) || args[reqKey] === undefined,
    );
    if (missing.length > 0) {
      return {
        ok: false,
        code: 'INVALID_ARGS',
        message:
          `调用 '${toolName}' 缺少必填参数: ${missing.join(', ')}。\n` +
          `Expected input_schema for ${toolName}:\n` +
          JSON.stringify(compactInputSchema(schema), null, 2),
        retryable: true,
      };
    }

    return { ok: true, tool: exact };
  }

  /**
   * Appends `Expected input_schema` when a remote MCP server returns `-32602` / `INVALID_ARGS` / `isError: true` validation failure.
   */
  enrichErrorWithSchema(toolName: string, errorMessage: string): string {
    const tool = this.findTool(toolName);
    if (!tool) return errorMessage;
    if (errorMessage.includes('Expected input_schema')) return errorMessage;
    if (
      /-32602|invalid_args|invalid|requir|schema|argument|parameter|missing|must be|expected/i.test(
        errorMessage,
      )
    ) {
      return (
        `${errorMessage}\n` +
        `Expected input_schema for ${toolName}:\n` +
        JSON.stringify(compactInputSchema(tool.inputSchema), null, 2)
      );
    }
    return errorMessage;
  }

  private suggestSimilarTools(rawQuery: string, pool: McpToolDescriptor[]): string[] {
    const normalized = rawQuery
      .toLowerCase()
      .replace(/^mcp__/, '')
      .replace(/^local_mcp__/, '')
      .replace(/[.:/]+/g, '__');
    const STOP_TOKENS = new Set(['local', 'mcp', 'custom', 'server', 'tool']);
    const parts = normalized.split(/__|_|-/).filter((p) => p.length >= 2 && !STOP_TOKENS.has(p));

    const scored = pool
      .map((t) => {
        let score = 0;
        const qLow = t.qualifiedName.toLowerCase();
        const rLow = t.rawName.toLowerCase();
        if (rLow === normalized || qLow.endsWith(`__${normalized}`)) score += 10;
        for (const p of parts) {
          if (rLow.includes(p)) score += 3;
          else if (qLow.includes(p)) score += 1;
        }
        return { name: t.qualifiedName, score };
      })
      .filter((s) => s.score > 0)
      .sort((a, b) => b.score - a.score);

    return scored.slice(0, 4).map((s) => s.name);
  }
}
