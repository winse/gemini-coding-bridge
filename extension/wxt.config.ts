import { defineConfig } from 'wxt';
import {
  getBuildFlavorSpec,
  parseBuildPlatformFlavor,
  resolveBuildFlowEnabled,
  resolveManifestKeyForBuild,
} from './src/platform/build-config';

// Fixed per-flavor RSA public key for deterministic Chrome extension ID across machines (V12 P0.2).
// Set `GCB_STORE_BUILD=1` (or `GCB_OMIT_MANIFEST_KEY=1`) when packaging for Chrome Web Store upload,
// or `GCB_EXTENSION_PUBLIC_KEY=<base64>` to override with a custom key.
// Never uses wildcard allowed_origins in Native Host manifest (SPEC 4.2).
// Unified single Chrome extension build: `google` (default) includes Gemini + AI Studio + Google Flow
// in ONE package (`extension/.output/chrome-mv3`), with extended capabilities discovered progressively via `tool_lookup`.
// Set `GCB_STORE_BUILD=1` or `GCB_ENABLE_FLOW=0` only when explicitly producing a stripped store-only bundle.
const buildFlavor = parseBuildPlatformFlavor(
  process.env.GCB_PLATFORMS ?? process.env.GCB_FLAVOR,
  'google',
);
const enableFlow = resolveBuildFlowEnabled(buildFlavor, process.env);
const flavorSpec = getBuildFlavorSpec(buildFlavor, { enableFlow });
const resolvedManifestKey = resolveManifestKeyForBuild(buildFlavor, process.env);
const outDir = process.env.GCB_OUT_DIR?.trim() || '.output';

const CORE_ENTRYPOINTS = [
  'background',
  'keepalive',
  'page',
  'activity',
  'setup',
  'sidepanel',
  'workbench',
];

export default defineConfig({
  outDir,
  ...(flavorSpec.enableFlow ? {} : { filterEntrypoints: CORE_ENTRYPOINTS }),
  vite: () => ({
    define: {
      __GCB_BUILD_FLAVOR__: JSON.stringify(flavorSpec.flavor),
      __GCB_ENABLE_GOOGLE__: JSON.stringify(flavorSpec.enableGoogle),
      __GCB_ENABLE_CHATGPT__: JSON.stringify(flavorSpec.enableChatGpt),
      __GCB_ENABLE_FLOW__: JSON.stringify(flavorSpec.enableFlow),
      __GCB_BUILD_COMMIT__: JSON.stringify(process.env.GCB_BUILD_COMMIT?.trim() || ''),
    },
  }),
  manifest: {
    name: flavorSpec.extensionName,
    version: '0.3.76',
    description: flavorSpec.description,
    minimum_chrome_version: '116',
    icons: {
      16: 'icon/16.png',
      32: 'icon/32.png',
      48: 'icon/48.png',
      128: 'icon/128.png',
    },
    permissions: ['nativeMessaging', 'storage', 'sidePanel', ...flavorSpec.extraPermissions],
    host_permissions: [...flavorSpec.hostPermissions],
    web_accessible_resources: [
      {
        resources: ['workbench.html', 'assets/*', 'chunks/*'],
        matches: [...flavorSpec.matchPatterns],
      },
    ],
    action: {
      default_title: flavorSpec.extensionName,
      default_icon: {
        16: 'icon/16.png',
        32: 'icon/32.png',
        48: 'icon/48.png',
        128: 'icon/128.png',
      },
    },
    side_panel: {
      default_path: 'sidepanel.html',
    },
    ...(resolvedManifestKey ? { key: resolvedManifestKey } : {}),
  },
});
