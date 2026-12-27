import {
  compiledBuild,
  explainRuntimeVersions,
  parseTarget,
  runtimeReport,
  type RuntimeVersions,
} from '../build-info';
import type { SidePanelActionMessage } from '../runtime-messages';
import { el } from './inspector/dom-helpers';

export async function inspectRuntimeVersions(targetTabId?: number): Promise<RuntimeVersions> {
  const result: RuntimeVersions = {
    background: null, content: null, host: null, workbench: compiledBuild, manifest: null,
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    result.manifest = chrome.runtime.getManifest().version;
    const msg: SidePanelActionMessage = { channel: 'gcb:ui-action', action: 'inspectRuntimeVersions', targetTabId };
    const reply = await Promise.race([
      chrome.runtime.sendMessage(msg),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), 4000); }),
    ]);
    if (reply?.background) {
      result.background = reply.background;
      result.host = reply.host ?? null;
      result.content = reply.content ?? null;
    }
  } catch {
    // The workbench may outlive its original extension context.
  } finally {
    clearTimeout(timer);
  }
  return result;
}

export function openRuntimeVersions(probe: () => Promise<RuntimeVersions>): void {
  document.querySelector('[data-testid="wb-runtime-versions"]')?.remove();
  const dialog = el('dialog', 'wb-runtime-versions');
  dialog.dataset.testid = 'wb-runtime-versions';
  dialog.setAttribute('aria-label', '运行版本核对');
  const header = el('header');
  const close = el('button', 'wb-btn', '关闭');
  close.setAttribute('aria-label', '关闭');
  header.append(el('strong', '', '运行版本核对'), close);
  const label = el('label', '', '目标版本（可选）');
  const input = el('input');
  input.placeholder = '粘贴构建输出的 v版本号@完整提交号';
  input.spellcheck = false;
  input.autocomplete = 'off';
  label.append(input);
  const report = el('pre');
  const note = el('div', 'wb-runtime-advice');
  note.setAttribute('role', 'status');
  const actions = el('footer');
  const refresh = el('button', 'wb-btn', '重新核对');
  const copy = el('button', 'wb-btn', '复制版本信息');
  actions.append(refresh, copy);
  dialog.append(header, label, report, note, actions);
  document.body.append(dialog);
  const previous = document.activeElement;
  const dismiss = () => {
    dialog.remove();
    if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
  };
  dialog.addEventListener('close', dismiss);
  close.addEventListener('click', dismiss);
  let versions: RuntimeVersions | null = null;
  function render(): void {
    if (!versions) return;
    const target = parseTarget(input.value);
    report.textContent = runtimeReport(versions, target);
    note.textContent = input.value.trim() && !target
      ? '目标格式无效，请粘贴 v版本号@完整提交号。'
      : explainRuntimeVersions(versions, target);
    copy.textContent = '复制版本信息';
  }
  async function check(): Promise<void> {
    refresh.disabled = copy.disabled = true;
    note.textContent = '正在核对运行组件…';
    try {
      versions = await probe();
      render();
      copy.disabled = false;
    } catch {
      note.textContent = '未收到核对结果，请稍后重试。';
    } finally {
      refresh.disabled = false;
    }
  }
  input.addEventListener('input', render);
  refresh.addEventListener('click', () => void check());
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(report.textContent ?? '');
      copy.textContent = '已复制';
    } catch {
      note.textContent = '无法访问剪贴板，请选中版本信息手动复制。';
    }
  });
  if (typeof dialog.showModal === 'function') dialog.showModal();
  else dialog.setAttribute('open', '');
  void check();
}
