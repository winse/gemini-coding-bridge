import { z } from 'zod';
import {
  AskEnvelopeSchema,
  CallsEnvelopeSchema,
  DoneEnvelopeSchema,
  isBuiltinToolName,
  ParsedAiEnvelope,
  ProtocolError,
  ToolArgsSchemas,
  ToolCallItem,
  ToolName,
} from './schemas';

export function formatZodIssues(issues: readonly z.ZodIssue[], maxIssues = 3): string {
  if (!issues || issues.length === 0) return 'schema error';
  const rendered = issues.slice(0, maxIssues).map((issue) => {
    const pathStr = issue.path
      .map((seg, idx) => (typeof seg === 'number' ? `[${seg}]` : idx === 0 ? String(seg) : `.${String(seg)}`))
      .join('');
    return pathStr ? `${pathStr}: ${issue.message}` : issue.message;
  });
  return issues.length > maxIssues
    ? `${rendered.join('; ')} (+${issues.length - maxIssues} more)`
    : rendered.join('; ');
}

function formatIdentityToken(actual: unknown, expected: string | number): string {
  if (actual === undefined) return 'undefined';
  if (typeof actual !== typeof expected) {
    return `${JSON.stringify(actual)}(${typeof actual})`;
  }
  return typeof actual === 'string' && actual !== expected ? JSON.stringify(actual) : String(actual);
}

export interface ExpectedTurnIdentity {
  session: string;
  request: string;
  round: number;
}

export type ParseTurnOutcome =
  | { kind: 'envelope'; envelope: ParsedAiEnvelope; rawJson: string }
  | { kind: 'plain_text'; text: string }
  | { kind: 'error'; error: ProtocolError };

/**
 * Extracts and validates a unique standalone ```gcb fenced code block per SPEC 6.1.
 * - Ignores blockquoted historical blocks (lines starting with `>`)
 * - Rejects unclosed/truncated `gcb` fences
 * - Rejects messages containing multiple `gcb` fences
 * - Validates built-in & meta-tools against strict Zod schemas, while passing non-builtin tool names
 *   (such as `local_mcp__*` or mistyped tool names) into `AgentRuntime` so per-call Fast-Fail & Schema-on-Error
 *   self-healing can guide the model instead of halting the session!
 */
export function parseGcbMessage(
  rawAssistantText: string,
  expected: ExpectedTurnIdentity,
  domExtractedGcbBlocks?: string[],
): ParseTurnOutcome {
  let candidateBlocks: string[] = [];

  if (domExtractedGcbBlocks && domExtractedGcbBlocks.length > 0) {
    candidateBlocks = domExtractedGcbBlocks.map((b) => b.trim()).filter(Boolean);
  } else {
    const extracted = extractStandaloneGcbFences(rawAssistantText);
    if (extracted.unclosed) {
      return {
        kind: 'error',
        error: {
          code: 'INVALID_PROTOCOL',
          message: 'Detected unclosed or truncated ```gcb fenced block',
          retryable: false,
        },
      };
    }
    candidateBlocks = extracted.blocks;
  }

  if (candidateBlocks.length === 0) {
    return { kind: 'plain_text', text: rawAssistantText.trim() };
  }

  if (candidateBlocks.length > 1) {
    // Ignore echoed `type:"results"` tool-output envelopes when a real AI command block is also present.
    const nonResultsBlocks = candidateBlocks.filter((raw) => {
      try {
        const obj = JSON.parse(raw) as Record<string, unknown>;
        return !(obj && typeof obj === 'object' && !Array.isArray(obj) && obj.v === 1 && obj.type === 'results');
      } catch {
        return true;
      }
    });
    if (nonResultsBlocks.length > 0 && nonResultsBlocks.length < candidateBlocks.length) {
      candidateBlocks = nonResultsBlocks;
    }
  }

  if (candidateBlocks.length > 1) {
    return {
      kind: 'error',
      error: {
        code: 'INVALID_PROTOCOL',
        message: `Expected at most 1 standalone gcb block per turn, found ${candidateBlocks.length}`,
        retryable: false,
      },
    };
  }

  const rawJson = candidateBlocks[0]!;
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawJson);
  } catch (err) {
    return {
      kind: 'error',
      error: {
        code: 'INVALID_PROTOCOL',
        message: `Invalid JSON inside gcb block: ${err instanceof Error ? err.message : String(err)}`,
        retryable: false,
      },
    };
  }

  if (!parsedJson || typeof parsedJson !== 'object' || Array.isArray(parsedJson)) {
    return {
      kind: 'error',
      error: {
        code: 'INVALID_PROTOCOL',
        message: 'GCB payload must be a JSON object',
        retryable: false,
      },
    };
  }

  const record = parsedJson as Record<string, unknown>;
  if (record.v !== 1) {
    return {
      kind: 'error',
      error: {
        code: 'VERSION_MISMATCH',
        message: `Unsupported GCB protocol version ${formatIdentityToken(record.v, 1)}; expected 1`,
        retryable: false,
      },
    };
  }

  // Enforce session/request/round echo BEFORE validating tool execution
  if (
    record.session !== expected.session ||
    record.request !== expected.request ||
    record.round !== expected.round
  ) {
    const gotSession = formatIdentityToken(record.session, expected.session);
    const gotRequest = formatIdentityToken(record.request, expected.request);
    const gotRound = formatIdentityToken(record.round, expected.round);
    return {
      kind: 'error',
      error: {
        code: 'SESSION_MISMATCH',
        message: `Turn identity mismatch (expected ${expected.session}/${expected.request}#${expected.round}, got ${gotSession}/${gotRequest}#${gotRound})`,
        retryable: false,
      },
    };
  }

  switch (record.type) {
    case 'calls': {
      const envRes = CallsEnvelopeSchema.safeParse(record);
      if (!envRes.success) {
        return {
          kind: 'error',
          error: {
            code: 'INVALID_PROTOCOL',
            message: `Invalid 'calls' envelope: ${formatZodIssues(envRes.error.issues)}`,
            retryable: false,
          },
        };
      }

      const validatedCalls: ToolCallItem[] = [];
      const seenCallIds = new Set<string>();
      for (const call of envRes.data.calls) {
        if (seenCallIds.has(call.id)) {
          return {
            kind: 'error',
            error: {
              code: 'INVALID_PROTOCOL',
              message: `Duplicate call id '${call.id}' in same round`,
              retryable: false,
            },
          };
        }
        seenCallIds.add(call.id);

        if (isBuiltinToolName(call.name)) {
          const argsRes = ToolArgsSchemas[call.name].safeParse(call.args);
          if (!argsRes.success) {
            return {
              kind: 'error',
              error: {
                code: 'INVALID_ARGS',
                message: `Invalid arguments for '${call.name}': ${formatZodIssues(argsRes.error.issues)}`,
                retryable: false,
              },
            };
          }
          validatedCalls.push({
            id: call.id,
            name: call.name,
            args: argsRes.data as Record<string, unknown>,
          });
        } else {
          if (!call.name.startsWith('local_mcp__')) {
            return {
              kind: 'error',
              error: {
                code: 'TOOL_NOT_FOUND',
                message: `Unknown tool '${call.name}'`,
                retryable: false,
              },
            };
          }
          validatedCalls.push({
            id: call.id,
            name: call.name as ToolName,
            args: call.args,
          });
        }
      }

      return {
        kind: 'envelope',
        rawJson,
        envelope: {
          v: 1,
          type: 'calls',
          session: envRes.data.session,
          request: envRes.data.request,
          round: envRes.data.round,
          calls: validatedCalls,
        },
      };
    }

    case 'done': {
      const doneRes = DoneEnvelopeSchema.safeParse(record);
      if (!doneRes.success) {
        return {
          kind: 'error',
          error: {
            code: 'INVALID_PROTOCOL',
            message: `Invalid 'done' envelope: ${formatZodIssues(doneRes.error.issues)}`,
            retryable: false,
          },
        };
      }
      return { kind: 'envelope', rawJson, envelope: doneRes.data };
    }

    case 'ask': {
      const askRes = AskEnvelopeSchema.safeParse(record);
      if (!askRes.success) {
        return {
          kind: 'error',
          error: {
            code: 'INVALID_PROTOCOL',
            message: `Invalid 'ask' envelope: ${formatZodIssues(askRes.error.issues)}`,
            retryable: false,
          },
        };
      }
      return { kind: 'envelope', rawJson, envelope: askRes.data };
    }

    default:
      return {
        kind: 'error',
        error: {
          code: 'INVALID_PROTOCOL',
          message: `Unsupported GCB message type '${String(record.type)}'`,
          retryable: false,
        },
      };
  }
}

export function extractStandaloneGcbFences(markdown: string): { blocks: string[]; unclosed: boolean } {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const blocks: string[] = [];
  let inGcbFence = false;
  let inOtherFence = false;
  let currentLines: string[] = [];

  for (const line of lines) {
    if (!inGcbFence && !inOtherFence && /^\s*>/.test(line)) {
      continue;
    }

    const trimmed = line.trim();
    if (!inGcbFence && !inOtherFence) {
      if (/^```gcb\s*$/i.test(trimmed)) {
        inGcbFence = true;
        currentLines = [];
      } else if (/^```/.test(trimmed)) {
        inOtherFence = true;
      }
      continue;
    }

    if (inGcbFence) {
      if (/^```\s*$/.test(trimmed)) {
        blocks.push(currentLines.join('\n').trim());
        inGcbFence = false;
        currentLines = [];
      } else {
        currentLines.push(line);
      }
      continue;
    }

    if (inOtherFence && /^```\s*$/.test(trimmed)) {
      inOtherFence = false;
    }
  }

  return { blocks, unclosed: inGcbFence };
}
