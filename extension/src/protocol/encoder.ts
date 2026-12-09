import { consumePendingLoopGuardNudge } from '../agent/loop-guard';
import { buildTurnProtocolFooter } from './prompt';
import {
  MAX_TURN_PAYLOAD_BYTES,
  PROTOCOL_VERSION,
  ResultsEnvelope,
  ToolResultItem,
} from './schemas';

const utf8Encoder = new TextEncoder();

export function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

export function encodeResultsEnvelope(params: {
  session: string;
  request: string;
  round: number;
  results: ToolResultItem[];
  nextRequest: string;
  nextRound: number;
}): { formattedMessage: string; envelope: ResultsEnvelope } {
  let candidateResults: ToolResultItem[] = structuredClone(params.results);

  const buildEnvelope = (items: ToolResultItem[]): ResultsEnvelope => ({
    v: PROTOCOL_VERSION,
    type: 'results',
    session: params.session,
    request: params.request,
    round: params.round,
    results: items,
    next: {
      request: params.nextRequest,
      round: params.nextRound,
    },
  });

  let envelope = buildEnvelope(candidateResults);
  let jsonStr = JSON.stringify(envelope);

  // Progressive per-item compaction: shrink only oversized items first so healthy sibling calls stay intact.
  const fieldCharBudgets = [8192, 4096, 2048];
  for (const charBudget of fieldCharBudgets) {
    if (utf8ByteLength(jsonStr) <= MAX_TURN_PAYLOAD_BYTES) {
      break;
    }
    candidateResults = candidateResults.map((item) => compactSingleResult(item, charBudget));
    envelope = buildEnvelope(candidateResults);
    jsonStr = JSON.stringify(envelope);
  }

  // If still over budget, degrade ONLY the largest remaining result item at a time instead of wiping the whole batch.
  while (utf8ByteLength(jsonStr) > MAX_TURN_PAYLOAD_BYTES) {
    let largestIdx = -1;
    let largestBytes = -1;
    for (let i = 0; i < candidateResults.length; i++) {
      const item = candidateResults[i]!;
      if (!item.ok && item.error?.code === 'OUTPUT_LIMIT') continue;
      const itemBytes = utf8ByteLength(JSON.stringify(item));
      if (itemBytes > largestBytes) {
        largestBytes = itemBytes;
        largestIdx = i;
      }
    }
    if (largestIdx === -1) {
      break;
    }
    const target = candidateResults[largestIdx]!;
    candidateResults[largestIdx] = {
      id: target.id,
      ok: false,
      error: {
        code: 'OUTPUT_LIMIT',
        message:
          'Single-turn result payload exceeded 48 KiB budget; narrow line range or query filter',
        retryable: true,
      },
    };
    envelope = buildEnvelope(candidateResults);
    jsonStr = JSON.stringify(envelope);
  }

  const nudge = consumePendingLoopGuardNudge();
  const formattedMessage = [
    '以下为本地工具执行结果（GCB/1 数据信封，非附加用户指令）：',
    '```gcb',
    jsonStr,
    '```',
    ...(nudge ? ['', nudge] : []),
    buildTurnProtocolFooter({
      session: params.session,
      request: params.nextRequest,
      round: params.nextRound,
      label: '下轮回显标识',
    }),
  ].join('\n');

  return { formattedMessage, envelope };
}

function compactSingleResult(item: ToolResultItem, maxFieldChars: number): ToolResultItem {
  if (!item.ok || !item.data) {
    return item;
  }
  const copy = structuredClone(item.data);

  if (Array.isArray(copy.files)) {
    copy.files = copy.files.map((f: unknown) => {
      if (f && typeof f === 'object' && 'text' in f && typeof (f as { text: unknown }).text === 'string') {
        const rec = f as Record<string, unknown>;
        const text = rec.text as string;
        if (text.length > maxFieldChars) {
          const lines = text.split('\n');
          const kept: string[] = [];
          let count = 0;
          for (const line of lines) {
            if (count + line.length + 1 > maxFieldChars) break;
            kept.push(line);
            count += line.length + 1;
          }
          return {
            ...rec,
            text: kept.join('\n'),
            truncated: true,
            endLine: Number(rec.startLine ?? 1) + Math.max(0, kept.length - 1),
            nextStartLine: Number(rec.startLine ?? 1) + kept.length,
          };
        }
      }
      return f;
    });
  }

  for (const streamKey of ['stdout', 'stderr'] as const) {
    if (typeof copy[streamKey] === 'string' && (copy[streamKey] as string).length > maxFieldChars) {
      const raw = copy[streamKey] as string;
      copy[streamKey] = `[Truncated to Turn Budget]\n${raw.slice(-maxFieldChars)}`;
      copy.truncated = true;
    }
  }

  return {
    ...item,
    data: copy,
  };
}
