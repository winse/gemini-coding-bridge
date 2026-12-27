import { version } from '../package.json';
import { COMPILE_BUILD_FLAVOR, COMPILE_ENABLE_FLOW } from './platform/build-config';
import { PROTOCOL_VERSION } from './protocol/schemas';
import type { NativeTransport } from './native/transport';

declare const __GCB_BUILD_COMMIT__: string | undefined;
export interface ComponentRuntimeInfo {
  version: string;
  buildCommit: string | null;
  buildType?: string;
  enableFlow?: boolean;
}

export interface RuntimeVersions {
  background: ComponentRuntimeInfo | null;
  content: ComponentRuntimeInfo | null;
  host: ComponentRuntimeInfo | null;
  workbench: ComponentRuntimeInfo;
  manifest: string | null;
}

const commitPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
const versionPattern = /^\d+\.\d+\.\d+(?:\.\d+)?$/;
const flavors = ['google', 'google-flow', 'chatgpt', 'all'];

function clean(info?: ComponentRuntimeInfo | null): ComponentRuntimeInfo | null {
  if (!info) return null;
  return {
    version: versionPattern.test(info.version) ? info.version : '',
    buildCommit: info.buildCommit && commitPattern.test(info.buildCommit) ? info.buildCommit.toLowerCase() : null,
    ...(info.buildType && flavors.includes(info.buildType) ? { buildType: info.buildType } : {}),
    ...(typeof info.enableFlow === 'boolean' ? { enableFlow: info.enableFlow } : {}),
  };
}

// This object is embedded in each bundle. A stale content script must identify itself,
// even if getManifest() now reflects a newer installation.
export const compiledBuild = clean({
  version,
  buildCommit: typeof __GCB_BUILD_COMMIT__ === 'string' ? __GCB_BUILD_COMMIT__ : null,
  buildType: COMPILE_BUILD_FLAVOR,
  enableFlow: COMPILE_ENABLE_FLOW,
})!;

export function parseTarget(text: string): ComponentRuntimeInfo | null {
  const parts = text.trim().replace(/^v/i, '').split('@');
  if (parts.length !== 2 || !versionPattern.test(parts[0]!) || !commitPattern.test(parts[1]!)) return null;
  return { version: parts[0]!, buildCommit: parts[1]!.toLowerCase() };
}

export async function collectRuntimeVersions(
  transport: Pick<NativeTransport, 'isConnected' | 'request'>,
  probeContent: () => Promise<ComponentRuntimeInfo | null>,
): Promise<Pick<RuntimeVersions, 'background' | 'content' | 'host'>> {
  // No automatic retry, reconnect, tab activation or script injection.
  const hello = transport.isConnected
    ? transport.request('hello', { protocolVersion: PROTOCOL_VERSION }, 2500).catch(() => null)
    : Promise.resolve(null);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const contentProbe = Promise.race([
    probeContent().catch(() => null),
    new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), 2500); }),
  ]).finally(() => clearTimeout(timer));
  const [raw, content] = await Promise.all([hello, contentProbe]);
  const host = raw && typeof raw.hostVersion === 'string'
    ? clean({ version: raw.hostVersion, buildCommit: typeof raw.buildCommit === 'string' ? raw.buildCommit : null })
    : null;
  return { background: compiledBuild, content: clean(content), host };
}

function differs(a: ComponentRuntimeInfo, b: ComponentRuntimeInfo): boolean {
  return Boolean(
    (a.version && b.version && a.version !== b.version) ||
    (a.buildCommit && b.buildCommit && a.buildCommit !== b.buildCommit) ||
    (a.buildType && b.buildType && a.buildType !== b.buildType) ||
    (a.enableFlow !== undefined && b.enableFlow !== undefined && a.enableFlow !== b.enableFlow)
  );
}

export function explainRuntimeVersions(v: RuntimeVersions, target: ComponentRuntimeInfo | null): string {
  const ref = target ?? v.background ?? v.workbench;
  const extensionRef = target && v.background
    ? { ...target, buildType: v.background.buildType, enableFlow: v.background.enableFlow }
    : ref;
  const notes: string[] = [];
  if (!v.background) notes.push('扩展后台未响应，请检查扩展连接。');
  if ((v.background && differs(v.background, ref)) || (v.manifest && v.manifest !== ref.version)) {
    notes.push('扩展后台或清单与目标不一致。核对解压目录，保存工作后重新加载扩展。');
  }
  if (differs(v.workbench, extensionRef)) {
    notes.push('工作台版本不一致，请重新打开工作台。');
  }
  if (!v.content) notes.push('当前页未响应，可能未加载或连接失效。保存草稿后刷新该页。');
  else if (differs(v.content, extensionRef)) {
    notes.push('当前内容脚本不一致。保存草稿后只刷新当前页。');
  }
  if (!v.host) notes.push('Host 未响应，请检查连接。');
  else if (differs(v.host, ref)) notes.push('Host 版本不一致。核对安装路径，空闲时重连后再核对。');
  if (!v.manifest || [v.host, v.background, v.workbench, v.content].some((item) => !item?.buildCommit || !item.version)) {
    notes.push('仅能部分核对，缺少完整构建标识或响应。');
  }
  return notes.join('\n') || (target ? '运行组件与目标一致' : '运行组件一致，目标待核对');
}

export function runtimeReport(v: RuntimeVersions, target: ComponentRuntimeInfo | null): string {
  const line = (info: ComponentRuntimeInfo | null) => {
    const build = clean(info);
    if (!build) return '未响应';
    const flow = build.enableFlow === undefined ? '' : build.enableFlow ? ' · Flow 开启' : ' · Flow 关闭';
    return 'v' + (build.version || '未知') + '@' + (build.buildCommit ?? '提交未知') +
      (build.buildType ? ' · ' + build.buildType : '') + flow;
  };
  return [
    '目标  ' + (target ? line(target) : '待核对'),
    '清单  ' + (v.manifest && versionPattern.test(v.manifest) ? 'v' + v.manifest : '未知'),
    '后台  ' + line(v.background), '工作台  ' + line(v.workbench),
    '当前页  ' + line(v.content), 'Host  ' + line(v.host),
  ].join('\n');
}
