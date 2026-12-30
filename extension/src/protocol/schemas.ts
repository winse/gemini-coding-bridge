import { z } from 'zod';
import { COMPILE_INCLUDE_FLOW_CODE } from '../platform/build-config';
import {
  getPlatformDescriptor,
  MAX_TURN_PAYLOAD_BYTES_DEFAULT,
  MAX_TURN_PAYLOAD_BYTES_LONG_CONTEXT,
  SOFT_TURN_PAYLOAD_BYTES_DEFAULT,
  SOFT_TURN_PAYLOAD_BYTES_LONG_CONTEXT,
  WebModelPlatform,
} from '../platform/registry';

export const PROTOCOL_VERSION = 1 as const;
export const MAX_CALLS_PER_ROUND = 8 as const;
export const MAX_READ_FILES_BATCH = 12 as const;
export const MAX_EDIT_FILES_BATCH = 16 as const;
export const MAX_TURN_PAYLOAD_BYTES = MAX_TURN_PAYLOAD_BYTES_DEFAULT;
export const MAX_TURN_PAYLOAD_BYTES_AISTUDIO = MAX_TURN_PAYLOAD_BYTES_LONG_CONTEXT;
export const SOFT_TURN_PAYLOAD_BYTES = SOFT_TURN_PAYLOAD_BYTES_DEFAULT;
export const SOFT_TURN_PAYLOAD_BYTES_AISTUDIO = SOFT_TURN_PAYLOAD_BYTES_LONG_CONTEXT;
export const MAX_RPC_FRAME_BYTES = 768 * 1024; // 768 KiB Native Messaging frame cap (< Chrome 1 MiB Host->Chrome limit)

export function getTurnPayloadBudgetBytes(platform?: WebModelPlatform): number {
  return platform
    ? getPlatformDescriptor(platform).capabilities.maxTurnPayloadBytes
    : MAX_TURN_PAYLOAD_BYTES_DEFAULT;
}

export function getSoftTurnPayloadBudgetBytes(platform?: WebModelPlatform): number {
  return platform
    ? getPlatformDescriptor(platform).capabilities.softTurnPayloadBytes
    : SOFT_TURN_PAYLOAD_BYTES_DEFAULT;
}

export const LOCAL_MCP_PREFIX = 'local_mcp__' as const;

export const ERROR_CODES = [
  'HOST_UNAVAILABLE',
  'VERSION_MISMATCH',
  'INVALID_PROTOCOL',
  'SESSION_MISMATCH',
  'INVALID_PATH',
  'SENSITIVE_FILE',
  'PERMISSION_DENIED',
  'APPROVAL_REQUIRED',
  'USER_REJECTED',
  'FILE_CHANGED',
  'PATCH_CONFLICT',
  'TOOL_NOT_FOUND',
  'INVALID_ARGS',
  'TIMEOUT',
  'OUTPUT_LIMIT',
  'UNKNOWN_OUTCOME',
  'PLATFORM_BLOCKED',
  'MCP_TOOL_ERROR',
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export const ErrorCodeSchema = z.enum(ERROR_CODES);

export const ProtocolErrorSchema = z
  .object({
    code: ErrorCodeSchema,
    message: z.string().min(1),
    retryable: z.boolean(),
    details: z.record(z.unknown()).optional(),
  })
  .strict();

export type ProtocolError = z.infer<typeof ProtocolErrorSchema>;

export const SUBAGENT_ROLES = ['explore', 'verifier', 'coder', 'reviewer'] as const;
export type SubagentRoleName = (typeof SUBAGENT_ROLES)[number];

export const TOOL_NAMES = [
  'project_info',
  'list_files',
  'search',
  'read_files',
  'edit_files',
  'write_file',
  'run_command',
  'start_job',
  'poll_job',
  'stop_job',
  'spawn_subagents',
  'wait_subagents',
  'followup_subagent',
  'stop_subagent',
  'tool_lookup',
  'get_tool_schema',
  'lesson_search',
  'lesson_record',
  ...(COMPILE_INCLUDE_FLOW_CODE
    ? ([
        'flow_inspect',
        'flow_init_project',
        'flow_batch_run',
        'flow_get_status',
        'flow_assemble_video',
        'browser_list_tabs',
        'browser_screenshot',
        'browser_read_page',
        'browser_act',
        'browser_eval',
      ] as const)
    : ([] as const)),
] as const;

export type FlowBuiltinToolName =
  | 'flow_inspect'
  | 'flow_init_project'
  | 'flow_batch_run'
  | 'flow_get_status'
  | 'flow_assemble_video';

export type BrowserBuiltinToolName =
  | 'browser_list_tabs'
  | 'browser_screenshot'
  | 'browser_read_page'
  | 'browser_act'
  | 'browser_eval';

export type BuiltinToolName =
  | Exclude<(typeof TOOL_NAMES)[number], never>
  | FlowBuiltinToolName
  | BrowserBuiltinToolName;
export type LocalMcpToolName = `local_mcp__${string}`;
export type ToolName = BuiltinToolName | LocalMcpToolName;

export function isBuiltinToolName(name: string): name is BuiltinToolName {
  return (TOOL_NAMES as readonly string[]).includes(name);
}

export function isLocalMcpToolName(name: string): name is LocalMcpToolName {
  return /^local_mcp__[a-z0-9_-]+__[a-zA-Z0-9_-]+$/.test(name);
}

export const META_TOOLS = new Set<string>(['tool_lookup', 'get_tool_schema']);

export const READ_ONLY_TOOLS = new Set<string>([
  'project_info',
  'list_files',
  'search',
  'read_files',
  'tool_lookup',
  'get_tool_schema',
  'lesson_search',
  ...(COMPILE_INCLUDE_FLOW_CODE
    ? ['flow_inspect', 'flow_get_status', 'browser_list_tabs', 'browser_screenshot', 'browser_read_page']
    : []),
]);

export const MUTATING_TOOLS = new Set<string>([
  'edit_files',
  'write_file',
  'run_command',
  'start_job',
  ...(COMPILE_INCLUDE_FLOW_CODE
    ? ['flow_init_project', 'flow_batch_run', 'flow_assemble_video', 'browser_act', 'browser_eval']
    : []),
]);

export const ORCHESTRATION_TOOLS = new Set<string>([
  'spawn_subagents',
  'wait_subagents',
  'followup_subagent',
  'stop_subagent',
]);

export const SubagentTaskSpecSchema = z
  .object({
    id: z
      .string()
      .min(1)
      .max(48)
      .regex(/^[a-zA-Z0-9_-]+$/)
      .optional(),
    role: z.enum(SUBAGENT_ROLES).optional(),
    title: z.string().min(1).max(120),
    prompt: z.string().min(1).max(8000),
    scopePaths: z.array(z.string().min(1)).max(16).optional(),
    isolation: z.enum(['shared', 'worktree']).optional(),
    folder: z.string().min(1).max(160).optional(),
  })
  .strict();

export type SubagentTaskSpec = z.infer<typeof SubagentTaskSpecSchema>;

export const InlineVerifySpecSchema = z
  .object({
    program: z.string().min(1),
    args: z.array(z.string()).optional(),
    cwd: z.string().min(1).optional(),
    timeoutMs: z.number().int().min(500).max(300_000).optional(),
    rollbackOnFail: z.boolean().optional(),
  })
  .strict();

export const ToolArgsSchemas = ({
  project_info: z
    .object({
      folder: z.string().min(1).max(160).optional(),
    })
    .strict(),
  list_files: z
    .object({
      folder: z.string().min(1).max(160).optional(),
      path: z.string().min(1).optional(),
      depth: z.number().int().min(1).max(12).optional(),
      limit: z.number().int().min(1).max(2000).optional(),
      cursor: z.string().optional(),
    })
    .strict(),
  search: z
    .object({
      folder: z.string().min(1).max(160).optional(),
      query: z.string().min(1).max(256).optional(),
      queries: z.array(z.string().min(1).max(256)).min(1).max(8).optional(),
      mode: z.enum(['literal', 'regex', 'name']).optional(),
      caseSensitive: z.boolean().optional(),
      path: z.string().min(1).optional(),
      glob: z.string().optional(),
      contextLines: z.number().int().min(0).max(10).optional(),
      limit: z.number().int().min(1).max(500).optional(),
      cursor: z.string().optional(),
    })
    .strict()
    .refine(
      (val) => Boolean(val.query || (val.queries && val.queries.length > 0)),
      { message: 'Provide either query or queries (1..=8)' },
    ),
  read_files: z
    .object({
      folder: z.string().min(1).max(160).optional(),
      files: z
        .array(
          z
            .object({
              path: z.string().min(1),
              startLine: z.number().int().min(1).optional(),
              endLine: z.number().int().min(1).optional(),
              outlineOnly: z.boolean().optional(),
            })
            .strict(),
        )
        .min(1)
        .max(MAX_READ_FILES_BATCH),
    })
    .strict(),
  edit_files: z
    .object({
      folder: z.string().min(1).max(160).optional(),
      edits: z
        .array(
          z
            .object({
              path: z.string().min(1),
              oldText: z.string().min(1).optional(),
              newText: z.string().optional(),
              expectedHash: z.string().min(1).optional(),
              replaceAll: z.boolean().optional(),
              occurrence: z.number().int().min(1).optional(),
              startLine: z.number().int().min(1).optional(),
              endLine: z.number().int().min(1).optional(),
              renameTo: z.string().min(1).optional(),
            })
            .strict()
            .refine(
              (e) =>
                Boolean(e.renameTo) ||
                (e.oldText !== undefined && e.newText !== undefined) ||
                (e.startLine !== undefined && e.newText !== undefined && Boolean(e.expectedHash)),
              {
                message:
                  'Each edit requires (oldText + newText), (startLine + newText + expectedHash), or renameTo',
              },
            ),
        )
        .min(1)
        .max(MAX_EDIT_FILES_BATCH),
      verify: InlineVerifySpecSchema.optional(),
    })
    .strict(),
  write_file: z
    .object({
      folder: z.string().min(1).max(160).optional(),
      path: z.string().min(1),
      content: z.string(),
      expectedHash: z.string().min(1).optional(),
      verify: InlineVerifySpecSchema.optional(),
    })
    .strict(),
  run_command: z
    .object({
      folder: z.string().min(1).max(160).optional(),
      program: z.string().min(1).optional(),
      args: z.array(z.string()).optional(),
      shell: z.enum(['powershell', 'cmd']).optional(),
      script: z.string().min(1).optional(),
      cwd: z.string().min(1).optional(),
      timeoutMs: z.number().int().min(0).optional(),
      waitMs: z.number().int().min(100).max(60_000).optional(),
      backgroundOnTimeout: z.boolean().optional(),
    })
    .strict()
    .refine(
      (val) => {
        const hasProgram = Boolean(val.program);
        const hasScript = Boolean(val.shell || val.script);
        return (hasProgram && !hasScript) || (!hasProgram && Boolean(val.shell && val.script));
      },
      { message: 'Provide either (program + optional args) OR (shell + script)' },
    ),
  start_job: z
    .object({
      folder: z.string().min(1).max(160).optional(),
      program: z.string().min(1).optional(),
      args: z.array(z.string()).optional(),
      shell: z.enum(['powershell', 'cmd']).optional(),
      script: z.string().min(1).optional(),
      cwd: z.string().min(1).optional(),
      timeoutMs: z.number().int().min(0).optional(),
    })
    .strict()
    .refine(
      (val) => {
        const hasProgram = Boolean(val.program);
        const hasScript = Boolean(val.shell || val.script);
        return (hasProgram && !hasScript) || (!hasProgram && Boolean(val.shell && val.script));
      },
      { message: 'Provide either (program + optional args) OR (shell + script)' },
    ),
  poll_job: z
    .object({
      jobId: z.string().min(1),
      cursor: z.number().int().min(0).optional(),
      stdoutCursor: z.number().int().min(0).optional(),
      stderrCursor: z.number().int().min(0).optional(),
      limitBytes: z.number().int().min(512).max(65_536).optional(),
      waitMs: z.number().int().min(0).max(10_000).optional(),
    })
    .strict(),
  stop_job: z
    .object({
      jobId: z.string().min(1),
    })
    .strict(),
  spawn_subagents: z
    .object({
      mode: z.enum(['parallel', 'chain']).optional(),
      wait: z.boolean().optional(),
      tasks: z.array(SubagentTaskSpecSchema).min(1).max(8),
    })
    .strict(),
  wait_subagents: z
    .object({
      ids: z.array(z.string().min(1).max(64)).max(8).optional(),
      timeoutMs: z.number().int().min(500).max(600_000).optional(),
    })
    .strict(),
  followup_subagent: z
    .object({
      id: z.string().min(1).max(64),
      prompt: z.string().min(1).max(8000),
      wait: z.boolean().optional(),
    })
    .strict(),
  stop_subagent: z
    .object({
      id: z.string().min(1).max(64),
    })
    .strict(),
  tool_lookup: z
    .object({
      query: z.string().max(128).optional(),
      server: z.string().max(64).optional(),
      pack: z.string().max(64).optional(),
    })
    .strict(),
  get_tool_schema: z
    .object({
      name: z.string().min(1).max(128).optional(),
      names: z.array(z.string().min(1).max(128)).min(1).max(8).optional(),
    })
    .strict()
    .refine((v) => Boolean(v.name || (v.names && v.names.length > 0)), {
      message: 'Provide name or names array',
    }),
  lesson_search: z
    .object({
      query: z.string().max(256).optional(),
      id: z.string().min(2).max(16).optional(),
      command: z.string().max(256).optional(),
      tags: z.array(z.string().min(1).max(48)).max(12).optional(),
      limit: z.number().int().min(1).max(20).optional(),
    })
    .strict(),
  lesson_record: z
    .object({
      id: z.string().min(2).max(16).optional(),
      title: z.string().min(1).max(200).optional(),
      slug: z.string().min(1).max(64).optional(),
      commands: z.array(z.string().min(1).max(160)).max(12).optional(),
      fingerprints: z.array(z.string().min(1).max(240)).max(16).optional(),
      rootCause: z.string().min(1).max(2000).optional(),
      rootCauseConfirmed: z.boolean().optional(),
      solution: z.string().min(1).max(4000).optional(),
      forbiddenAttempts: z.string().max(2000).optional(),
      verification: z.string().max(2000).optional(),
      tags: z.array(z.string().min(1).max(48)).max(12).optional(),
      sourceSession: z.string().max(128).optional(),
    })
    .strict()
    .refine(
      (v) =>
        Boolean(
          v.id ||
            (v.title &&
              v.solution &&
              Array.isArray(v.fingerprints) &&
              v.fingerprints.length > 0),
        ),
      {
        message:
          'lesson_record requires either an existing lesson id OR (title + solution + non-empty fingerprints)',
      },
    ),
  ...(COMPILE_INCLUDE_FLOW_CODE
    ? {
        flow_inspect: z
    .object({
      ensureTabOpen: z.boolean().optional(),
      autoDisableAgentMode: z.boolean().optional(),
    })
    .strict(),
  flow_init_project: z
    .object({
      folder: z.string().min(1).max(160).optional(),
      projectDirName: z.string().min(1).max(160).optional(),
      manifest: z.record(z.unknown()),
      overwriteManifest: z.boolean().optional(),
      autoAdvanceVideos: z.boolean().optional(),
    })
    .strict(),
  flow_batch_run: z
    .object({
      folder: z.string().min(1).max(160).optional(),
      projectDir: z.string().min(1).max(260).optional(),
      projectId: z.string().min(1).max(160).optional(),
      stage: z.enum(['images', 'videos']),
      shotIds: z.array(z.string().min(1).max(32)).min(1).max(64)
        .refine(ids => new Set(ids).size === ids.length, 'Duplicate shot IDs').optional(),
      budget: z.object({
        imageRequests: z.number().int().min(0).max(4294967295),
        candidatesPerShot: z.number().int().min(1).max(2),
        videoRequests: z.number().int().min(0).max(4294967295),
      }).strict().optional(),
      dryRun: z.boolean().optional(),
      force: z.boolean().optional(),
      autoAdvanceVideos: z.boolean().optional(),
    })
    .strict(),
  flow_get_status: z
    .object({
      folder: z.string().min(1).max(160).optional(),
      projectDir: z.string().min(1).max(260).optional(),
      projectId: z.string().min(1).max(160).optional(),
    })
    .strict(),
  flow_assemble_video: z
    .object({
      folder: z.string().min(1).max(160).optional(),
      projectDir: z.string().min(1).max(260).optional(),
      projectId: z.string().min(1).max(160).optional(),
      outputFilename: z.string().min(1).max(160).optional(),
      ttsVoice: z.string().min(1).max(120).optional(),
      bgmDuckDb: z.number().min(-40).max(0).optional(),
      crossfadeSec: z.number().min(0).max(3).optional(),
      dryRun: z.boolean().optional(),
      allowSilentTtsFallback: z.boolean().optional(),
    })
    .strict(),
  browser_list_tabs: z
    .object({
      urlContains: z.string().max(240).optional(),
      includeInternal: z.boolean().optional(),
    })
    .strict(),
  browser_screenshot: z
    .object({
      tabId: z.number().int().min(0).optional(),
      urlMatch: z.string().min(1).max(240).optional(),
      selector: z.string().min(1).max(400).optional(),
      fullPage: z.boolean().optional(),
      annotate: z.boolean().optional(),
      format: z.enum(['jpeg', 'png']).optional(),
      quality: z.number().int().min(20).max(100).optional(),
      maxWidth: z.number().int().min(320).max(1920).optional(),
      savePath: z.string().min(1).max(260).optional(),
      folder: z.string().min(1).max(160).optional(),
    })
    .strict(),
  browser_read_page: z
    .object({
      tabId: z.number().int().min(0).optional(),
      urlMatch: z.string().min(1).max(240).optional(),
      selector: z.string().min(1).max(400).optional(),
      includeText: z.boolean().optional(),
      includeInteractive: z.boolean().optional(),
      includeHtml: z.boolean().optional(),
      includeConsole: z.boolean().optional(),
      maxElements: z.number().int().min(1).max(200).optional(),
      maxTextChars: z.number().int().min(200).max(24_000).optional(),
    })
    .strict(),
  browser_act: z
    .object({
      action: z.enum([
        'click',
        'double_click',
        'hover',
        'type',
        'press_key',
        'scroll',
        'navigate',
        'reload',
        'focus_tab',
        'wait_for',
      ]),
      tabId: z.number().int().min(0).optional(),
      urlMatch: z.string().min(1).max(240).optional(),
      ref: z.number().int().min(1).max(500).optional(),
      selector: z.string().min(1).max(400).optional(),
      x: z.number().optional(),
      y: z.number().optional(),
      text: z.string().max(8000).optional(),
      clearFirst: z.boolean().optional(),
      key: z.string().min(1).max(64).optional(),
      modifiers: z.array(z.enum(['ctrl', 'alt', 'shift', 'meta'])).max(4).optional(),
      deltaX: z.number().optional(),
      deltaY: z.number().optional(),
      url: z.string().min(1).max(2048).optional(),
      openNewTab: z.boolean().optional(),
      waitMs: z.number().int().min(0).max(10_000).optional(),
      timeoutMs: z.number().int().min(500).max(30_000).optional(),
    })
    .strict(),
  browser_eval: z
    .object({
      expression: z.string().min(1).max(16_000),
      tabId: z.number().int().min(0).optional(),
      urlMatch: z.string().min(1).max(240).optional(),
      awaitPromise: z.boolean().optional(),
    })
    .strict(),
      }
    : {}),
}) as Record<BuiltinToolName, z.ZodTypeAny>;

export const RawToolCallSchema = z
  .object({
    id: z.string().min(1).max(64),
    name: z.string().min(1),
    args: z.record(z.unknown()),
  })
  .strict();

export type ToolCallItem = {
  id: string;
  name: ToolName;
  args: Record<string, unknown>;
};

const BaseHeaderSchema = z.object({
  v: z.literal(PROTOCOL_VERSION),
  session: z.string().min(1).max(128),
  request: z.string().min(1).max(128),
  round: z.number().int().min(1).max(1000),
});

export const CallsEnvelopeSchema = BaseHeaderSchema.extend({
  type: z.literal('calls'),
  calls: z.array(RawToolCallSchema).min(1).max(MAX_CALLS_PER_ROUND),
}).strict();

export const DoneEnvelopeSchema = BaseHeaderSchema.extend({
  type: z.literal('done'),
  summary: z.string().min(1),
  tests: z.enum(['passed', 'failed', 'not_run', 'unknown']).optional(),
}).strict();

export const AskEnvelopeSchema = BaseHeaderSchema.extend({
  type: z.literal('ask'),
  question: z.string().min(1),
  /** Optional choices for a human decision card. The first option is the recommended choice. */
  options: z.array(z.string().trim().min(1).max(240)).min(2).max(4).optional(),
}).strict();

export const ToolResultItemSchema = z
  .object({
    id: z.string().min(1),
    ok: z.boolean(),
    data: z.record(z.unknown()).optional(),
    error: ProtocolErrorSchema.optional(),
  })
  .strict();

export type ToolResultItem = z.infer<typeof ToolResultItemSchema>;

export const ResultsEnvelopeSchema = BaseHeaderSchema.extend({
  type: z.literal('results'),
  results: z.array(ToolResultItemSchema).min(1).max(MAX_CALLS_PER_ROUND),
  next: z
    .object({
      request: z.string().min(1),
      round: z.number().int().min(1),
    })
    .strict(),
}).strict();

export type ResultsEnvelope = z.infer<typeof ResultsEnvelopeSchema>;

export type ParsedAiEnvelope =
  | {
      type: 'calls';
      v: 1;
      session: string;
      request: string;
      round: number;
      calls: ToolCallItem[];
    }
  | z.infer<typeof DoneEnvelopeSchema>
  | z.infer<typeof AskEnvelopeSchema>;
