import { describe, expect, it, vi } from 'vitest';
import { collectRuntimeVersions, explainRuntimeVersions, parseTarget, runtimeReport } from '../src/build-info';
import { NativeTransport } from '../src/native/transport';
import { openRuntimeVersions } from '../src/workbench/runtime-versions';

const current = { version: '0.3.31', buildCommit: 'b'.repeat(40), buildType: 'google', enableFlow: false };
const target = 'v0.3.31@' + current.buildCommit;
const old = { ...current, buildCommit: 'c'.repeat(40) };
const all = {
  background: current, workbench: current, content: current, host: current, manifest: current.version,
};

describe('Runtime version checks', () => {
  it('requires a full target and distinguishes agreement from proof of a selected build', () => {
    expect(parseTarget(' v0.3.31@abc ')).toBeNull();
    expect(parseTarget(target)).toMatchObject({ version: current.version, buildCommit: current.buildCommit });
    expect(explainRuntimeVersions(all, null)).toContain('运行组件一致，目标待核对');
    expect(explainRuntimeVersions(all, current)).toContain('与目标一致');
  });

  it.each([
    ['background', '解压目录'], ['content', '只刷新当前页'], ['host', '安装路径'], ['workbench', '重新打开工作台'],
  ])('pinpoints stale %s with an identical version and different commit', (component, advice) => {
    expect(explainRuntimeVersions({ ...all, [component]: old }, current)).toContain(advice);
  });

  it('allows partial evidence and distinguishes an unanswered page from a stale one', () => {
    const failed = explainRuntimeVersions({ ...all, content: null, host: null }, current);
    expect(failed).toContain('未响应');
    expect(failed).not.toContain('不一致');
    expect(explainRuntimeVersions({ ...all, host: { ...current, buildCommit: null } }, current)).toContain('部分核对');
    expect(explainRuntimeVersions({ ...all, content: { ...current, enableFlow: true } }, null)).toContain('只刷新当前页');
    expect(explainRuntimeVersions({ ...all, content: { ...current, enableFlow: true } }, current)).toContain('只刷新当前页');
    expect(explainRuntimeVersions({ ...all, manifest: '0.3.30' }, current)).toContain('重新加载扩展');
  });

  it('never opens or closes a native port when the host is offline', async () => {
    const factory = vi.fn(() => { throw new Error('must not connect'); });
    const transport = new NativeTransport(factory);
    const disconnect = vi.spyOn(transport, 'disconnect');
    const result = await collectRuntimeVersions(transport, async () => null);
    expect(result.host).toBeNull();
    expect(result.content).toBeNull();
    expect(factory).not.toHaveBeenCalled();
    expect(disconnect).not.toHaveBeenCalled();
  });

  it('uses a single hello on the current port and strips unrelated fields', async () => {
    const request = vi.fn(async (_method: string) => ({
      hostVersion: current.version, buildCommit: current.buildCommit, hostDir: 'SECRET-PATH',
    }));
    const result = await collectRuntimeVersions({ isConnected: true, request }, async () => ({
      ...current, account: 'SECRET-ACCOUNT',
    }));
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0]?.[0]).toBe('hello');
    expect(JSON.stringify(result)).not.toContain('SECRET');
    const copied = runtimeReport({ ...all, ...result, ...{ tab: 'SECRET-TAB' } }, current);
    expect(copied).not.toContain('SECRET');
    expect(copied).toContain(current.buildCommit);
  });

  it('checks a pasted target inside the workbench without reconnecting', async () => {
    const probe = vi.fn(async () => all);
    openRuntimeVersions(probe);
    const panel = document.querySelector<HTMLElement>('[data-testid="wb-runtime-versions"]')!;
    await vi.waitFor(() => expect(panel.textContent).toContain('运行组件一致，目标待核对'));
    const input = panel.querySelector('input')!;
    input.value = target;
    input.dispatchEvent(new Event('input'));
    expect(panel.textContent).toContain('与目标一致');
    expect(probe).toHaveBeenCalledTimes(1);
    panel.querySelector<HTMLButtonElement>('[aria-label="关闭"]')!.click();
    expect(panel.isConnected).toBe(false);
  });
});
