import { afterEach, expect, it, vi } from 'vitest';
import { FlowBackgroundCoordinator } from '../src/background/flow-coordinator';
import { FlowDownloadRouter } from '../src/background/flow-download-router';
import type { ToolClient } from '../src/native/client';
import type { HostCommandEnvelope } from '../src/native/transport';
import type { BridgeDashboardState } from '../src/runtime-messages';
import { createFlowBatchPillController } from '../src/workbench/flow-batch-pill';

function installListeners() {
  const onDeterminingFilename = { addListener: vi.fn(), removeListener: vi.fn() };
  const onChanged = { addListener: vi.fn(), removeListener: vi.fn() };
  const onRemoved = { addListener: vi.fn(), removeListener: vi.fn() };
  vi.stubGlobal('chrome', {
    runtime: { id: 'test-extension' },
    downloads: { onDeterminingFilename, onChanged },
    tabs: { onRemoved },
  });
  const unsubscribe = vi.fn();
  const onHostCommand = vi.fn((_listener: (cmd: HostCommandEnvelope) => void) => unsubscribe);
  const host = { onHostCommand, reportFlowEvent: vi.fn() } as unknown as ToolClient;
  const onBatchStatusChanged = vi.fn();
  const flow = FlowBackgroundCoordinator.register({ host, onBatchStatusChanged });
  const dispatch = (method: string, params?: Record<string, unknown>) =>
    onHostCommand.mock.calls[0]![0]({ v: 1, kind: 'host_command', method, params, cmdId: '1' });
  return { flow, dispatch, onBatchStatusChanged, onDeterminingFilename, onChanged, onRemoved, onHostCommand, unsubscribe, host };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('registers Chrome and Host listeners synchronously and delivers the first Flow frame exactly once', () => {
  const route = vi.spyOn(FlowDownloadRouter.prototype, 'handleDeterminingFilename');
  const changed = vi.spyOn(FlowDownloadRouter.prototype, 'handleDownloadChanged');
  const snapshot = vi.spyOn(FlowBackgroundCoordinator.prototype, 'getBatchStatusSnapshot');
  const { flow, dispatch, onBatchStatusChanged, onDeterminingFilename, onChanged, onRemoved, onHostCommand, unsubscribe } =
    installListeners();
  expect(onHostCommand).toHaveBeenCalledTimes(1);
  for (const event of [onDeterminingFilename, onChanged, onRemoved]) {
    expect(event.addListener).toHaveBeenCalledTimes(1);
  }
  const suggest = vi.fn();
  onDeterminingFilename.addListener.mock.calls[0]![0]({ id: 1 }, suggest);
  onChanged.addListener.mock.calls[0]![0]({ id: 1, state: { current: 'complete' } });
  onRemoved.addListener.mock.calls[0]![0](42);
  dispatch('dock.dispatch');
  expect(suggest).not.toHaveBeenCalled();
  expect(onBatchStatusChanged).not.toHaveBeenCalled();
  expect(flow.getBatchStatusSnapshot()).toMatchObject({ state: 'idle', active: false, managedTabId: null });
  expect(snapshot).not.toHaveBeenCalled();
  expect(route).not.toHaveBeenCalled();
  expect(changed).not.toHaveBeenCalled();
  dispatch('flow.batch_status', { active: true, state: 'running', projectId: 'poem' });
  expect(onBatchStatusChanged).toHaveBeenCalledTimes(1);
  expect(flow.getBatchStatusSnapshot()).toMatchObject({ state: 'running', projectId: 'poem' });
  dispatch('flow.batch_status', { active: true, state: 'running', completedShots: 2 });
  expect(flow.getBatchStatusSnapshot()).toMatchObject({ completedShots: 2, projectId: 'poem' });
  expect(onHostCommand).toHaveBeenCalledTimes(1);
  onDeterminingFilename.addListener.mock.calls[0]![0]({ id: 2 }, suggest);
  onChanged.addListener.mock.calls[0]![0]({ id: 2, state: { current: 'complete' } });
  expect(route).toHaveBeenCalledTimes(1);
  expect(changed).toHaveBeenCalledTimes(1);
  expect(suggest).not.toHaveBeenCalled();
  flow.dispose();
  expect(unsubscribe).toHaveBeenCalledTimes(1);
  for (const event of [onDeterminingFilename, onChanged, onRemoved]) {
    expect(event.removeListener).toHaveBeenCalledWith(event.addListener.mock.calls[0]![0]);
  }
});

it('preserves the async response channel when a trusted content event arrives before any Host frame', async () => {
  const { flow, host } = installListeners();
  const event = { type: 'flow.paused_needs_human', requestId: 'first', reason: 'SELECTOR_BROKEN' };
  const reply = vi.fn();
  expect(flow.ensure().handleRuntimeMessage(
    { channel: 'gcb:flow-event', event },
    { id: 'test-extension', tab: { id: 42, url: 'https://flow.google.com/' } } as chrome.runtime.MessageSender,
    reply,
  )).toBe(true);
  await vi.waitFor(() => expect(reply).toHaveBeenCalledWith({ ok: true }));
  expect(host.reportFlowEvent).toHaveBeenCalledWith(event);
  expect(flow.getBatchStatusSnapshot().state).toBe('paused_needs_human');
  flow.dispose();
});

it('resolves the current project at click time and applies only returned dashboard states', async () => {
  const first = { flowBatchStatus: { projectId: 'first' } } as BridgeDashboardState;
  const second = { flowBatchStatus: { projectId: 'second' } } as BridgeDashboardState;
  let current: BridgeDashboardState | null = first;
  const applyState = vi.fn((state: BridgeDashboardState) => { current = state; });
  const sendScopedAction = vi.fn().mockResolvedValue({}).mockResolvedValueOnce({ state: second });
  const controls = createFlowBatchPillController({ getState: () => current, applyState, sendScopedAction });
  await controls.pauseFlowBatch();
  await controls.resumeFlowBatch();
  await controls.focusFlowTab();
  await controls.reInspectFlow();
  current = null;
  await controls.resumeFlowBatch();
  expect(sendScopedAction.mock.calls).toEqual([
    [{ channel: 'gcb:ui-action', action: 'pauseFlowBatch', projectId: 'first' }],
    [{ channel: 'gcb:ui-action', action: 'resumeFlowBatch', projectId: 'second' }],
    [{ channel: 'gcb:ui-action', action: 'focusFlowTab' }],
    [{ channel: 'gcb:ui-action', action: 'reInspectFlow' }],
    [{ channel: 'gcb:ui-action', action: 'resumeFlowBatch' }],
  ]);
  expect(applyState).toHaveBeenCalledTimes(1);
  expect(applyState).toHaveBeenCalledWith(second);
});
