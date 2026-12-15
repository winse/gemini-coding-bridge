import { WebModelPlatform } from '../../platform/registry';
import { ModelPickerSnapshot } from '../../runtime-messages';
import { PersistedModelSelection } from '../../storage/preferences';
import {
  doesModelLabelMatchSelection,
  extractModelShortNameFromOption,
  formatModelDisplayLabel,
  isAutoModelLabel,
  matchesCurrentSubOptionLabel,
  normalizeModelPickerHierarchy,
  resolveModelDisplayLabel,
  splitModelDisplayLabel,
} from '../gemini/model-picker';
import { getPlatformDomDriver } from '../registry';

export * from './model-picker-shared';
export { readAIStudioRunSettingsModelSnapshot } from '../aistudio/model-picker';
export {
  doesModelLabelMatchSelection,
  extractModelShortNameFromOption,
  formatModelDisplayLabel,
  isAutoModelLabel,
  matchesCurrentSubOptionLabel,
  normalizeModelPickerHierarchy,
  resolveModelDisplayLabel,
  splitModelDisplayLabel,
};
export type { ModelDisplayLabelParts } from '../gemini/model-picker';

export function findModelPickerTrigger(
  doc: Document,
  platform: WebModelPlatform,
  opts?: { allowDisabled?: boolean },
): HTMLElement | null {
  return getPlatformDomDriver(platform).modelPicker.findTrigger(doc, opts);
}

export function readModelPickerSnapshot(
  doc: Document,
  platform: WebModelPlatform,
): ModelPickerSnapshot {
  return getPlatformDomDriver(platform).modelPicker.readSnapshot(doc);
}

export function inspectModelPickerWithMenu(
  doc: Document,
  platform: WebModelPlatform,
): Promise<ModelPickerSnapshot> {
  return getPlatformDomDriver(platform).modelPicker.inspectWithMenu(doc);
}

export function selectModelPickerOption(
  doc: Document,
  platform: WebModelPlatform,
  targetLabel: string,
  submenuParent?: string,
): Promise<ModelPickerSnapshot> {
  return getPlatformDomDriver(platform).modelPicker.selectOption(doc, targetLabel, submenuParent);
}

export function ensureModelSelectionApplied(
  doc: Document,
  platform: WebModelPlatform,
  selection: PersistedModelSelection,
): Promise<ModelPickerSnapshot> {
  return getPlatformDomDriver(platform).modelPicker.ensureApplied(doc, selection);
}
