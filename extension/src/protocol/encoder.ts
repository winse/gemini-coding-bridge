import { consumePendingLoopGuardNudge } from '../agent/loop-guard';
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

  if (utf8ByteLength(jsonStr) > MAX_TURN_PAYLOAD_BYTES) {
    candidateResults = candidateResults.map((item) => compactSingleResult(item, 8192));
    envelope = buildEnvelope(candidateResults);
    jsonStr = JSON.stringify(envelope);
  }

  if (utf8ByteLength(jsonStr) > MAX_TURN_PAYLOAD_BYTES) {
    candidateResults = candidateResults.map((item) => ({
      id: item.id,
      ok: false,
      error: {
        code: 'OUTPUT_LIMIT',
        message:
          'Single-turn result payload exceeded 48 KiB budget; narrow line range or query filter',
        retryable: true,
      },
    }));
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
    `[下轮回显标识] v=${PROTOCOL_VERSION} | session="${params.session}" | request="${params.nextRequest}" | round=${params.nextRound}`,
    '请在同一条回复末尾立即输出唯一 1 个完整闭合的 ```gcb 代码块（calls / ask / done）并回显上述标识；切勿仅输出“接下来读取/修改…”等纯文本预告而不附带代码块。',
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
