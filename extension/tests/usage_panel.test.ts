// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { mountSidePanelApp } from '../entrypoints/sidepanel/ui';
import {
  formatUsageResetCountdown,
  parseGeminiUsageText,
  parseResetTimeMs,
  readGeminiUsageFromDocument,
} from '../src/adapter/usage-reader';
import { BridgeDashboardState } from '../src/runtime-messages';

function makeDashboardState(overrides: Partial<BridgeDashboardState> = {}): BridgeDashboardState {
  return {
    hostConnected: true,
    hostError: null,
    hostInfo: null,
    workspaces: [
      {
        workspaceId: 'ws-1',
        name: 'gemini-coding-bridge',
        displayHint: 'D:\\workspace\\gemini-coding-bridge',
        allowSendToGemini: true,
        lastUsedAtMs: Date.now(),
      },
    ],
    preferences: {
      mode: 'agent',
      autoSend: false,
      selectedWorkspaceId: 'ws-1',
      agentAllowedCommands: [],
    },
    activeTabGemini: {
      tabId: 1,
      conversationKey: 'conv:demo',
      documentId: 'doc-1',
      generating: false,
      hasDraft: false,
    },
    checkpoint: null,
    ...overrides,
  };
}

describe('Gemini Usage Reader & SidePanel Usage Card', () => {
  it('parses gemini.google.com/usage text preserving Current usage + Weekly limit, plan badge, and reset times', () => {
    const nowMs = new Date(2026, 11, 9, 9, 28, 0, 0).getTime();
    const pageText = [
      'Usage limits',
      'PRO',
      'Your plan\'s limits determine how much you can use Gemini over time.',
      'Updated just now',
      'Current usage',
      'info',
      '33% used',
      'Resets at 21:29',
      'Weekly limit',
      'Resets on 15 Dec at 12:29',
      '2% used',
      'Get 5x more usage with AI Ultra',
      'Upgrade',
      'Usage settings',
      'Extra usage',
      'Off',
    ].join('\n');

    const snap = parseGeminiUsageText(pageText, { nowMs });
    expect(snap.status).toBe('ok');
    expect(snap.planBadge).toBe('PRO');
    expect(snap.pageUpdatedText).toBe('Updated just now');
    expect(snap.extraUsageStatus).toBe('Off');
    expect(snap.items).toHaveLength(2);

    const [currentItem, weeklyItem] = snap.items;
    expect(currentItem).toMatchObject({
      kind: 'current',
      label: 'Current usage',
      usedPercent: 33,
      remainingPercent: 67,
      resetText: 'Resets at 21:29',
    });
    expect(formatUsageResetCountdown(currentItem!, nowMs)).toBe('Resets in 12h 1m');

    expect(weeklyItem).toMatchObject({
      kind: 'weekly',
      label: 'Weekly limit',
      usedPercent: 2,
      remainingPercent: 98,
      resetText: 'Resets on 15 Dec at 12:29',
    });
    expect(formatUsageResetCountdown(weeklyItem!, nowMs)).toBe('Resets in 6d 3h');
  });

  it('handles relative countdowns and next-day time-only resets', () => {
    const nowMs = new Date(2026, 11, 9, 23, 0, 0, 0).getTime();
    const relMs = parseResetTimeMs('Resets in 3d 21h', nowMs);
    expect(relMs).toBe(nowMs + (3 * 24 + 21) * 3600_000);

    const tomorrowMs = parseResetTimeMs('Resets at 01:30', nowMs);
    expect(tomorrowMs).toBe(new Date(2026, 11, 10, 1, 30, 0, 0).getTime());
    expect(formatUsageResetCountdown({ resetText: 'Resets at 01:30', resetsAtMs: tomorrowMs }, nowMs)).toBe(
      'Resets in 2h 30m',
    );
  });

  it('extracts both Current usage and Weekly limit from nested DOM without detached clone flattening and ignores GCB UI', () => {
    // Matches real gemini.google.com/usage nested flex/custom-element DOM structure
    document.body.innerHTML = `
      <main>
        <div class="header"><h1>Usage limits</h1><span>PRO</span></div>
        <p>Your plan's limits determine how much you can use Gemini over time.</p>
        <div>Updated just now</div>
        <section class="usage-box">
          <div class="card">
            <div class="row"><span>Current usage</span><mat-icon>info</mat-icon><span>33% used</span></div>
            <div role="progressbar" aria-valuenow="33"></div>
            <div class="reset">Resets at 21:29</div>
          </div>
          <div class="card">
            <div class="col"><div>Weekly limit</div><div>Resets on 15 Dec at 12:29</div></div>
            <div class="pct">2% used</div>
          </div>
        </section>
        <div id="gcb-inpage-host">GCB 主工作台 99% used</div>
      </main>
    `;
    const nowMs = new Date(2026, 11, 9, 10, 0, 0, 0).getTime();
    const res = readGeminiUsageFromDocument(document, 'https://gemini.google.com/usage', nowMs);
    expect(res.ready).toBe(true);
    expect(res.snapshot.planBadge).toBe('PRO');
    expect(res.snapshot.items).toHaveLength(2);
    expect(res.snapshot.items[0]).toMatchObject({
      kind: 'current',
      label: 'Current usage',
      usedPercent: 33,
      remainingPercent: 67,
      resetText: 'Resets at 21:29',
    });
    expect(res.snapshot.items[1]).toMatchObject({
      kind: 'weekly',
      label: 'Weekly limit',
      usedPercent: 2,
      remainingPercent: 98,
      resetText: 'Resets on 15 Dec at 12:29',
    });
  });

  it('renders full usage details (both items, used/left %, bars, reset times, plan badge) in SidePanel and wires buttons', async () => {
    const root = document.createElement('div');
    const noop = async () => undefined;
    const refreshUsage = vi.fn(async () => undefined);
    const openUsagePage = vi.fn(async () => undefined);

    const app = mountSidePanelApp(root, {
      checkConnection: noop,
      refreshUsage,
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

    const nowMs = Date.now();
    app.updateState(
      makeDashboardState({
        geminiUsage: {
          sourceUrl: 'https://gemini.google.com/usage',
          planBadge: 'PRO',
          pageUpdatedText: 'Updated just now',
          fetchedAtMs: nowMs,
          status: 'ok',
          items: [
            {
              id: 'current:current-usage',
              kind: 'current',
              label: 'Current usage',
              rawLabel: 'Current usage',
              usedPercent: 33,
              remainingPercent: 67,
              resetText: 'Resets at 21:29',
              resetsAtMs: nowMs + (2 * 60 + 45) * 60_000,
            },
            {
              id: 'weekly:weekly-limit',
              kind: 'weekly',
              label: 'Weekly limit',
              rawLabel: 'Weekly limit',
              usedPercent: 2,
              remainingPercent: 98,
              resetText: 'Resets on 15 Dec at 12:29',
              resetsAtMs: nowMs + (5 * 24 + 18) * 3600_000,
            },
          ],
        },
      }),
    );

    const cards = Array.from(root.querySelectorAll('section.gcb-card'));
    expect(cards[0]?.getAttribute('data-testid')).toBe('card-usage');
    expect(cards[1]?.getAttribute('data-testid')).toBe('card-status');

    const usageCard = root.querySelector('[data-testid="card-usage"]') as HTMLElement;
    expect(usageCard.textContent).toContain('Usage');
    expect(usageCard.textContent).toContain('PRO');
    expect(usageCard.textContent).toContain('Current usage');
    expect(usageCard.textContent).toContain('33% used');
    expect(usageCard.textContent).toContain('67% left');
    expect(usageCard.textContent).toContain('Resets at 21:29');
    expect(usageCard.textContent).toContain('Weekly limit');
    expect(usageCard.textContent).toContain('2% used');
    expect(usageCard.textContent).toContain('98% left');
    expect(usageCard.textContent).toContain('Resets on 15 Dec at 12:29');
    expect(usageCard.querySelectorAll('svg.gcb-usage-ring')).toHaveLength(2);

    const barFills = Array.from(
      usageCard.querySelectorAll<HTMLElement>('[data-testid="usage-item-bar-fill"]'),
    );
    expect(barFills).toHaveLength(2);
    expect(barFills[0]?.style.width).toBe('33%');
    expect(barFills[1]?.style.width).toBe('2%');

    const refreshBtn = usageCard.querySelector('[data-testid="btn-refresh-usage"]') as HTMLButtonElement;
    expect(refreshBtn).toBeTruthy();
    expect(refreshBtn.disabled).toBe(false);
    refreshBtn.click();
    expect(refreshUsage).toHaveBeenCalledTimes(1);

    const openBtn = usageCard.querySelector('[data-testid="btn-open-usage-page"]') as HTMLButtonElement;
    openBtn.click();
    expect(openUsagePage).toHaveBeenCalledTimes(1);
  });
});
