import {
  AskEnvelopeSchema,
  CallsEnvelopeSchema,
  DoneEnvelopeSchema,
  ParsedAiEnvelope,
  ProtocolError,
  TOOL_NAMES,
  ToolArgsSchemas,
  ToolCallItem,
  ToolName,
} from './schemas';

export interface ExpectedTurnIdentity {
  session: string;
  request: string;
  round: number;
}

export type ParseTurnOutcome =
  | { kind: 'envelope'; envelope: ParsedAiEnvelope; rawJson: string }
  | { kind: 'plain_text'; text: string }
  | { kind: 'error'; error: ProtocolError };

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
        message: `Unsupported GCB protocol version '${String(record.v)}'; expected 1`,
        retryable: false,
      },
    };
  }

  if (
    record.session !== expected.session ||
    record.request !== expected.request ||
    record.round !== expected.round
  ) {
    return {
      kind: 'error',
      error: {
        code: 'SESSION_MISMATCH',
        message: `Turn identity mismatch (expected ${expected.session}/${expected.request}#${expected.round}, got ${String(record.session)}/${String(record.request)}#${String(record.round)})`,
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
            message: `Invalid 'calls' envelope: ${envRes.error.issues[0]?.message ?? 'schema error'}`,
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

        if (!(TOOL_NAMES as readonly string[]).includes(call.name)) {
          return {
            kind: 'error',
            error: {
              code: 'TOOL_NOT_FOUND',
              message: `Unknown tool '${call.name}'`,
              retryable: false,
            },
          };
        }
        const toolName = call.name as ToolName;
        const argsRes = ToolArgsSchemas[toolName].safeParse(call.args);
        if (!argsRes.success) {
          return {
            kind: 'error',
            error: {
              code: 'INVALID_ARGS',
              message: `Invalid arguments for '${toolName}': ${argsRes.error.issues[0]?.message ?? 'invalid args'}`,
              retryable: false,
            },
          };
        }
        validatedCalls.push({
          id: call.id,
          name: toolName,
          args: argsRes.data as Record<string, unknown>,
        });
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
            message: `Invalid 'done' envelope: ${doneRes.error.issues[0]?.message ?? 'schema error'}`,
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
            message: `Invalid 'ask' envelope: ${askRes.error.issues[0]?.message ?? 'schema error'}`,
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

function extractStandaloneGcbFences(markdown: string): { blocks: string[]; unclosed: boolean } {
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
