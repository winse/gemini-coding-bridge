import { BridgeDashboardState } from '../runtime-messages';

export interface SetupPluginActions {
  installPlugin?(pluginId: string, matchPattern?: string): Promise<BridgeDashboardState>;
  uninstallPlugin?(pluginId: string): Promise<BridgeDashboardState>;
  reloadPlugins?(): Promise<BridgeDashboardState>;
  authorizePluginOrigin?(matchPattern: string): Promise<BridgeDashboardState>;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/**
 * Renders the modular Lite Web Platform Plugins card inside Setup Control Center (`setup.html`).
 * Zero `innerHTML` (100% `textContent`, ADR-03 compliant).
 */
export function renderSetupPluginCard(params: {
  hostReady: boolean;
  dashboard: BridgeDashboardState | null;
  controller: SetupPluginActions;
  onDashboardUpdated: (next: BridgeDashboardState) => void;
  setFeedback: (text: string, isError?: boolean) => void;
}): HTMLElement {
  const { hostReady, dashboard, controller, onDashboardUpdated, setFeedback } = params;
  const pluginReg = dashboard?.hostInfo?.pluginRegistry;
  const loaded = pluginReg?.loaded ?? [];
  const catalog = pluginReg?.catalog ?? [];

  const card = el('section', 'panel-card');
  card.dataset.testid = 'card-platform-plugins';

  const header = el('div', 'card-header');
  const titleWrap = el('div', 'card-title-wrap');
  titleWrap.append(
    el('span', 'step-num', '+'),
    el('h2', 'card-title', '扩展模型插件（Lite Web Plugins · 按需加载）'),
  );
  const badge = el(
    'span',
    loaded.length > 0 ? 'badge-ok' : 'pill-tag',
    loaded.length > 0 ? `已加载 ${loaded.length} 个插件` : '当前仅启用内置双平台',
  );
  header.append(titleWrap, badge);
  card.appendChild(header);

  card.appendChild(
    el(
      'p',
      'card-desc',
      'Gemini Web 与 Google AI Studio 为核心内置重度集成通道；其他网页模型（如 ChatGPT Web）采用轻量插件机制按需扩展——仅提供 GCB/1 核心对话收发、流式提取与 Dock 派发能力。将编译好的动态库（如 chatgpt.dll / libchatgpt.so）或 .plugin.json 清单放入插件目录即可在启动时生效，移除即彻底还原纯净双平台。',
    ),
  );

  if (pluginReg?.pluginsDir) {
    const dirRow = el('div', 'inline-kv-row');
    dirRow.append(
      el('span', 'field-label', '本地插件扫描目录:'),
      el('code', 'mono', pluginReg.pluginsDir),
    );
    card.appendChild(dirRow);
  }

  const listWrap = el('div', 'field-group');
  for (const item of catalog) {
    const row = el('div', 'inline-kv-row');
    row.dataset.testid = `plugin-catalog-row-${item.id}`;

    const left = el('div', 'input-row');
    left.append(
      el('strong', undefined, `${item.displayName} (${item.id})`),
      el('span', 'pill-tag', `v${item.version}`),
      el('span', 'mono', item.hostname),
    );
    if (item.installed) {
      const kindLabel = item.sourceKind === 'cdylib' ? '动态库模块 (.dll/.so)' : '清单模块 (.plugin.json)';
      left.appendChild(el('span', 'pill-tag ok', `已加载 · ${kindLabel}`));
      if (item.permissionGranted === false) {
        left.appendChild(el('span', 'pill-tag warn', '待授权域名权限'));
      }
    }

    const btnGroup = el('div', 'input-row');
    if (item.installed && item.permissionGranted === false && controller.authorizePluginOrigin) {
      const authBtn = el('button', 'btn btn-xs btn-primary', '授权域名并注入');
      authBtn.type = 'button';
      authBtn.dataset.testid = `btn-plugin-auth-${item.id}`;
      authBtn.addEventListener('click', () => {
        void controller
          .authorizePluginOrigin!(item.matchPattern)
          .then((next) => {
            onDashboardUpdated(next);
            setFeedback(`已完成 ${item.hostname} 域名授权并动态挂载插件内容脚本。`);
          })
          .catch((err) => setFeedback(err instanceof Error ? err.message : String(err), true));
      });
      btnGroup.appendChild(authBtn);
    }

    if (!item.installed) {
      const installBtn = el('button', 'btn btn-xs btn-primary', '一键安装并启用');
      installBtn.type = 'button';
      installBtn.dataset.testid = `btn-plugin-install-${item.id}`;
      installBtn.disabled = !hostReady || !controller.installPlugin;
      installBtn.addEventListener('click', () => {
        void controller
          .installPlugin!(item.id, item.matchPattern)
          .then((next) => {
            onDashboardUpdated(next);
            setFeedback(`已安装并启用 ${item.displayName} 插件模块。`);
          })
          .catch((err) => setFeedback(err instanceof Error ? err.message : String(err), true));
      });
      btnGroup.appendChild(installBtn);
    } else {
      const uninstallBtn = el('button', 'btn btn-xs', '停用 / 卸载');
      uninstallBtn.type = 'button';
      uninstallBtn.dataset.testid = `btn-plugin-uninstall-${item.id}`;
      uninstallBtn.disabled = !hostReady || !controller.uninstallPlugin;
      uninstallBtn.addEventListener('click', () => {
        void controller
          .uninstallPlugin!(item.id)
          .then((next) => {
            onDashboardUpdated(next);
            setFeedback(`已卸载 ${item.displayName} 插件并撤销动态脚本挂载。`);
          })
          .catch((err) => setFeedback(err instanceof Error ? err.message : String(err), true));
      });
      btnGroup.appendChild(uninstallBtn);
    }

    row.append(left, btnGroup);
    listWrap.appendChild(row);
  }

  // Also display any custom third-party `.dll` / `.plugin.json` not in the built-in catalog
  const catalogIds = new Set(catalog.map((c) => c.id));
  for (const extra of loaded.filter((r) => !catalogIds.has(r.spec.id))) {
    const row = el('div', 'inline-kv-row');
    row.dataset.testid = `plugin-custom-row-${extra.spec.id}`;
    const left = el('div', 'input-row');
    left.append(
      el('strong', undefined, `${extra.spec.displayName} (${extra.spec.id})`),
      el('span', 'mono', extra.spec.hostname),
      el(
        'span',
        'pill-tag ok',
        extra.sourceKind === 'cdylib' ? '外部动态库 (.dll/.so)' : '外部清单 (.plugin.json)',
      ),
    );
    const right = el('div', 'input-row');
    if (controller.authorizePluginOrigin) {
      const authBtn = el('button', 'btn btn-xs', '授权域名');
      authBtn.type = 'button';
      authBtn.addEventListener('click', () => {
        void controller
          .authorizePluginOrigin!(extra.spec.matchPattern)
          .then((next) => {
            onDashboardUpdated(next);
            setFeedback(`已同步 ${extra.spec.hostname} 域名权限与脚本挂载。`);
          })
          .catch((err) => setFeedback(err instanceof Error ? err.message : String(err), true));
      });
      right.appendChild(authBtn);
    }
    row.append(left, right);
    listWrap.appendChild(row);
  }

  if (catalog.length === 0 && loaded.length === 0) {
    listWrap.appendChild(
      el('div', 'keepalive-step', '连接本地 Native Host 后即可在此扫描或一键启用外部平台插件。'),
    );
  }

  card.appendChild(listWrap);

  const actionRow = el('div', 'btn-row');
  const reloadBtn = el('button', 'btn btn-xs', '重新扫描本地 plugins 目录');
  reloadBtn.type = 'button';
  reloadBtn.dataset.testid = 'btn-reload-plugins';
  reloadBtn.disabled = !hostReady || !controller.reloadPlugins;
  reloadBtn.addEventListener('click', () => {
    void controller
      .reloadPlugins!()
      .then((next) => {
        onDashboardUpdated(next);
        setFeedback('已重新扫描本地 plugins 目录并同步插件列表。');
      })
      .catch((err) => setFeedback(err instanceof Error ? err.message : String(err), true));
  });
  actionRow.appendChild(reloadBtn);
  card.appendChild(actionRow);

  return card;
}
