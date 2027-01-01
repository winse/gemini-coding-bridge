import { WebModelPlatform } from '../../platform/registry';
import { ModelPickerSnapshot } from '../../runtime-messages';
import { PersistedModelSelection } from '../../storage/preferences';
import { getPlatformDomDriver } from '../registry';
import { resolveModelDisplayLabel, splitModelDisplayLabel } from './model-picker-labels';

export * from './model-picker-labels';
export * from './model-picker-shared';
export { readAIStudioRunSettingsModelSnapshot } from '../aistudio/model-picker';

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

/** A click or a dismissed menu alone is not evidence of a successful Dock selection. */
export async function applyRequiredModel(
  doc: Document,
  platform: WebModelPlatform,
  selection: PersistedModelSelection,
): Promise<ModelPickerSnapshot> {
  const applied = await ensureModelSelectionApplied(doc, platform, selection);
  const fail = () => new Error(`Cannot confirm web model “${selection.currentLabel}”. Prompt not sent.`);
  if (!applied.applied || applied.triggerDisabled || applied.readOnly) throw fail();

  const level = selection.submenuLabel;
  const expected = level
    ? splitModelDisplayLabel(selection.currentLabel, [], level).modelName
    : selection.currentLabel;
  let fresh = readModelPickerSnapshot(doc, platform);
  const readLabel = () => splitModelDisplayLabel(fresh.currentLabel, fresh.options, level);
  // Gemini can omit its default level from the closed trigger. Re-open and read the
  // checked row, never the optimistic option flags returned by the click operation.
  if (
    (level && !readLabel().thinkingLevel) ||
    readLabel().modelName.toLowerCase() !== expected.toLowerCase()
  ) {
    fresh = await inspectModelPickerWithMenu(doc, platform);
  }
  if (fresh.triggerDisabled || fresh.readOnly || !fresh.currentLabel) throw fail();
  const actual = readLabel();
  const display = resolveModelDisplayLabel(actual.modelName, fresh.options);
  if (
    display.modelName.toLowerCase() !== expected.toLowerCase() &&
    fresh.currentLabel.toLowerCase() !== expected.toLowerCase()
  ) throw fail();
  if (level) {
    const checked = fresh.options.filter((item) =>
      item.submenuParent === selection.submenuParent && item.selected,
    );
    const confirmed = actual.thinkingLevel ||
      (checked.length === 1 ? checked[0]?.label : undefined);
    if (confirmed?.toLowerCase() !== level.toLowerCase()) throw fail();
  }
  return fresh;
}
