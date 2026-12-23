export interface ClassifiedDomUserTurn {
  isInternalGcbEnvelope: boolean;
  extractedUserPrompt?: string;
  extractedSteeringTexts?: string[];
  hasGcbWrapper?: boolean;
}

const INTERNAL_ENVELOPE_MARKERS = [
  '以下为本地工具执行结果（GCB/1 附件信封',
  '以下为本地工具执行结果（GCB/1',
  '以下为本地工具执行结果(GCB/1',
  '以下为本地工具执行结果 (GCB/1',
  '[系统节奏提醒]',
  '[协议自愈提醒',
  '[格式提醒]',
  '上一条回复中的 GCB/1 协议块缺失或格式无效',
  '[后台异步作业/子代理完成事件通知]',
  '[后台等待已唤醒]',
  '[文件锁冲突处理确认]',
];

const STEERING_HEADERS = [
  '[用户在执行中补充的新指令，请优先遵循并继续处理]',
  '[用户在执行中补充的新指令，请优先遵循]',
  '[用户在执行中直接插队的新指令，请优先遵循]',
];

const LEADING_USER_SR_PREFIX_RE =
  /^(?:You\s+said|你说|你說)(?:[:：])?(?:[ \t]*\n+|[ \t]*(?=(?:以下为本地工具|\[(?:用户|主代理|系统节奏|协议自愈|格式提醒|后台|文件锁)|你是当前用户授权|（请结合上方)))/i;

const GCB_ROUND_IDENTITY_RE =
  /\[(?:本轮标识|下轮回显标识)\]\s*v=1\s*\|\s*session="[^"\n]+"(?:\s*\|\s*request="[^"\n]+")?(?:\s*\|\s*round=\d+)?(?:\s*\|\s*rerun=\d+)?/;

const GCB_TRAILER_AFTER_ID_RE =
  /^\s*(?:\|\s*(?:末尾输出|请在可见回复末尾输出)|请(?:继续|基于(?:最新指令|上述最新完成结果)[，,]?)?在(?:同一条)?(?:最终)?(?:可见)?回复末尾(?:立即)?输出|请继续使用\s*GCB\/1\s*的|请直接在本条(?:最终)?(?:可见)?回复末尾|请按标准\s*GCB\/1\s*协议输出|请将操作拆分为更小的单步调用|\[当前任务目标\]|\[最近进展\]|\[内置本地工具签名\]|\[输出格式示例\]|\[协议自愈提醒|\[协议提醒\]|\[格式提醒\]|说明：(?:请按纯文本在回复末尾输出|思考过程))/;

const GCB_PROTOCOL_SIGNAL_RE =
  /(?:\[(?:本轮标识|下轮回显标识)\]\s*v=1\s*\||请(?:继续|基于(?:最新指令|上述最新完成结果)[，,]?)?在(?:同一条)?(?:最终)?(?:可见)?回复末尾(?:立即)?输出|请继续使用\s*GCB\/1\s*的|请直接在本条(?:最终)?(?:可见)?回复末尾|请按标准\s*GCB\/1\s*协议输出|\[内置本地工具签名\]|\[输出格式示例\]|\[文件锁冲突处理确认\]|（请结合上方已有对话历史)/;

const EMBEDDED_INTERNAL_ENVELOPE_RE =
  /(?:\[协议自愈提醒|\[格式提醒\]|\[系统节奏提醒\]|\[后台异步作业\/子代理完成事件通知\]|\[后台等待已唤醒\]|上一条回复中的\s*GCB\/1\s*协议块缺失或格式无效)/;

function unwrapFollowupBlock(section: string): string {
  const firstClose = section.indexOf(']');
  const afterHeader = firstClose !== -1 ? section.slice(firstClose + 1) : section;
  const idIdx = afterHeader.search(/(?:\n|\s*)\[本轮标识\]\s*v=1\s*\|/);
  const tailIdx =
    idIdx !== -1
      ? idIdx
      : afterHeader.search(/(?:\n|\s*)请(?:继续)?在(?:同一条)?(?:最终)?(?:可见)?回复末尾(?:立即)?输出/);
  return (tailIdx !== -1 ? afterHeader.slice(0, tailIdx) : afterHeader).trim();
}

function unwrapSubagentFollowupBlock(section: string): string {
  const firstClose = section.indexOf(']');
  const afterHeader = firstClose !== -1 ? section.slice(firstClose + 1) : section;
  const idIdx = afterHeader.search(/(?:\n|\s*)\[本轮标识\]\s*v=1\s*\|/);
  const tailIdx =
    idIdx !== -1
      ? idIdx
      : afterHeader.search(
          /(?:\n|\s*)(?:请继续使用\s*GCB\/1\s*的|请(?:继续)?在(?:同一条)?(?:最终)?(?:可见)?回复末尾(?:立即)?输出)/,
        );
  return (tailIdx !== -1 ? afterHeader.slice(0, tailIdx) : afterHeader).trim();
}

function unwrapMidGenSteeringBlock(section: string): string[] {
  const firstClose = section.indexOf(']');
  const afterHeader = firstClose !== -1 ? section.slice(firstClose + 1) : section;
  const idIdx = afterHeader.search(/(?:\n|\s*)\[本轮标识\]\s*v=1\s*\|/);
  const tailIdx =
    idIdx !== -1
      ? idIdx
      : afterHeader.search(/(?:\n|\s*)请基于最新指令/);
  const content = (tailIdx !== -1 ? afterHeader.slice(0, tailIdx) : afterHeader).trim();
  return content
    .split('\n')
    .map((l) => l.replace(/^\s*[-*]\s+/, '').trim())
    .filter(Boolean);
}

function stripGcbMentionContextFromRawTurn(text: string): string {
  if (!text.includes('[GCB_MENTION_CONTEXT_START]')) {
    return text;
  }
  return text
    .replace(/\n*\[GCB_MENTION_CONTEXT_START\][\s\S]*?\[GCB_MENTION_CONTEXT_END\]\n*/g, '\n')
    .replace(/\n{3,}/g, '\n\n');
}

export function normalizeRawTurnText(raw: string): string {
  const base = raw
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\u00A0/g, ' ')
    .replace(/\r\n/g, '\n');
  return stripGcbMentionContextFromRawTurn(base).trim();
}

/**
 * Classifies a rendered user turn from Gemini / AI Studio / Plugin DOM:
 * - Filters out machine-generated GCB tool results, protocol reminders, and mailbox notifications.
 * - Extracts injected mid-run steering instructions if prepended to an internal envelope.
 * - Unwraps clean user task / follow-up text from GCB prompt templates.
 * - Keeps plain non-GCB user messages verbatim.
 */
export function classifyDomUserTurn(rawText: string): ClassifiedDomUserTurn {
  const text = normalizeRawTurnText(rawText);
  if (!text) {
    return { isInternalGcbEnvelope: true };
  }

  let body = text.replace(LEADING_USER_SR_PREFIX_RE, '').trim();
  const steeringTexts: string[] = [];

  const matchedSteerHeader = STEERING_HEADERS.find((hdr) => body.startsWith(hdr));
  if (matchedSteerHeader) {
    const rest = body.slice(matchedSteerHeader.length).replace(/^\s*\n?/, '');
    // Steering bullets end before the next internal marker (`[后台...]`, `以下为本地工具...`, or `[本轮标识]`)
    let splitIdx = -1;
    for (const marker of INTERNAL_ENVELOPE_MARKERS) {
      const idx = rest.indexOf(marker);
      if (idx !== -1 && (splitIdx === -1 || idx < splitIdx)) {
        splitIdx = idx;
      }
    }
    const idMarkerIdx = rest.search(/(?:\n|\s*)\[本轮标识\]\s*v=1\s*\|/);
    if (idMarkerIdx !== -1 && (splitIdx === -1 || idMarkerIdx < splitIdx)) {
      splitIdx = idMarkerIdx;
    }
    const steerSection = splitIdx === -1 ? rest : rest.slice(0, splitIdx);
    for (const line of steerSection.split('\n')) {
      const cleaned = line.replace(/^\s*[-*]\s+/, '').trim();
      if (cleaned) steeringTexts.push(cleaned);
    }
    body = splitIdx === -1 ? '' : rest.slice(splitIdx).trim();
    if (!body || /^\[本轮标识\]\s*v=1\s*\|/.test(body)) {
      return {
        isInternalGcbEnvelope: true,
        extractedSteeringTexts: steeringTexts.length > 0 ? steeringTexts : undefined,
        hasGcbWrapper: true,
      };
    }
  }

  // File-lock skip note prepended ahead of a real `[用户追问 · ...]` follow-up (`continueUserConversation`)
  if (body.startsWith('[文件锁冲突处理确认]')) {
    const lockFollowupIdx = body.indexOf('[用户追问 ·');
    if (lockFollowupIdx !== -1) {
      const extracted = unwrapFollowupBlock(body.slice(lockFollowupIdx));
      if (extracted) {
        return {
          isInternalGcbEnvelope: false,
          extractedUserPrompt: extracted,
          extractedSteeringTexts: steeringTexts.length > 0 ? steeringTexts : undefined,
          hasGcbWrapper: true,
        };
      }
    }
  }

  // Machine-generated tool results, drift reminders, protocol reminders, mailbox notifications
  if (INTERNAL_ENVELOPE_MARKERS.some((marker) => body.startsWith(marker))) {
    return {
      isInternalGcbEnvelope: true,
      extractedSteeringTexts: steeringTexts.length > 0 ? steeringTexts : undefined,
      hasGcbWrapper: true,
    };
  }

  // Follow-up user prompt wrapper (`continueUserConversation`)
  if (body.startsWith('[用户追问 ·')) {
    const extracted = unwrapFollowupBlock(body);
    if (!extracted) {
      return {
        isInternalGcbEnvelope: true,
        extractedSteeringTexts: steeringTexts.length > 0 ? steeringTexts : undefined,
        hasGcbWrapper: true,
      };
    }
    return {
      isInternalGcbEnvelope: false,
      extractedUserPrompt: extracted,
      extractedSteeringTexts: steeringTexts.length > 0 ? steeringTexts : undefined,
      hasGcbWrapper: true,
    };
  }

  // Immediate mid-generation steering wrapper (`steerImmediately`)
  if (body.startsWith('[用户在生成中直接插队纠偏 ·') || body.startsWith('[用户在生成中补充提示 ·')) {
    const steerItems = unwrapMidGenSteeringBlock(body);
    const mergedSteers = [...steeringTexts, ...steerItems];
    return {
      isInternalGcbEnvelope: true,
      extractedSteeringTexts: mergedSteers.length > 0 ? mergedSteers : undefined,
      hasGcbWrapper: true,
    };
  }

  // Subagent follow-up prompt wrapper (`continueWithFollowup`)
  if (body.startsWith('[主代理追加指令 ·')) {
    const extracted = unwrapSubagentFollowupBlock(body);
    if (!extracted) {
      return {
        isInternalGcbEnvelope: true,
        extractedSteeringTexts: steeringTexts.length > 0 ? steeringTexts : undefined,
        hasGcbWrapper: true,
      };
    }
    return {
      isInternalGcbEnvelope: false,
      extractedUserPrompt: extracted,
      extractedSteeringTexts: steeringTexts.length > 0 ? steeringTexts : undefined,
      hasGcbWrapper: true,
    };
  }

  // Initial task prompt wrapper (`buildInitialTaskPrompt` / `buildSubagentTaskPrompt`)
  const looksLikeSystemPrompt =
    body.includes('你是当前用户授权本地项目「') ||
    (body.includes('[本轮标识] v=1 | session=') && body.includes('[内置本地工具签名]')) ||
    (body.includes('[本轮标识] v=1 | session=') && body.includes('[当前任务需求]'));
  if (looksLikeSystemPrompt) {
    const reqIdx = body.lastIndexOf('[用户需求]');
    if (reqIdx !== -1) {
      const extracted = body.slice(reqIdx + '[用户需求]'.length).trim();
      if (extracted) {
        return {
          isInternalGcbEnvelope: false,
          extractedUserPrompt: extracted,
          hasGcbWrapper: true,
        };
      }
    }
    const subIdx = body.lastIndexOf('[当前任务需求]');
    if (subIdx !== -1) {
      const extracted = body.slice(subIdx + '[当前任务需求]'.length).trim();
      if (extracted) {
        return {
          isInternalGcbEnvelope: false,
          extractedUserPrompt: extracted,
          hasGcbWrapper: true,
        };
      }
    }
  }

  // Also guard against internal results envelope with stray leading whitespace/prefix
  if (
    /以下(?:为|是)本地工具的?执行结果\s*[（(](?:GCB\/1|仅以系统提供)/.test(body) &&
    (/"type"\s*:\s*"results"/.test(body) || /\[下轮回显标识\]\s*v=1\s*\|/.test(body))
  ) {
    return {
      isInternalGcbEnvelope: true,
      extractedSteeringTexts: steeringTexts.length > 0 ? steeringTexts : undefined,
      hasGcbWrapper: true,
    };
  }

  // Corrupted / duplicated GCB follow-up wrapper where a leading fragment (e.g. from partial Quill replacement)
  // appears before the intact `[用户追问 · ...]` / `[主代理追加指令 · ...]` / mid-gen steering wrapper.
  const embeddedFollowupIdx = body.indexOf('[用户追问 ·');
  if (embeddedFollowupIdx > 0) {
    const prefix = body.slice(0, embeddedFollowupIdx);
    const suffix = body.slice(embeddedFollowupIdx);
    if (GCB_PROTOCOL_SIGNAL_RE.test(prefix) && GCB_PROTOCOL_SIGNAL_RE.test(suffix)) {
      const extracted = unwrapFollowupBlock(suffix);
      if (!extracted) {
        return {
          isInternalGcbEnvelope: true,
          extractedSteeringTexts: steeringTexts.length > 0 ? steeringTexts : undefined,
          hasGcbWrapper: true,
        };
      }
      return {
        isInternalGcbEnvelope: false,
        extractedUserPrompt: extracted,
        extractedSteeringTexts: steeringTexts.length > 0 ? steeringTexts : undefined,
        hasGcbWrapper: true,
      };
    }
  }

  const embeddedSubagentIdx = body.indexOf('[主代理追加指令 ·');
  if (embeddedSubagentIdx > 0) {
    const prefix = body.slice(0, embeddedSubagentIdx);
    const suffix = body.slice(embeddedSubagentIdx);
    if (GCB_PROTOCOL_SIGNAL_RE.test(prefix) && GCB_PROTOCOL_SIGNAL_RE.test(suffix)) {
      const extracted = unwrapSubagentFollowupBlock(suffix);
      if (!extracted) {
        return {
          isInternalGcbEnvelope: true,
          extractedSteeringTexts: steeringTexts.length > 0 ? steeringTexts : undefined,
          hasGcbWrapper: true,
        };
      }
      return {
        isInternalGcbEnvelope: false,
        extractedUserPrompt: extracted,
        extractedSteeringTexts: steeringTexts.length > 0 ? steeringTexts : undefined,
        hasGcbWrapper: true,
      };
    }
  }

  const embeddedSteerIdx = Math.max(
    body.indexOf('[用户在生成中直接插队纠偏 ·'),
    body.indexOf('[用户在生成中补充提示 ·'),
  );
  if (embeddedSteerIdx > 0) {
    const prefix = body.slice(0, embeddedSteerIdx);
    const suffix = body.slice(embeddedSteerIdx);
    if (GCB_PROTOCOL_SIGNAL_RE.test(prefix) && GCB_PROTOCOL_SIGNAL_RE.test(suffix)) {
      const steerItems = unwrapMidGenSteeringBlock(suffix);
      const mergedSteers = [...steeringTexts, ...steerItems];
      return {
        isInternalGcbEnvelope: true,
        extractedSteeringTexts: mergedSteers.length > 0 ? mergedSteers : undefined,
        hasGcbWrapper: true,
      };
    }
  }

  // Embedded internal protocol/drift/mailbox envelopes with stray prefix or duplicated fragment
  const embeddedInternalMatch = EMBEDDED_INTERNAL_ENVELOPE_RE.exec(body);
  if (
    embeddedInternalMatch &&
    (GCB_ROUND_IDENTITY_RE.test(body) ||
      body.includes('[内置本地工具签名]') ||
      body.includes('[输出格式示例]'))
  ) {
    const prefix = body.slice(0, embeddedInternalMatch.index).trim();
    if (!prefix || GCB_PROTOCOL_SIGNAL_RE.test(prefix)) {
      return {
        isInternalGcbEnvelope: true,
        extractedSteeringTexts: steeringTexts.length > 0 ? steeringTexts : undefined,
        hasGcbWrapper: true,
      };
    }
  }

  // Missing-header follow-up turn: `<userPrompt>[本轮标识] v=1 | session="..." ... <GCB trailer>`
  const idMatch = GCB_ROUND_IDENTITY_RE.exec(body);
  if (idMatch) {
    const afterId = body.slice(idMatch.index + idMatch[0].length);
    if (GCB_TRAILER_AFTER_ID_RE.test(afterId)) {
      const beforeId = body.slice(0, idMatch.index).trim();
      if (!beforeId || INTERNAL_ENVELOPE_MARKERS.some((marker) => beforeId.startsWith(marker))) {
        return {
          isInternalGcbEnvelope: true,
          extractedSteeringTexts: steeringTexts.length > 0 ? steeringTexts : undefined,
          hasGcbWrapper: true,
        };
      }
      return {
        isInternalGcbEnvelope: false,
        extractedUserPrompt: beforeId,
        extractedSteeringTexts: steeringTexts.length > 0 ? steeringTexts : undefined,
        hasGcbWrapper: true,
      };
    }
  }

  return {
    isInternalGcbEnvelope: false,
    extractedUserPrompt: body,
    extractedSteeringTexts: steeringTexts.length > 0 ? steeringTexts : undefined,
    hasGcbWrapper: false,
  };
}
