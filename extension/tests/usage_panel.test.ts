// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { mountSidePanelApp } from '../entrypoints/sidepanel/ui';
import { BridgeDashboardState } from '../src/runtime-messages';

function makeDashboardState(): BridgeDashboardState {
  return {
    hostConnected: true,
    hostError: null,
    hostInfo: null,
    workspaces: [],
    preferences: {
      mode: 'agent',
      autoSend: false,
      selectedWorkspaceId: null,
      agentAllowedCommands: [],
    },
    activeTabGemini: null,
    checkpoint: null,
  } as unknown as BridgeDashboardState;
}

describe('SidePanel Usage header', () => {
  it('shows only the Usage title and a details link that opens the usage page', async () => {
    const root = document.createElement('div');
    const noop = async () => undefined;
    const openUsagePage = vi.fn(async () => undefined);

    const app = mountSidePanelApp(root, {
      checkConnection: noop,
      openUsagePage,
      pickWorkspace: noop,
      selectWorkspace: noop,
      revokeWorkspace: noop,
      updatePreferences: noop,
      startTask: noop,
      confirmSend: noop,
      sendProtocolReminder: noop,
      decideApproval: noop,
      pause: noop,
      resume: noop,
      stop: noop,
      exportLogs: async () => '{}',
      clearLogs: noop,
    });
    app.updateState(makeDashboardState());

    const usageCard = root.querySelector('[data-testid="card-usage"]') as HTMLElement;
    expect(usageCard).toBeTruthy();
    expect(usageCard.textContent).toContain('Usage');
    expect(usageCard.querySelector('[data-testid="btn-refresh-usage"]')).toBeNull();
    expect(usageCard.querySelector('[data-testid="usage-list"]')).toBeNull();
    expect(usageCard.querySelector('[data-testid="usage-empty"]')).toBeNull();

    const openBtn = usageCard.querySelector('[data-testid="btn-open-usage-page"]') as HTMLButtonElement;
    openBtn.click();
    expect(openUsagePage).toHaveBeenCalledTimes(1);
  });
});
