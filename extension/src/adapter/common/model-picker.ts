import { ModelPickerSnapshot } from '../../runtime-messages';
import { PersistedModelSelection, WebModelPlatform } from '../../storage/preferences';
import {
  dispatchRadixPointerClick,
  ensureChatGptModelSelectionApplied,
  findChatGptModelPickerTrigger,
  inspectChatGptModelPickerWithMenu,
  readChatGptModelPickerSnapshot,
  selectChatGptModelPickerOption,
} from '../chatgpt/model-picker';
import {
  doesModelLabelMatchSelection,
  ensureModelSelectionApplied as ensureGeminiOrAIStudioModelSelectionApplied,
  extractModelShortNameFromOption,
  findModelPickerTrigger as findGeminiOrAIStudioModelPickerTrigger,
  formatModelDisplayLabel,
  inspectModelPickerWithMenu as inspectGeminiOrAIStudioModelPickerWithMenu,
  isAutoModelLabel,
  matchesCurrentSubOptionLabel,
  normalizeModelPickerHierarchy,
  readModelPickerSnapshot as readGeminiOrAIStudioModelPickerSnapshot,
  resolveModelDisplayLabel,
  selectModelPickerOption as selectGeminiOrAIStudioModelPickerOption,
  splitModelDisplayLabel,
} from '../gemini/model-picker';

export * from './model-picker-shared';
export { readAIStudioRunSettingsModelSnapshot } from '../aistudio/model-picker';
export {
  dispatchRadixPointerClick,
  doesModelLabelMatchSelection,
  ensureChatGptModelSelectionApplied,
  extractModelShortNameFromOption,
  findChatGptModelPickerTrigger,
  formatModelDisplayLabel,
  inspectChatGptModelPickerWithMenu,
  isAutoModelLabel,
  matchesCurrentSubOptionLabel,
  normalizeModelPickerHierarchy,
  readChatGptModelPickerSnapshot,
  resolveModelDisplayLabel,
  selectChatGptModelPickerOption,
  splitModelDisplayLabel,
};
export type { ModelDisplayLabelParts } from '../gemini/model-picker';

export function findModelPickerTrigger(
  doc: Document,
  platform: WebModelPlatform,
  opts?: { allowDisabled?: boolean },
): HTMLElement | null {
  if (platform === 'chatgpt') {
    return findChatGptModelPickerTrigger(doc, opts);
  }
  return findGeminiOrAIStudioModelPickerTrigger(doc, platform, opts);
}

export function readModelPickerSnapshot(
  doc: Document,
  platform: WebModelPlatform,
): ModelPickerSnapshot {
  if (platform === 'chatgpt') {
    return readChatGptModelPickerSnapshot(doc);
  }
  return readGeminiOrAIStudioModelPickerSnapshot(doc, platform);
}

export function inspectModelPickerWithMenu(
  doc: Document,
  platform: WebModelPlatform,
): Promise<ModelPickerSnapshot> {
  if (platform === 'chatgpt') {
    return inspectChatGptModelPickerWithMenu(doc);
  }
  return inspectGeminiOrAIStudioModelPickerWithMenu(doc, platform);
}

export function selectModelPickerOption(
  doc: Document,
  platform: WebModelPlatform,
  targetLabel: string,
  submenuParent?: string,
): Promise<ModelPickerSnapshot> {
  if (platform === 'chatgpt') {
    return selectChatGptModelPickerOption(doc, targetLabel);
  }
  return selectGeminiOrAIStudioModelPickerOption(doc, platform, targetLabel, submenuParent);
}

export function ensureModelSelectionApplied(
  doc: Document,
  platform: WebModelPlatform,
  selection: PersistedModelSelection,
): Promise<ModelPickerSnapshot> {
  if (platform === 'chatgpt') {
    return ensureChatGptModelSelectionApplied(doc, selection);
  }
  return ensureGeminiOrAIStudioModelSelectionApplied(doc, platform, selection);
}
