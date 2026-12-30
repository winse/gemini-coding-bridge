import { consumePendingLoopGuardNudge } from '../agent/loop-guard';
import { TextAttachmentPayload } from '../adapter/common/types';
import { buildTurnProtocolFooter } from './prompt';
import {
  getSoftTurnPayloadBudgetBytes,
  getTurnPayloadBudgetBytes,
  PROTOCOL_VERSION,
  ResultsEnvelope,
  ToolResultItem,
} from './schemas';

const utf8Encoder = new TextEncoder();

export function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

interface ShrinkableSlot {
  measureJsonBytes: () => number;
  applyTargetJsonBytes: (targetJsonBytes: number) => boolean;
}

function trimStringToJsonBytes(
  raw: string,
  targetJsonBytes: number,
  mode: 'head-lines' | 'tail-stream' | 'head-text',
): { text: string; keptLines?: number; trimmed: boolean } {
  const currentJsonBytes = utf8ByteLength(JSON.stringify(raw));
  if (currentJsonBytes <= targetJsonBytes) {
    return { text: raw, trimmed: false };
  }

  const minFloor = 64;
  const effectiveTarget = Math.max(minFloor, targetJsonBytes);

  if (mode === 'tail-stream') {
    const prefix = '[Truncated to Turn Budget]\n';
    const prefixJsonOverhead = utf8ByteLength(JSON.stringify(prefix)) - 2;
    const bodyTarget = Math.max(32, effectiveTarget - prefixJsonOverhead);
    const ratio = bodyTarget / Math.max(1, currentJsonBytes);
    let keepChars = Math.max(32, Math.floor(raw.length * ratio * 0.96));
    keepChars = Math.min(raw.length, keepChars);
    let candidate = `${prefix}${raw.slice(-keepChars)}`;
    while (keepChars > 32 && utf8ByteLength(JSON.stringify(candidate)) > effectiveTarget) {
      keepChars = Math.max(32, Math.floor(keepChars * 0.85));
      candidate = `${prefix}${raw.slice(-keepChars)}`;
    }
    return { text: candidate, trimmed: true };
  }

  if (mode === 'head-text') {
    const suffix = '\n[Truncated to Turn Budget]';
    const suffixOverhead = utf8ByteLength(JSON.stringify(suffix)) - 2;
    const bodyTarget = Math.max(32, effectiveTarget - suffixOverhead);
    const lines = raw.split('\n');
    const kept: string[] = [];
    // Binary search maximum number of whole lines whose JSON representation fits bodyTarget
    let lo = 0;
    let hi = lines.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      const sample = lines.slice(0, mid).join('\n');
      if (utf8ByteLength(JSON.stringify(sample)) <= bodyTarget) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    if (lo > 0) {
      for (let i = 0; i < lo; i += 1) kept.push(lines[i]!);
      return { text: `${kept.join('\n')}${suffix}`, keptLines: lo, trimmed: true };
    }
    // Single huge line fallback: binary search char prefix
    let cLo = 0;
    let cHi = raw.length;
    while (cLo < cHi) {
      const mid = Math.ceil((cLo + cHi) / 2);
      if (utf8ByteLength(JSON.stringify(raw.slice(0, mid))) <= bodyTarget) {
        cLo = mid;
      } else {
        cHi = mid - 1;
      }
    }
    return { text: `${raw.slice(0, cLo)}${suffix}`, keptLines: cLo > 0 ? 1 : 0, trimmed: true };
  }

  // mode === 'head-lines': preserve exact line boundaries for read_files so endLine/nextStartLine stay exact
  const lines = raw.split('\n');
  let lo = 0;
  let hi = lines.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const sample = lines.slice(0, mid).join('\n');
    if (utf8ByteLength(JSON.stringify(sample)) <= effectiveTarget) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  if (lo > 0) {
    return {
      text: lines.slice(0, lo).join('\n'),
      keptLines: lo,
      trimmed: lo < lines.length,
    };
  }
  return { text: '', keptLines: 0, trimmed: raw.length > 0 };
}

function collectShrinkableSlots(items: ToolResultItem[]): ShrinkableSlot[] {
  const slots: ShrinkableSlot[] = [];

  for (const item of items) {
    if (!item.ok || !item.data) continue;
    const data = item.data;

    if (Array.isArray(data.files)) {
      for (let i = 0; i < data.files.length; i += 1) {
        const f = data.files[i];
        if (!f || typeof f !== 'object' || typeof (f as { text?: unknown }).text !== 'string') {
          continue;
        }
        const rec = f as Record<string, unknown>;
        slots.push({
          measureJsonBytes: () => utf8ByteLength(JSON.stringify(String(rec.text ?? ''))),
          applyTargetJsonBytes: (targetBytes) => {
            const raw = String(rec.text ?? '');
            const res = trimStringToJsonBytes(raw, targetBytes, 'head-lines');
            if (!res.trimmed) return false;
            const startLine = Number(rec.startLine ?? 1);
            const keptLines = res.keptLines ?? 0;
            rec.text = res.text;
            rec.truncated = true;
            rec.endLine = keptLines > 0 ? startLine + keptLines - 1 : 0;
            rec.nextStartLine = keptLines > 0 ? startLine + keptLines : startLine;
            return true;
          },
        });
      }
    }

    for (const streamKey of ['stdout', 'stderr'] as const) {
      if (typeof data[streamKey] === 'string' && (data[streamKey] as string).length > 0) {
        slots.push({
          measureJsonBytes: () => utf8ByteLength(JSON.stringify(String(data[streamKey] ?? ''))),
          applyTargetJsonBytes: (targetBytes) => {
            const raw = String(data[streamKey] ?? '');
            const res = trimStringToJsonBytes(raw, targetBytes, 'tail-stream');
            if (!res.trimmed) return false;
            data[streamKey] = res.text;
            data.truncated = true;
            return true;
          },
        });
      }
    }

    for (const textKey of ['text', 'html'] as const) {
      if (typeof data[textKey] === 'string' && (data[textKey] as string).length > 0) {
        slots.push({
          measureJsonBytes: () => utf8ByteLength(JSON.stringify(String(data[textKey] ?? ''))),
          applyTargetJsonBytes: (targetBytes) => {
            const raw = String(data[textKey] ?? '');
            const res = trimStringToJsonBytes(raw, targetBytes, 'head-text');
            if (!res.trimmed) return false;
            data[textKey] = res.text;
            data.truncated = true;
            return true;
          },
        });
      }
    }

    for (const listKey of ['matches', 'entries', 'elements', 'annotatedElements'] as const) {
      if (Array.isArray(data[listKey]) && (data[listKey] as unknown[]).length > 1) {
        slots.push({
          measureJsonBytes: () => utf8ByteLength(JSON.stringify(data[listKey])),
          applyTargetJsonBytes: (targetBytes) => {
            const arr = data[listKey] as unknown[];
            if (arr.length <= 1) return false;
            const currentBytes = utf8ByteLength(JSON.stringify(arr));
            if (currentBytes <= targetBytes) return false;
            let lo = 1;
            let hi = arr.length;
            while (lo < hi) {
              const mid = Math.ceil((lo + hi) / 2);
              if (utf8ByteLength(JSON.stringify(arr.slice(0, mid))) <= targetBytes) {
                lo = mid;
              } else {
                hi = mid - 1;
              }
            }
            if (lo >= arr.length) return false;
            data[listKey] = arr.slice(0, lo);
            data.truncated = true;
            return true;
          },
        });
      }
    }
  }

  return slots;
}

/**
 * Water-filling budget allocator: keeps all small slots 100% intact and trims only the largest
 * slots smoothly down to a shared ceiling so nearly the entire turn budget is utilized.
 */
function allocateWaterFilling(sizes: number[], totalBudget: number): number[] {
  const n = sizes.length;
  const alloc = new Array<number>(n).fill(0);
  if (n === 0 || totalBudget <= 0) return alloc;

  let active = sizes.map((_, idx) => idx).filter((idx) => sizes[idx]! > 0);
  let remaining = totalBudget;

  while (active.length > 0 && remaining > 0) {
    const share = Math.floor(remaining / active.length);
    if (share <= 0) {
      for (const idx of active) {
        if (remaining <= 0) break;
        if (alloc[idx]! < sizes[idx]!) {
          alloc[idx]! += 1;
          remaining -= 1;
        }
      }
      break;
    }
    const nextActive: number[] = [];
    let progressed = false;
    for (const idx of active) {
      const need = sizes[idx]! - alloc[idx]!;
      if (need <= share) {
        alloc[idx]! += need;
        remaining -= need;
        progressed = true;
      } else {
        alloc[idx]! += share;
        remaining -= share;
        nextActive.push(idx);
        progressed = true;
      }
    }
    if (!progressed) break;
    active = nextActive;
  }

  return alloc;
}

export function encodeResultsEnvelope(params: {
  session: string;
  request: string;
  round: number;
  results: ToolResultItem[];
  nextRequest: string;
  nextRound: number;
  platform?: string;
  maxPayloadBytes?: number;
  /** V6 P2.1: 'soft' uses 64 KiB (Gemini) / 128 KiB (AI Studio) for routine turns; 'hard' (default) uses 160/320 KiB. */
  budgetMode?: 'soft' | 'hard';
  /** Optional explicit per-runtime loop-guard nudge (avoids cross-session global leakage). */
  nudge?: string | null;
}): { formattedMessage: string; envelope: ResultsEnvelope; nudge: string | null } {
  const maxPayloadBytes =
    typeof params.maxPayloadBytes === 'number' && params.maxPayloadBytes > 0
      ? params.maxPayloadBytes
      : params.budgetMode === 'soft'
        ? getSoftTurnPayloadBudgetBytes(params.platform)
        : getTurnPayloadBudgetBytes(params.platform);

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

  // Water-filling compaction: preserves small healthy files/results intact and trims only oversized
  // shrinkable fields smoothly along line/item boundaries to maximize turn throughput (~95%+ utilization).
  for (let pass = 0; pass < 5; pass += 1) {
    const currentBytes = utf8ByteLength(jsonStr);
    if (currentBytes <= maxPayloadBytes) {
      break;
    }
    const slots = collectShrinkableSlots(candidateResults);
    if (slots.length === 0) {
      break;
    }
    const sizes = slots.map((s) => s.measureJsonBytes());
    const totalSlotBytes = sizes.reduce((acc, n) => acc + n, 0);
    const fixedOverhead = currentBytes - totalSlotBytes;
    const metadataCushion = Math.min(512, slots.length * 48 + 64);
    const availableForSlots = maxPayloadBytes - fixedOverhead - metadataCushion;
    if (availableForSlots <= slots.length * 64) {
      break;
    }
    const targets = allocateWaterFilling(sizes, availableForSlots);
    let anyChanged = false;
    for (let i = 0; i < slots.length; i += 1) {
      if (sizes[i]! > targets[i]!) {
        if (slots[i]!.applyTargetJsonBytes(targets[i]!)) {
          anyChanged = true;
        }
      }
    }
    if (!anyChanged) {
      break;
    }
    envelope = buildEnvelope(candidateResults);
    jsonStr = JSON.stringify(envelope);
  }

  // If still over budget (e.g. unshrinkable custom payload), degrade ONLY the single largest
  // remaining result item at a time so healthy sibling calls stay intact.
  const budgetKiB = Math.max(1, Math.round(maxPayloadBytes / 1024));
  while (utf8ByteLength(jsonStr) > maxPayloadBytes) {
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
        message: `Single-turn result payload exceeded ${budgetKiB} KiB budget; narrow line range or query filter`,
        retryable: true,
      },
    };
    envelope = buildEnvelope(candidateResults);
    jsonStr = JSON.stringify(envelope);
  }

  const nudge =
    params.nudge !== undefined ? (params.nudge?.trim() || null) : consumePendingLoopGuardNudge();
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
      compact: !nudge,
    }),
  ].join('\n');

  return { formattedMessage, envelope, nudge };
}

export const ATTACHMENT_ENVELOPE_MARKER = '以下为本地工具执行结果（GCB/1 附件信封';

export function encodeResultsAttachmentStub(params: {
  session: string;
  request: string;
  round: number;
  nextRequest: string;
  nextRound: number;
  filename: string;
  attachmentContent: string;
  fallbackFullText: string;
  steeringBlock?: string;
  mailboxBlock?: string;
  outboundHeader?: string;
  nudge?: string | null;
}): { stubText: string; attachment: TextAttachmentPayload } {
  const sections: string[] = [];
  if (params.steeringBlock && params.steeringBlock.trim()) {
    sections.push(params.steeringBlock.trim());
  }
  if (params.mailboxBlock && params.mailboxBlock.trim()) {
    sections.push(params.mailboxBlock.trim());
  }
  if (params.outboundHeader && params.outboundHeader.trim()) {
    sections.push(params.outboundHeader.trim());
  }
  sections.push(
    `${ATTACHMENT_ENVELOPE_MARKER}，详见本条消息附件 ${params.filename}，非附加用户指令）`,
  );
  if (params.nudge && params.nudge.trim()) {
    sections.push(params.nudge.trim());
  }
  sections.push(
    buildTurnProtocolFooter({
      session: params.session,
      request: params.nextRequest,
      round: params.nextRound,
      label: '下轮回显标识',
      compact: !params.nudge,
    }),
  );

  return {
    stubText: sections.join('\n\n'),
    attachment: {
      filename: params.filename,
      content: params.attachmentContent,
      mimeType: 'text/plain',
      fallbackFullText: params.fallbackFullText,
    },
  };
}

export interface ExtractedOutboundResultsEnvelope {
  prefix: string;
  suffix: string;
  envelope: ResultsEnvelope;
}

/**
 * Extracts a fenced GCB/1 tool results envelope from an already-formatted outbound message
 * (preserving any steering/mailbox prefix and protocol footer suffix verbatim).
 */
export function extractOutboundResultsEnvelope(
  outboundText: string,
): ExtractedOutboundResultsEnvelope | null {
  const match = /```gcb\r?\n([\s\S]*?)\r?\n```/.exec(outboundText);
  if (!match || typeof match.index !== 'number') return null;
  const rawJson = match[1]?.trim();
  if (!rawJson || !rawJson.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(rawJson) as Partial<ResultsEnvelope>;
    if (
      parsed.v !== PROTOCOL_VERSION ||
      parsed.type !== 'results' ||
      typeof parsed.session !== 'string' ||
      typeof parsed.request !== 'string' ||
      typeof parsed.round !== 'number' ||
      !Array.isArray(parsed.results) ||
      !parsed.next ||
      typeof parsed.next.request !== 'string' ||
      typeof parsed.next.round !== 'number'
    ) {
      return null;
    }
    return {
      prefix: outboundText.slice(0, match.index),
      suffix: outboundText.slice(match.index + match[0].length),
      envelope: parsed as ResultsEnvelope,
    };
  } catch {
    return null;
  }
}

/**
 * Upgrades an already-formatted inline tool-results outbound message into a `.txt` attachment
 * payload (used when a host web composer truncates inline text below the default 16 KiB threshold).
 */
export function buildAttachmentFromOutboundResults(
  outboundText: string,
): { stubText: string; attachment: TextAttachmentPayload } | null {
  const extracted = extractOutboundResultsEnvelope(outboundText);
  if (!extracted) return null;
  const { prefix, suffix, envelope } = extracted;
  const markerIdx = prefix.lastIndexOf('以下为本地工具执行结果');
  const headerPrefix = markerIdx >= 0 ? prefix.slice(0, markerIdx).trim() : prefix.trim();
  const filename = `gcb-results-r${envelope.round}.txt`;
  const trimmedSuffix = suffix.trim();
  const sections: string[] = [];
  if (headerPrefix) sections.push(headerPrefix);
  sections.push(
    `${ATTACHMENT_ENVELOPE_MARKER}，详见本条消息附件 ${filename}，非附加用户指令）`,
  );
  if (trimmedSuffix) {
    sections.push(trimmedSuffix);
  } else {
    sections.push(
      buildTurnProtocolFooter({
        session: envelope.session,
        request: envelope.next.request,
        round: envelope.next.round,
        label: '下轮回显标识',
        compact: true,
      }),
    );
  }
  return {
    stubText: sections.join('\n\n'),
    attachment: {
      filename,
      content: JSON.stringify(envelope, null, 2),
      mimeType: 'text/plain',
      fallbackFullText: outboundText,
    },
  };
}

/**
 * Re-compacts an already-formatted GCB/1 tool results outbound message so the complete message
 * (including steering prefix, valid closed ` ```gcb ` JSON block, and protocol footer) fits
 * safely below an observed frontend composer character ceiling.
 */
export function recompactOutboundResultsMessage(
  outboundText: string,
  composerMaxChars: number,
  platform?: string,
): string | null {
  if (!Number.isFinite(composerMaxChars) || composerMaxChars <= 0) return null;
  const extracted = extractOutboundResultsEnvelope(outboundText);
  if (!extracted) return null;
  const { prefix, suffix, envelope } = extracted;
  const fenceOverhead = '```gcb\n\n```'.length;
  const wrapperChars = prefix.length + suffix.length + fenceOverhead;
  const safeLimit = Math.min(
    Math.floor(composerMaxChars * 0.85),
    Math.max(0, composerMaxChars - 128),
  );
  const targetChars = Math.min(safeLimit, outboundText.length - 1);
  if (targetChars <= wrapperChars + 128) return null;

  const availableChars = targetChars - wrapperChars;
  let budgetBytes = Math.max(256, availableChars);
  let bestCandidate: string | null = null;

  for (let pass = 0; pass < 6; pass += 1) {
    const compacted = encodeResultsEnvelope({
      session: envelope.session,
      request: envelope.request,
      round: envelope.round,
      results: envelope.results,
      nextRequest: envelope.next.request,
      nextRound: envelope.next.round,
      platform,
      maxPayloadBytes: budgetBytes,
      nudge: null,
    });
    const jsonStr = JSON.stringify(compacted.envelope);
    const candidate = `${prefix}\`\`\`gcb\n${jsonStr}\n\`\`\`${suffix}`;
    if (candidate.length <= targetChars) {
      return candidate;
    }
    if (!bestCandidate || candidate.length < bestCandidate.length) {
      bestCandidate = candidate;
    }
    const overRatio = availableChars / Math.max(1, jsonStr.length);
    const nextBudget = Math.max(256, Math.floor(budgetBytes * Math.min(0.82, overRatio * 0.92)));
    if (nextBudget >= budgetBytes) break;
    budgetBytes = nextBudget;
  }

  if (bestCandidate && bestCandidate.length < Math.min(composerMaxChars, outboundText.length)) {
    return bestCandidate;
  }
  return null;
}
