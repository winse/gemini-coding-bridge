import { defineConfig } from 'wxt';
import {
  getBuildFlavorSpec,
  parseBuildPlatformFlavor,
  resolveManifestKeyForBuild,
} from './src/platform/build-config';

// Fixed per-flavor RSA public key for deterministic Chrome extension ID across machines (V12 P0.2).
// Set `GCB_STORE_BUILD=1` (or `GCB_OMIT_MANIFEST_KEY=1`) when packaging for Chrome Web Store upload,
// or `GCB_EXTENSION_PUBLIC_KEY=<base64>` to override with a custom key.
// Never uses wildcard allowed_origins in Native Host manifest (SPEC 4.2).
// Adheres strictly to minimal MV3 host_permissions: ONLY the platforms enabled in the
// chosen compile-time flavor (`google` = Gemini + AI Studio, `chatgpt` = ChatGPT Web,
// `all` = Gemini + AI Studio + ChatGPT Web) are compiled and requested in manifest.json.
const buildFlavor = parseBuildPlatformFlavor(
  process.env.GCB_PLATFORMS ?? process.env.GCB_FLAVOR,
  'google',
);
const flavorSpec = getBuildFlavorSpec(buildFlavor);
const resolvedManifestKey = resolveManifestKeyForBuild(buildFlavor, process.env);
const outDir = process.env.GCB_OUT_DIR?.trim() || '.output';

export default defineConfig({
  outDir,
  vite: () => ({
    define: {
      __GCB_BUILD_FLAVOR__: JSON.stringify(flavorSpec.flavor),
      __GCB_ENABLE_GOOGLE__: JSON.stringify(flavorSpec.enableGoogle),
      __GCB_ENABLE_CHATGPT__: JSON.stringify(flavorSpec.enableChatGpt),
    },
  }),
  manifest: {
    name: flavorSpec.extensionName,
    version: '0.3.11',
    description: flavorSpec.description,
    minimum_chrome_version: '116',
    permissions: ['nativeMessaging', 'storage', 'sidePanel'],
    host_permissions: [...flavorSpec.matchPatterns],
    web_accessible_resources: [
      {
        resources: ['workbench.html', 'assets/*', 'chunks/*'],
        matches: [...flavorSpec.matchPatterns],
      },
    ],
    action: {
      default_title: flavorSpec.extensionName,
    },
    side_panel: {
      default_path: 'sidepanel.html',
    },
    ...(resolvedManifestKey ? { key: resolvedManifestKey } : {}),
  },
});
