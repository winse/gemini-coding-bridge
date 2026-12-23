import { ModelPickerOptionInfo } from '../../runtime-messages';
import { PersistedModelSelection } from '../../storage/preferences';
import { escapeRegExp } from './model-picker-shared';

export const KNOWN_THINKING_LEVEL_LABELS = new Set([
  'off',
  'minimal',
  'light',
  'low',
  'medium',
  'high',
  'xhigh',
  'extra high',
  'max',
  'maximum',
  '关闭',
  '极低',
  '轻度',
  '低',
  '中',
  '高',
  '极高',
  '超高',
  '最高',
]);

export const CJK_THINKING_LEVEL_LABELS = new Set([
  '关闭',
  '极低',
  '轻度',
  '低',
  '中',
  '高',
  '极高',
  '超高',
  '最高',
]);

export interface ModelDisplayLabelParts {
  modelName: string;
  thinkingLevel: string | null;
}

const VERSIONED_MODEL_DESC_RE =
  /^(?:Gemini\s+)?\d+(?:\.\d+)*\s+([A-Z][A-Za-z0-9._-]*(?:\s+[A-Z][A-Za-z0-9._-]*)?)$/;

const AUTO_MODEL_LABEL_RE = /^(?:auto|自动)$/i;

const MODEL_DESC_BADGE_SEGMENT_RE =
  /^(?:new|beta|alpha|preview|experimental|updated|latest|recommended|default|legacy|deprecated|limited|coming\s+soon|新|全新|最新|测试|测试版|预览|预览版|实验|实验性|实验版|推荐|默认|限时|升级)$/i;

const LEADING_MODEL_DESC_BADGE_RE =
  /^(?:(?:new|beta|alpha|preview|experimental|updated|latest)|(?:新|全新|最新|测试版|预览版|实验版))\s+/i;

const STANDALONE_MODEL_NAME_DESC_RE =
  /^(?:Gemini\s+)?([A-Z][A-Za-z0-9._-]*(?:\s+[A-Z0-9][A-Za-z0-9._-]*)?)$/;

const NON_MODEL_SINGLE_WORD_DESCS = new Set([
  'new',
  'beta',
  'alpha',
  'preview',
  'experimental',
  'updated',
  'latest',
  'recommended',
  'default',
  'legacy',
  'deprecated',
  'popular',
  'featured',
  'standard',
  'basic',
  'advanced',
  'classic',
  'fast',
  'quick',
  'instant',
  'smart',
  'auto',
  'free',
  'plus',
  'team',
  'enterprise',
  'reasoning',
  'thinking',
  'flagship',
  'balanced',
  'thorough',
  'efficient',
  'extra',
  'light',
  'low',
  'medium',
  'high',
  'max',
  'maximum',
  'off',
  'minimal',
  'unlimited',
  'limited',
  'upgrade',
]);

const CONCRETE_MODEL_LABEL_RE =
  /(?:\d|\b(?:gpt|gemini|claude|llama|mistral|deepseek|qwen|sonnet|opus|haiku|helium|hydrogen|neon|carbon|flash|nano|ultra)\b|^o\d)/i;

export function isAutoModelLabel(label: string | null | undefined): boolean {
  return AUTO_MODEL_LABEL_RE.test((label ?? '').replace(/\s+/g, ' ').trim());
}

function stripModelDescBadges(rawDesc: string): string {
  const segments = rawDesc
    .split(/\s*[·•|]\s*/)
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter((s) => s.length > 0 && !MODEL_DESC_BADGE_SEGMENT_RE.test(s));
  if (segments.length !== 1) return segments.join(' · ');
  return segments[0]!.replace(LEADING_MODEL_DESC_BADGE_RE, '').trim();
}

export function extractModelShortNameFromOption(
  opt: Pick<ModelPickerOptionInfo, 'label' | 'description'>,
): string {
  const label = (opt.label ?? '').replace(/\s+/g, ' ').trim();
  const desc = (opt.description ?? '').replace(/\s+/g, ' ').trim();
  if (!desc || !label) return label;
  if (isAutoModelLabel(label) || KNOWN_THINKING_LEVEL_LABELS.has(label.toLowerCase())) {
    return label;
  }

  const acceptCandidate = (candidate: string): string | null => {
    const clean = candidate.replace(/\s+/g, ' ').trim();
    if (!clean) return null;
    const labelContainsCandidate = new RegExp(
      `(?:^|[\\s·•\\-/|()])${escapeRegExp(clean)}(?:$|[\\s·•\\-/|()])`,
      'i',
    ).test(label);
    return labelContainsCandidate ? null : clean;
  };

  const cleanedDesc = stripModelDescBadges(desc);
  if (!cleanedDesc) return label;

  const versionedMatch = cleanedDesc.match(VERSIONED_MODEL_DESC_RE);
  if (versionedMatch?.[1]) {
    const accepted = acceptCandidate(versionedMatch[1]);
    return accepted ?? label;
  }

  if (!CONCRETE_MODEL_LABEL_RE.test(label)) {
    const standaloneMatch = cleanedDesc.match(STANDALONE_MODEL_NAME_DESC_RE);
    if (standaloneMatch?.[1]) {
      const candidate = standaloneMatch[1].trim();
      const tokens = candidate.split(/\s+/);
      const isGenericQualifier =
        tokens.length === 1
          ? NON_MODEL_SINGLE_WORD_DESCS.has(tokens[0]!.toLowerCase())
          : tokens.every((t) => NON_MODEL_SINGLE_WORD_DESCS.has(t.toLowerCase()));
      if (!isGenericQualifier) {
        const accepted = acceptCandidate(candidate);
        if (accepted) return accepted;
      }
    }
  }

  return label;
}

export function formatModelDisplayLabel(parts: ModelDisplayLabelParts): string {
  const name = parts.modelName.replace(/\s+/g, ' ').trim();
  const level = (parts.thinkingLevel ?? '').replace(/\s+/g, ' ').trim();
  if (!name) return level;
  if (!level) return name;
  return `${name} ${level}`;
}

export function resolveModelDisplayLabel(
  rawLabel: string | null | undefined,
  options: readonly ModelPickerOptionInfo[] = [],
  hintSubmenuLabel?: string | null,
): ModelDisplayLabelParts {
  const parts = splitModelDisplayLabel(rawLabel, options, hintSubmenuLabel);
  const rawTrimmed = (rawLabel ?? '').replace(/\s+/g, ' ').trim();
  const baseLower = parts.modelName.toLowerCase();
  const rawLower = rawTrimmed.toLowerCase();
  if (!baseLower && !rawLower) {
    return parts;
  }
  const matchedPrimary = options.find((o) => {
    if (o.submenuParent) return false;
    const optLabel = o.label.replace(/\s+/g, ' ').trim().toLowerCase();
    const optDesc = (o.description ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
    const optShort = extractModelShortNameFromOption(o).replace(/\s+/g, ' ').trim().toLowerCase();
    return (
      (baseLower &&
        (optLabel === baseLower ||
          (optDesc && optDesc === baseLower) ||
          (optShort && optShort === baseLower))) ||
      (rawLower &&
        (optLabel === rawLower ||
          (optDesc && optDesc === rawLower) ||
          (optShort && optShort === rawLower)))
    );
  });
  if (!matchedPrimary) {
    return parts;
  }
  const shortName = extractModelShortNameFromOption(matchedPrimary);
  const isTaskMenuTitle =
    Boolean(shortName) &&
    shortName.toLowerCase() !== matchedPrimary.label.replace(/\s+/g, ' ').trim().toLowerCase() &&
    (baseLower === matchedPrimary.label.replace(/\s+/g, ' ').trim().toLowerCase() ||
      rawLower === matchedPrimary.label.replace(/\s+/g, ' ').trim().toLowerCase());
  const cleanHint = (hintSubmenuLabel ?? '').replace(/\s+/g, ' ').trim() || null;
  const resolvedLevel = isAutoModelLabel(shortName)
    ? null
    : (parts.thinkingLevel ?? (isTaskMenuTitle ? cleanHint : null));
  return {
    modelName: shortName || parts.modelName,
    thinkingLevel: resolvedLevel,
  };
}

export function splitModelDisplayLabel(
  rawLabel: string | null | undefined,
  options: readonly ModelPickerOptionInfo[] = [],
  hintSubmenuLabel?: string | null,
): ModelDisplayLabelParts {
  const trimmed = (rawLabel ?? '').replace(/\s+/g, ' ').trim();
  if (!trimmed) {
    return { modelName: '', thinkingLevel: null };
  }

  const candidateMap = new Map<string, string>();
  const addCandidate = (token: string | null | undefined) => {
    const clean = (token ?? '').replace(/\s+/g, ' ').trim();
    if (!clean) return;
    const key = clean.toLowerCase();
    if (!candidateMap.has(key)) {
      candidateMap.set(key, clean);
    }
  };
  for (const opt of options) {
    if (opt.submenuParent) {
      addCandidate(opt.label);
    }
  }
  addCandidate(hintSubmenuLabel);
  for (const known of KNOWN_THINKING_LEVEL_LABELS) {
    addCandidate(known);
  }

  const candidates = Array.from(candidateMap.values()).sort((a, b) => b.length - a.length);

  for (const cand of candidates) {
    const escaped = escapeRegExp(cand);
    const isCjk = /[\u4e00-\u9fff]/.test(cand);
    if (isCjk) {
      const spacedMatch = trimmed.match(
        new RegExp(`^(.+?)\\s*(?:[·•\\-–—/|]\\s*|\\s+)(${escaped})$`),
      );
      if (spacedMatch?.[1] && spacedMatch[2]) {
        const base = spacedMatch[1].trim();
        if (base) return { modelName: base, thinkingLevel: spacedMatch[2] };
      }
      const compactRe =
        cand.length >= 2
          ? new RegExp(`^(.+?)(${escaped})$`)
          : new RegExp(`^(.*[A-Za-z0-9)])(${escaped})$`);
      const compactMatch = trimmed.match(compactRe);
      if (compactMatch?.[1] && compactMatch[2]) {
        const base = compactMatch[1].trim();
        if (base) return { modelName: base, thinkingLevel: compactMatch[2] };
      }
      continue;
    }

    const latinMatch = trimmed.match(
      new RegExp(`^(.+?)(?:\\s*[·•\\-–—/|]\\s*|\\s+)(${escaped})$`, 'i'),
    );
    if (latinMatch?.[1] && latinMatch[2]) {
      const base = latinMatch[1].trim();
      if (base) return { modelName: base, thinkingLevel: latinMatch[2] };
    }
  }

  return { modelName: trimmed, thinkingLevel: null };
}

export function matchesCurrentModelLabel(
  info: ModelPickerOptionInfo,
  currentLabel: string | null,
): boolean {
  if (info.selected) return true;
  if (!currentLabel) return false;
  const cur = currentLabel.trim().toLowerCase();
  const lbl = info.label.trim().toLowerCase();
  const desc = (info.description ?? '').trim().toLowerCase();
  const shortName = extractModelShortNameFromOption(info).trim().toLowerCase();
  if (lbl === cur || desc === cur || (shortName && shortName === cur)) return true;
  const curBase = splitModelDisplayLabel(currentLabel).modelName.trim().toLowerCase();
  const stripGptPrefix = (s: string) => s.replace(/^gpt[-\s]+/i, '').trim();
  if (
    curBase &&
    (curBase === lbl ||
      curBase === desc ||
      (shortName && curBase === shortName) ||
      (stripGptPrefix(lbl).length >= 3 && stripGptPrefix(curBase) === stripGptPrefix(lbl)))
  ) {
    return true;
  }
  const curFirstWord = cur.split(/\s+/)[0] ?? '';
  if (curFirstWord.length >= 3 && (desc.includes(curFirstWord) || lbl.includes(curFirstWord))) {
    return true;
  }
  return false;
}

export function matchesCurrentSubOptionLabel(
  info: Pick<ModelPickerOptionInfo, 'label' | 'selected'>,
  currentLabel: string | null,
): boolean {
  if (!currentLabel) return Boolean(info.selected);
  const cur = currentLabel.trim().toLowerCase();
  const lbl = info.label.trim().toLowerCase();
  if (!cur || !lbl) return Boolean(info.selected);
  if (cur === lbl) return true;
  if (/[\u4e00-\u9fff]/.test(lbl)) {
    if (lbl.length === 1) {
      return new RegExp(
        `(?:^|[\\s·•\\-–—/|()A-Za-z0-9])${escapeRegExp(lbl)}(?:$|[\\s·•\\-–—/|()])`,
      ).test(cur);
    }
    return cur.endsWith(lbl) || cur.includes(` ${lbl}`);
  }
  const re = new RegExp(`(?:^|[\\s·•\\-/|()])${escapeRegExp(lbl)}(?:$|[\\s·•\\-/|()])`, 'i');
  return re.test(cur);
}

export function normalizeModelPickerHierarchy(
  rawOptions: readonly ModelPickerOptionInfo[],
  currentLabel: string | null,
  opts?: { syncSelectionFromLabel?: boolean },
): ModelPickerOptionInfo[] {
  const deduped: ModelPickerOptionInfo[] = [];
  const seen = new Set<string>();
  for (const raw of rawOptions) {
    const label = raw.label.trim();
    if (!label) continue;
    const subParent = raw.submenuParent?.trim() || undefined;
    const key = `${(subParent ?? '').toLowerCase()}::${label.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push({
      label,
      ...(raw.description ? { description: raw.description } : {}),
      selected: Boolean(raw.selected),
      ...(subParent ? { submenuParent: subParent } : {}),
    });
  }

  let normalized = deduped;
  const hasExplicitSub = deduped.some((o) => Boolean(o.submenuParent));
  if (!hasExplicitSub) {
    const levelCandidates = deduped.filter((o) =>
      KNOWN_THINKING_LEVEL_LABELS.has(o.label.trim().toLowerCase()),
    );
    const nonLevelCandidates = deduped.filter(
      (o) => !KNOWN_THINKING_LEVEL_LABELS.has(o.label.trim().toLowerCase()),
    );
    if (levelCandidates.length >= 2 && nonLevelCandidates.length >= 2) {
      const useChineseGroup = levelCandidates.every((o) =>
        CJK_THINKING_LEVEL_LABELS.has(o.label.trim().toLowerCase()),
      );
      const fallbackGroup = useChineseGroup ? '思考等级' : 'Thinking level';
      normalized = [
        ...nonLevelCandidates,
        ...levelCandidates.map((o) => ({
          ...o,
          submenuParent: fallbackGroup,
        })),
      ];
    }
  }

  const subGroupNames = new Set(
    normalized.map((o) => o.submenuParent).filter((p): p is string => Boolean(p)),
  );
  for (const groupName of subGroupNames) {
    const groupItems = normalized.filter((o) => o.submenuParent === groupName);
    const labelMatched = groupItems.filter((o) =>
      matchesCurrentSubOptionLabel({ label: o.label, selected: false }, currentLabel),
    );
    const hasExistingCheck = groupItems.some((o) => o.selected);
    let winningMatch: ModelPickerOptionInfo | undefined;
    if (labelMatched.length === 1) {
      winningMatch = labelMatched[0];
    } else if (labelMatched.length > 1) {
      const sorted = [...labelMatched].sort((a, b) => b.label.length - a.label.length);
      if (sorted[0]!.label.length > sorted[1]!.label.length) {
        winningMatch = sorted[0];
      }
    }
    if (winningMatch && (opts?.syncSelectionFromLabel || !hasExistingCheck)) {
      const winner = winningMatch.label;
      normalized = normalized.map((o) =>
        o.submenuParent === groupName ? { ...o, selected: o.label === winner } : o,
      );
    }
  }

  if (opts?.syncSelectionFromLabel && currentLabel) {
    const primaries = normalized.filter((o) => !o.submenuParent);
    const matchedPrimaries = primaries.filter((o) =>
      matchesCurrentModelLabel({ ...o, selected: false }, currentLabel),
    );
    if (matchedPrimaries.length === 1) {
      const winner = matchedPrimaries[0]!.label;
      normalized = normalized.map((o) =>
        !o.submenuParent ? { ...o, selected: o.label === winner } : o,
      );
    }
  }

  return normalized;
}

function normalizeLabelToken(label: string | null | undefined): string {
  return (label ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
}

export function doesModelLabelMatchSelection(
  currentLabel: string | null | undefined,
  selection: PersistedModelSelection,
  options: readonly ModelPickerOptionInfo[] = [],
  opts?: { trustOptionSelection?: boolean },
): boolean {
  const cur = normalizeLabelToken(currentLabel);
  if (!cur) return false;
  const targetCur = normalizeLabelToken(selection.currentLabel);
  const targetPrimary = normalizeLabelToken(selection.primaryLabel);
  const targetSub = normalizeLabelToken(selection.submenuLabel);

  if (targetSub) {
    const subMatchedByLabel = matchesCurrentSubOptionLabel(
      { label: selection.submenuLabel!, selected: false },
      currentLabel ?? null,
    );
    if (!subMatchedByLabel) {
      const subMatchedByOption = Boolean(
        opts?.trustOptionSelection &&
          !splitModelDisplayLabel(currentLabel, options, selection.submenuLabel).thinkingLevel &&
          options.some(
            (o) =>
              Boolean(o.submenuParent) &&
              Boolean(o.selected) &&
              normalizeLabelToken(o.label) === targetSub &&
              (!selection.submenuParent ||
                normalizeLabelToken(o.submenuParent) ===
                  normalizeLabelToken(selection.submenuParent)),
          ),
      );
      if (!subMatchedByOption) return false;
    }
  }

  if (targetCur && cur === targetCur) return true;
  if (targetPrimary && cur === targetPrimary) return true;

  if (targetPrimary && options.length > 0) {
    const primaryOpt = options.find(
      (o) => !o.submenuParent && normalizeLabelToken(o.label) === targetPrimary,
    );
    if (
      primaryOpt &&
      matchesCurrentModelLabel({ ...primaryOpt, selected: false }, currentLabel ?? null)
    ) {
      return true;
    }
  }

  if (targetCur) {
    const curBase = normalizeLabelToken(
      splitModelDisplayLabel(currentLabel, options, selection.submenuLabel).modelName,
    );
    const targetBase = normalizeLabelToken(
      splitModelDisplayLabel(selection.currentLabel, options, selection.submenuLabel).modelName,
    );
    if (curBase && targetBase && curBase === targetBase) {
      return true;
    }
    const curFirst = cur.split(/\s+/)[0] ?? '';
    const targetFirst = targetCur.split(/\s+/)[0] ?? '';
    if (targetSub && curFirst.length >= 3 && curFirst === targetFirst) {
      return true;
    }
  }

  return false;
}
